begin;

do $$
begin
  if to_regclass('public.profiles') is null
    or to_regclass('public.messages') is null
    or to_regclass('public.stories') is null
    or to_regclass('public.conversations') is null
    or to_regclass('public.conversation_members') is null
    or to_regclass('public.message_reactions') is null
    or to_regclass('public.message_receipts') is null
    or to_regclass('public.contacts') is null
    or to_regclass('public.blocks') is null
    or to_regclass('public.streaks') is null then
    raise exception 'Apply the Ziza core migrations before running final_fix.sql';
  end if;
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise exception 'The supabase_realtime publication does not exist';
  end if;
end;
$$;

create table if not exists public.folders (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  parent_id uuid,
  name text not null check (char_length(btrim(name)) between 1 and 255 and position('/' in name) = 0),
  created_at timestamptz not null default now(),
  unique (id, owner_id),
  foreign key (parent_id, owner_id) references public.folders (id, owner_id) on delete restrict
);

create table if not exists public.files (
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

alter table public.folders add column if not exists parent_id uuid;
alter table public.folders add column if not exists created_at timestamptz not null default now();
alter table public.files add column if not exists folder_id uuid;
alter table public.files add column if not exists file_name text generated always as (name) stored;
alter table public.files add column if not exists updated_at timestamptz not null default now();

create unique index if not exists folders_root_name_unique_idx
  on public.folders (owner_id, lower(name)) where parent_id is null;
create unique index if not exists folders_child_name_unique_idx
  on public.folders (owner_id, parent_id, lower(name)) where parent_id is not null;
create index if not exists files_owner_folder_idx on public.files (owner_id, folder_id, name);

alter table public.messages
  add column if not exists media_bucket text not null default 'chat-media',
  add column if not exists vault_file_id uuid references public.files (id) on delete set null;

alter table public.messages drop constraint if exists messages_check;
alter table public.messages drop constraint if exists messages_content_check;
alter table public.messages add constraint messages_content_check check (
  deleted_at is not null
  or (type = 'text' and body is not null and media_path is null)
  or (type = 'call' and body is not null and media_path is null)
  or (type in ('image', 'document', 'voice', 'video') and media_path is not null)
);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.messages'::regclass
      and conname = 'messages_media_bucket_check'
  ) then
    alter table public.messages
      add constraint messages_media_bucket_check check (media_bucket in ('chat-media', 'vault'));
  end if;
end;
$$;

alter table public.folders enable row level security;
alter table public.files enable row level security;
alter table public.messages enable row level security;
alter table public.message_reactions enable row level security;
alter table public.message_receipts enable row level security;
alter table public.stories enable row level security;
alter table public.profiles enable row level security;
alter table public.contacts enable row level security;
alter table public.conversations enable row level security;
alter table public.conversation_members enable row level security;
alter table public.blocks enable row level security;
alter table public.streaks enable row level security;

drop policy if exists "Owners can manage their folders" on public.folders;
create policy "Owners can manage their folders"
  on public.folders for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "Owners can manage their files" on public.files;
create policy "Owners can manage their files"
  on public.files for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (
    owner_id = (select auth.uid())
    and storage_path like owner_id::text || '/%'
  );

drop policy if exists "Conversation members can see files shared with them" on public.files;
create policy "Conversation members can see files shared with them"
  on public.files for select to authenticated
  using (
    exists (
      select 1
      from public.messages m
      where m.vault_file_id = files.id
        and m.media_bucket = 'vault'
        and m.deleted_at is null
        and (m.expires_at is null or m.expires_at > now())
        and public.is_conversation_member(m.conversation_id)
    )
  );

revoke all on public.folders, public.files from anon, authenticated;
grant select, insert, update, delete on public.folders, public.files to authenticated;

grant insert (media_bucket, vault_file_id) on public.messages to authenticated;

insert into storage.buckets (id, name, public, file_size_limit)
values ('vault', 'vault', false, 1073741824)
on conflict (id) do update
set name = excluded.name, public = false, file_size_limit = excluded.file_size_limit;

drop policy if exists "Owners and conversation recipients can read vault files" on storage.objects;
create policy "Owners and conversation recipients can read vault files"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'vault'
    and exists (
      select 1
      from public.files f
      where f.storage_path = storage.objects.name
        and (
          f.owner_id = (select auth.uid())
          or exists (
            select 1
            from public.messages m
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

alter table public.messages replica identity full;
alter table public.message_reactions replica identity full;
alter table public.message_receipts replica identity full;
alter table public.stories replica identity full;

do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'messages',
    'message_reactions',
    'message_receipts',
    'stories',
    'conversations',
    'conversation_members',
    'contacts'
  ] loop
    if to_regclass(format('public.%I', v_table)) is not null
      and not exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = v_table
      ) then
      execute format('alter publication supabase_realtime add table public.%I', v_table);
    end if;
  end loop;
end;
$$;

commit;
