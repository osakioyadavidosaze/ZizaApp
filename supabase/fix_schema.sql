-- ZizaApp schema fix & alignment
-- Aligns folders/files tables with VaultFile interface columns and enables Realtime.

-- Ensure folders table columns align with Folder interface
alter table public.folders
  add column if not exists parent_id uuid;

-- Ensure files table columns align with VaultFile interface
alter table public.files
  add column if not exists file_name text generated always as (name) stored;

-- Enable Realtime for messages, conversations, conversation_members
alter publication supabase_realtime add table if not exists public.messages;
alter publication supabase_realtime add table if not exists public.conversations;
alter publication supabase_realtime add table if not exists public.conversation_members;

-- Recreate messages realtime trigger if missing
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

-- RPC: lookup_ziza_number
create or replace function public.lookup_ziza_number(p_ziza_number text)
returns table (user_id uuid, username text, display_name text, ziza_number text, avatar_url text | null)
language sql
security definer
set search_path = ''
as $$
  select p.id, p.username, p.display_name, p.ziza_number, p.avatar_url
  from public.profiles p
  where p.ziza_number = p_ziza_number;
$$;

-- RPC: send_contact_request
create or replace function public.send_contact_request(p_ziza_number text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target uuid;
begin
  select id into v_target from public.profiles where ziza_number = p_ziza_number;
  if v_target is null then
    raise exception 'No Ziza account found for that number.';
  end if;

  insert into public.contacts (user_id, contact_id, status, requested_at)
  values (auth.uid(), v_target, 'pending', now())
  on conflict (user_id, contact_id) do update
    set status = 'pending', requested_at = now();

  return v_target::text;
end;
$$;

-- RPC: respond_to_contact_request
create or replace function public.respond_to_contact_request(p_request_id uuid, p_accept boolean)
returns undefined
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_contact public.contacts%rowtype;
begin
  select * into v_contact from public.contacts where id = p_request_id;
  if not found then
    raise exception 'Contact request not found.';
  end if;
  if v_contact.contact_id <> auth.uid() then
    raise exception 'Only the contact recipient can respond.';
  end if;

  update public.contacts
  set status = case when p_accept then 'accepted' else 'rejected' end,
      accepted_at = case when p_accept then now() else null end
  where id = p_request_id;

  if p_accept then
    insert into public.conversations (type, created_by, name)
    values ('direct', v_contact.contact_id, null)
    returning id into declare v_conversation_id uuid;

    insert into public.conversation_members (conversation_id, user_id)
    values (v_conversation_id, v_contact.user_id), (v_conversation_id, v_contact.contact_id);
  end if;
end;
$$;

-- RPC: create_direct_conversation
create or replace function public.create_direct_conversation(p_contact_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conversation_id uuid;
begin
  select id into v_conversation_id
  from public.conversations c
  join public.conversation_members a on a.conversation_id = c.id
  join public.conversation_members b on b.conversation_id = c.id
  where c.type = 'direct'
    and a.user_id = auth.uid()
    and b.user_id = p_contact_id;

  if v_conversation_id is not null then
    return v_conversation_id;
  end if;

  insert into public.conversations (type, created_by, name)
  values ('direct', auth.uid(), null)
  returning id into v_conversation_id;

  insert into public.conversation_members (conversation_id, user_id)
  values (v_conversation_id, auth.uid()), (v_conversation_id, p_contact_id);

  return v_conversation_id;
end;
$$;

-- RPC: create_group_conversation
create or replace function public.create_group_conversation(p_name text, p_member_ids uuid[])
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

-- RPC: mark_message_read
create or replace function public.mark_message_read(p_message_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conversation_id uuid;
  v_user_id uuid := auth.uid();
begin
  select conversation_id into v_conversation_id from public.messages where id = p_message_id;
  if not found then
    raise exception 'Message not found.';
  end if;

  insert into public.message_receipts (message_id, user_id, delivered_at, read_at)
  values (p_message_id, v_user_id, now(), now())
  on conflict (message_id, user_id) do update set read_at = now();

  return true;
end;
$$;

-- RPC: mark_conversation_read
create or replace function public.mark_conversation_read(p_conversation_id uuid)
returns undefined
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
begin
  update public.conversation_members
  set last_read_at = now()
  where conversation_id = p_conversation_id and user_id = v_user_id;
end;
$$;

-- RPC: is_conversation_member
create or replace function public.is_conversation_member(p_conversation_id uuid, p_user_id uuid default null)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.conversation_members
    where conversation_id = p_conversation_id
      and user_id = coalesce(p_user_id, auth.uid())
  );
$$;

-- RPC: block_user
create or replace function public.block_user(p_user_id uuid)
returns undefined
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.blocks (blocker_id, blocked_id)
  values (auth.uid(), p_user_id)
  on conflict do nothing;
end;
$$;

-- RPC: unblock_user
create or replace function public.unblock_user(p_user_id uuid)
returns undefined
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.blocks
  where blocker_id = auth.uid() and blocked_id = p_user_id;
end;
$$;

-- Function: is_blocked_between
create or replace function public.is_blocked_between(p_user_a uuid, p_user_b uuid)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.blocks
    where (blocker_id = p_user_a and blocked_id = p_user_b)
       or (blocker_id = p_user_b and blocked_id = p_user_a)
  );
$$;

-- RLS policies for messages (members can read their conversation messages)
drop policy if exists "Conversation members can read messages" on public.messages;
create policy "Conversation members can read messages"
  on public.messages for select to authenticated
  using (public.is_conversation_member(conversation_id));

-- RLS policies for conversations
drop policy if exists "Members can see their conversations" on public.conversations;
create policy "Members can see their conversations"
  on public.conversations for select to authenticated
  using (public.is_conversation_member(id));

drop policy if exists "Members can see conversation members" on public.conversation_members;
create policy "Members can see conversation members"
  on public.conversation_members for select to authenticated
  using (public.is_conversation_member(conversation_id));

-- Storage bucket for vault
insert into storage.buckets (id, name, public, file_size_limit)
values ('vault', 'vault', false, 1073741824)
on conflict (id) do update set public = false, file_size_limit = 1073741824;

-- Storage policies for vault bucket
drop policy if exists "Owners and conversation recipients can read vault files" on storage.objects;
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

drop policy if exists "Users can upload vault files to their own path" on storage.objects;
create policy "Users can upload vault files to their own path"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'vault' and split_part(name, '/', 1) = (select auth.uid())::text);

drop policy if exists "Owners can update vault objects" on storage.objects;
create policy "Owners can update vault objects"
  on storage.objects for update to authenticated
  using (bucket_id = 'vault' and split_part(name, '/', 1) = (select auth.uid())::text)
  with check (bucket_id = 'vault' and split_part(name, '/', 1) = (select auth.uid())::text);

drop policy if exists "Owners can delete vault objects" on storage.objects;
create policy "Owners can delete vault objects"
  on storage.objects for delete to authenticated
  using (bucket_id = 'vault' and split_part(name, '/', 1) = (select auth.uid())::text);

-- Storage bucket for chat-media
insert into storage.buckets (id, name, public, file_size_limit)
values ('chat-media', 'chat-media', false, 26214400)
on conflict (id) do update set public = false, file_size_limit = 26214400;

-- Storage bucket for story-media
insert into storage.buckets (id, name, public, file_size_limit)
values ('story-media', 'story-media', false, 26214400)
on conflict (id) do update set public = false, file_size_limit = 26214400;
