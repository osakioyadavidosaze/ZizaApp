create table public.call_signals (
  id uuid primary key default gen_random_uuid(),
  call_id uuid not null,
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  caller_id uuid not null references public.profiles (id) on delete cascade,
  callee_id uuid not null references public.profiles (id) on delete cascade,
  call_type text not null check (call_type in ('audio', 'video')),
  status text not null default 'ringing' check (status in ('ringing', 'accepted', 'ended')),
  offer jsonb not null check (jsonb_typeof(offer) = 'object'),
  answer jsonb check (answer is null or jsonb_typeof(answer) = 'object'),
  caller_candidates jsonb not null default '[]'::jsonb check (jsonb_typeof(caller_candidates) = 'array'),
  callee_candidates jsonb not null default '[]'::jsonb check (jsonb_typeof(callee_candidates) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (call_id, callee_id),
  check (caller_id <> callee_id)
);

create index call_signals_callee_status_idx
  on public.call_signals (callee_id, status, created_at desc);
create index call_signals_call_id_idx on public.call_signals (call_id);

alter table public.call_signals enable row level security;
alter table public.call_signals replica identity full;

create policy "Call participants can read their call signals"
  on public.call_signals for select to authenticated
  using (caller_id = (select auth.uid()) or callee_id = (select auth.uid()));

create policy "Callers can create signals for conversation members"
  on public.call_signals for insert to authenticated
  with check (
    caller_id = (select auth.uid())
    and status = 'ringing'
    and public.is_conversation_member(conversation_id)
    and exists (
      select 1
      from public.conversation_members recipient
      where recipient.conversation_id = call_signals.conversation_id
        and recipient.user_id = call_signals.callee_id
    )
  );

revoke all on public.call_signals from anon, authenticated;
grant select on public.call_signals to authenticated;
grant insert (call_id, conversation_id, caller_id, callee_id, call_type, status, offer)
  on public.call_signals to authenticated;

create function public.append_call_candidate(
  p_signal_id uuid,
  p_candidate jsonb,
  p_candidate_side text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_signal public.call_signals%rowtype;
begin
  if auth.uid() is null or p_candidate_side is null
    or p_candidate_side not in ('caller', 'callee')
    or jsonb_typeof(p_candidate) is distinct from 'object' then
    return false;
  end if;

  select * into v_signal
  from public.call_signals
  where id = p_signal_id;
  if not found or v_signal.status = 'ended'
    or (p_candidate_side = 'caller' and v_signal.caller_id <> auth.uid())
    or (p_candidate_side = 'callee' and v_signal.callee_id <> auth.uid()) then
    return false;
  end if;

  if p_candidate_side = 'caller' then
    update public.call_signals
    set caller_candidates = case
          when caller_candidates @> jsonb_build_array(p_candidate) then caller_candidates
          else caller_candidates || jsonb_build_array(p_candidate)
        end,
        updated_at = now()
    where id = p_signal_id and status <> 'ended';
  else
    update public.call_signals
    set callee_candidates = case
          when callee_candidates @> jsonb_build_array(p_candidate) then callee_candidates
          else callee_candidates || jsonb_build_array(p_candidate)
        end,
        updated_at = now()
    where id = p_signal_id and status <> 'ended';
  end if;

  return found;
end;
$$;

create function public.respond_to_call_signal(
  p_signal_id uuid,
  p_status text,
  p_answer jsonb default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or p_status is null or p_status not in ('accepted', 'ended')
    or (p_status = 'accepted' and (p_answer is null or jsonb_typeof(p_answer) is distinct from 'object')) then
    return false;
  end if;

  update public.call_signals
  set status = p_status,
      answer = case when p_status = 'accepted' then p_answer else null end,
      updated_at = now()
  where id = p_signal_id
    and callee_id = auth.uid()
    and status = 'ringing';

  return found;
end;
$$;

create function public.end_call_signal(p_signal_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then return false; end if;

  update public.call_signals
  set status = 'ended', updated_at = now()
  where id = p_signal_id
    and status <> 'ended'
    and (caller_id = auth.uid() or callee_id = auth.uid());

  return found;
end;
$$;

revoke all on function public.append_call_candidate(uuid, jsonb, text) from public, anon;
revoke all on function public.respond_to_call_signal(uuid, text, jsonb) from public, anon;
revoke all on function public.end_call_signal(uuid) from public, anon;
grant execute on function public.append_call_candidate(uuid, jsonb, text) to authenticated;
grant execute on function public.respond_to_call_signal(uuid, text, jsonb) to authenticated;
grant execute on function public.end_call_signal(uuid) to authenticated;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'call_signals'
  ) then
    alter publication supabase_realtime add table public.call_signals;
  end if;
end;
$$;
