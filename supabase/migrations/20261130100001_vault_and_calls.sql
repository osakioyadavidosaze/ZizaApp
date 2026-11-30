create table public.folders (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  parent_id uuid,
  name text not null check (char_length(btrim(name)) between 1 and 255 and position('/' in name) = 0),
  created_at timestamptz not null default now(),
  unique (id, owner_id),
  foreign key (parent_id, owner_id) references public.folders (id, owner_id) on delete restrict
);

create unique index folders_root_name_unique_idx
  on public.folders (owner_id, lower(name)) where parent_id is null;
create unique index folders_child_name_unique_idx
  on public.folders (owner_id, parent_id, lower(name)) where parent_id is not null;

create table public.files (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  folder_id uuid,
  name text not null check (char_length(name) between 1 and 1024),
  file_name text generated always as (name) stored,
  storage_path text not null unique,
  content_type text not null,
  file_size bigint not null check (file_size >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (folder_id, owner_id) references public.folders (id, owner_id) on delete set null (folder_id)
);

create index files_owner_folder_idx on public.files (owner_id, folder_id, name);

alter table public.files enable row level security;
alter table public.folders enable row level security;

create policy "Owners can manage their folders"
  on public.folders for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

create policy "Owners can manage their files"
  on public.files for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (
    owner_id = (select auth.uid())
    and storage_path like owner_id::text || '/%'
  );

revoke all on public.folders, public.files from anon, authenticated;
grant select, insert, update, delete on public.folders, public.files to authenticated;

alter table public.messages
  add column media_bucket text not null default 'chat-media'
    check (media_bucket in ('chat-media', 'vault')),
  add column vault_file_id uuid references public.files (id) on delete set null;

alter table public.messages drop constraint messages_check;
alter table public.messages add constraint messages_content_check check (
  deleted_at is not null
  or (type = 'text' and body is not null and media_path is null)
  or (type = 'call' and body is not null and media_path is null)
  or (type in ('image', 'document', 'voice', 'video') and media_path is not null)
);

grant insert (media_bucket, vault_file_id) on public.messages to authenticated;

create index messages_vault_file_idx on public.messages (vault_file_id) where vault_file_id is not null;

create policy "Conversation members can see files shared with them"
  on public.files for select to authenticated
  using (
    exists (
      select 1 from public.messages m
      where m.vault_file_id = files.id
        and m.media_bucket = 'vault'
        and m.deleted_at is null
        and (m.expires_at is null or m.expires_at > now())
        and public.is_conversation_member(m.conversation_id)
    )
  );

create function public.owns_vault_file(p_file_id uuid, p_owner_id uuid, p_path text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.files f
    where f.id = p_file_id
      and f.owner_id = p_owner_id
      and f.storage_path = p_path
  );
$$;

revoke all on function public.owns_vault_file(uuid, uuid, text) from public, anon;
grant execute on function public.owns_vault_file(uuid, uuid, text) to authenticated;

drop policy if exists "Members can send messages as themselves" on public.messages;
create policy "Members can send messages as themselves"
  on public.messages for insert to authenticated
  with check (
    sender_id = (select auth.uid())
    and public.is_conversation_member(conversation_id)
    and (
      (media_bucket = 'chat-media' and vault_file_id is null)
      or (
        media_bucket = 'vault'
        and vault_file_id is not null
        and public.owns_vault_file(vault_file_id, (select auth.uid()), media_path)
      )
    )
  );

alter table public.conversations
  add column name text check (name is null or char_length(btrim(name)) between 1 and 100);

create policy "Group members can see other group member profiles"
  on public.profiles for select to authenticated
  using (
    exists (
      select 1
      from public.conversation_members own_member
      join public.conversation_members other_member
        on other_member.conversation_id = own_member.conversation_id
      join public.conversations c on c.id = own_member.conversation_id
      where own_member.user_id = (select auth.uid())
        and other_member.user_id = profiles.id
        and c.type = 'group'
    )
  );

create function public.create_group_conversation(p_name text, p_member_ids uuid[])
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_conversation_id uuid;
  v_member_id uuid;
begin
  if v_user_id is null then
    raise exception 'Sign in to create a group';
  end if;
  if p_name is null or char_length(btrim(p_name)) not between 1 and 100 then
    raise exception 'Group name must contain 1 to 100 characters';
  end if;
  if p_member_ids is null or cardinality(p_member_ids) not between 2 and 49
    or (select count(distinct u.member_id) from unnest(p_member_ids) as u(member_id)) <> cardinality(p_member_ids)
    or v_user_id = any(p_member_ids) then
    raise exception 'Choose between 2 and 49 distinct contacts';
  end if;

  foreach v_member_id in array p_member_ids loop
    if not exists (
      select 1 from public.contacts c
      where c.status = 'accepted'
        and ((c.user_id = v_user_id and c.contact_id = v_member_id)
          or (c.contact_id = v_user_id and c.user_id = v_member_id))
    ) or public.is_blocked_between(v_user_id, v_member_id) then
      raise exception 'All group members must be accepted, unblocked contacts';
    end if;
  end loop;

  insert into public.conversations (type, created_by, name)
  values ('group', v_user_id, btrim(p_name))
  returning id into v_conversation_id;

  insert into public.conversation_members (conversation_id, user_id)
  select v_conversation_id, members.member_id
  from unnest(array_append(p_member_ids, v_user_id)) as members(member_id);

  return v_conversation_id;
end;
$$;

revoke all on function public.create_group_conversation(text, uuid[]) from public, anon;
grant execute on function public.create_group_conversation(text, uuid[]) to authenticated;

create or replace function public.apply_message_defaults()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_setting public.disappearing_message_setting;
begin
  if new.reply_to_id is not null and not exists (
    select 1 from public.messages m
    where m.id = new.reply_to_id
      and m.conversation_id = new.conversation_id
      and m.deleted_at is null
      and (m.expires_at is null or m.expires_at > now())
  ) then
    raise exception 'Reply target is not available in this conversation';
  end if;

  if new.media_path is not null and new.media_bucket = 'chat-media' and (
    split_part(new.media_path, '/', 1) <> new.conversation_id::text
    or split_part(new.media_path, '/', 2) <> new.sender_id::text
  ) then
    raise exception 'Media must be uploaded to the sender folder for this conversation';
  end if;

  if new.media_bucket = 'vault' and not exists (
    select 1 from public.files f
    where f.id = new.vault_file_id
      and f.owner_id = new.sender_id
      and f.storage_path = new.media_path
  ) then
    raise exception 'Vault media must belong to the sender';
  end if;

  select p.disappearing_messages into v_setting
  from public.profiles p
  where p.id = new.sender_id;

  if v_setting = '1m' then
    new.expires_at := new.created_at + interval '1 minute';
  elsif v_setting = '1h' then
    new.expires_at := new.created_at + interval '1 hour';
  elsif v_setting = '24h' then
    new.expires_at := new.created_at + interval '24 hours';
  elsif v_setting = '7d' then
    new.expires_at := new.created_at + interval '7 days';
  else
    new.expires_at := null;
  end if;

  return new;
end;
$$;

insert into storage.buckets (id, name, public, file_size_limit)
values ('vault', 'vault', false, 1073741824)
on conflict (id) do update set public = false, file_size_limit = 1073741824;

create policy "Owners and conversation recipients can read vault files"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'vault'
    and exists (
      select 1 from public.files f
      where f.storage_path = storage.objects.name
        and (
          f.owner_id = (select auth.uid())
          or exists (
            select 1 from public.messages m
            where m.vault_file_id = f.id
              and m.media_bucket = 'vault'
              and m.deleted_at is null
              and (m.expires_at is null or m.expires_at > now())
              and public.is_conversation_member(m.conversation_id)
          )
        )
    )
  );

create policy "Users can upload vault files to their own path"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'vault' and split_part(name, '/', 1) = (select auth.uid())::text);

create policy "Owners can update vault objects"
  on storage.objects for update to authenticated
  using (bucket_id = 'vault' and split_part(name, '/', 1) = (select auth.uid())::text)
  with check (bucket_id = 'vault' and split_part(name, '/', 1) = (select auth.uid())::text);

create policy "Owners can delete vault objects"
  on storage.objects for delete to authenticated
  using (bucket_id = 'vault' and split_part(name, '/', 1) = (select auth.uid())::text);

create policy "Conversation members can access private call topics"
  on realtime.messages for all to authenticated
  using (
    case
      when realtime.topic() ~ '^ziza:call:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then public.is_conversation_member(split_part(realtime.topic(), ':', 3)::uuid)
        and not exists (
          select 1 from public.conversation_members other_member
          where other_member.conversation_id = split_part(realtime.topic(), ':', 3)::uuid
            and other_member.user_id <> (select auth.uid())
            and public.is_blocked_between(other_member.user_id, (select auth.uid()))
        )
      else false
    end
  )
  with check (
    case
      when realtime.topic() ~ '^ziza:call:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then public.is_conversation_member(split_part(realtime.topic(), ':', 3)::uuid)
        and not exists (
          select 1 from public.conversation_members other_member
          where other_member.conversation_id = split_part(realtime.topic(), ':', 3)::uuid
            and other_member.user_id <> (select auth.uid())
            and public.is_blocked_between(other_member.user_id, (select auth.uid()))
        )
      else false
    end
  );
