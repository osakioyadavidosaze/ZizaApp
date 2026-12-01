alter table public.profiles
  add column if not exists is_pro boolean not null default false,
  add column if not exists storage_limit_bytes bigint not null default 104857600,
  add column if not exists selected_theme text not null default 'obsidian',
  add column if not exists selected_icon text not null default 'default',
  add column if not exists pro_plan text,
  add column if not exists pro_expires_at timestamptz;

update public.profiles
set storage_limit_bytes = case when is_pro then 10737418240 else 104857600 end;

alter table public.profiles
  drop constraint if exists profiles_selected_theme_check,
  add constraint profiles_selected_theme_check
    check (selected_theme in ('obsidian', 'royal-gold', 'emerald-matrix', 'sunset-crimson')),
  drop constraint if exists profiles_selected_icon_check,
  add constraint profiles_selected_icon_check
    check (selected_icon in ('default', 'gold', 'stealth', 'neon')),
  drop constraint if exists profiles_storage_limit_bytes_check,
  add constraint profiles_storage_limit_bytes_check
    check (
      (is_pro and storage_limit_bytes = 10737418240)
      or (not is_pro and storage_limit_bytes = 104857600)
    ),
  drop constraint if exists profiles_pro_plan_check,
  add constraint profiles_pro_plan_check
    check (pro_plan is null or pro_plan in ('monthly', 'lifetime')),
  drop constraint if exists profiles_pro_expiry_check,
  add constraint profiles_pro_expiry_check
    check (pro_plan <> 'monthly' or pro_expires_at is not null);

create or replace function public.enforce_profile_pro_entitlements()
returns trigger
language plpgsql
set search_path = public, pg_catalog
as $$
begin
  if auth.uid() = old.id then
    if new.is_pro is distinct from old.is_pro
      or new.storage_limit_bytes is distinct from old.storage_limit_bytes
      or new.pro_plan is distinct from old.pro_plan
      or new.pro_expires_at is distinct from old.pro_expires_at then
      raise exception 'Pro membership and storage limits can only be changed by an administrator'
        using errcode = '42501';
    end if;
    if not old.is_pro
      and (new.selected_theme is distinct from old.selected_theme
        or new.selected_icon is distinct from old.selected_icon) then
      raise exception 'Custom themes and app icons require Ziza Pro'
        using errcode = '42501';
    end if;
  end if;

  new.storage_limit_bytes := case when new.is_pro then 10737418240 else 104857600 end;
  return new;
end;
$$;

drop trigger if exists profiles_enforce_pro_entitlements on public.profiles;
create trigger profiles_enforce_pro_entitlements
  before insert or update on public.profiles
  for each row execute function public.enforce_profile_pro_entitlements();

grant update (selected_theme, selected_icon) on public.profiles to authenticated;

create or replace function public.get_vault_usage()
returns bigint
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select coalesce(sum(file_size), 0)::bigint
  from public.files
  where owner_id = auth.uid();
$$;

revoke all on function public.get_vault_usage() from public, anon;
grant execute on function public.get_vault_usage() to authenticated;

create or replace function public.expire_ziza_monthly_pro()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  expired_count integer;
begin
  update public.profiles
  set is_pro = false,
      pro_plan = null,
      pro_expires_at = null,
      storage_limit_bytes = 104857600
  where is_pro = true
    and pro_plan = 'monthly'
    and pro_expires_at <= now();

  get diagnostics expired_count = row_count;
  return expired_count;
end;
$$;

revoke all on function public.expire_ziza_monthly_pro() from public, anon, authenticated;
grant execute on function public.expire_ziza_monthly_pro() to service_role;

create extension if not exists pg_cron;

do $$
declare
  scheduled_job record;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for scheduled_job in
      select jobid from cron.job where jobname = 'ziza-expire-monthly-pro'
    loop
      perform cron.unschedule(scheduled_job.jobid);
    end loop;
    perform cron.schedule(
      'ziza-expire-monthly-pro',
      '*/15 * * * *',
      'select public.expire_ziza_monthly_pro()'
    );
  end if;
end;
$$;

create or replace function public.enforce_vault_storage_quota()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  quota_bytes bigint;
  current_bytes bigint;
begin
  if auth.uid() is not null and auth.uid() <> new.owner_id then
    raise exception 'You can only add files to your own vault'
      using errcode = '42501';
  end if;

  select storage_limit_bytes into quota_bytes
  from public.profiles
  where id = new.owner_id
  for update;

  if quota_bytes is null then
    raise exception 'Could not find a storage quota for this account'
      using errcode = '23503';
  end if;

  select coalesce(sum(file_size), 0) into current_bytes
  from public.files
  where owner_id = new.owner_id
    and id is distinct from new.id;

  if current_bytes + new.file_size > quota_bytes then
    raise exception 'Vault storage quota exceeded'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists files_enforce_storage_quota on public.files;
create trigger files_enforce_storage_quota
  before insert or update of owner_id, file_size on public.files
  for each row execute function public.enforce_vault_storage_quota();
