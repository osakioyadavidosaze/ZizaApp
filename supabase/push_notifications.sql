create table if not exists public.push_tokens (
  user_id uuid not null references public.profiles (id) on delete cascade,
  token text not null,
  platform text not null check (platform = 'android'),
  updated_at timestamptz not null default now(),
  primary key (user_id, token)
);

alter table public.push_tokens enable row level security;

drop policy if exists "Users manage their own push tokens" on public.push_tokens;
create policy "Users manage their own push tokens"
  on public.push_tokens for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

revoke all on public.push_tokens from anon, authenticated;
grant select, insert, update, delete on public.push_tokens to authenticated;

drop policy if exists "Users receive their own call notification topic" on realtime.messages;
drop policy if exists "Conversation members receive call notifications" on realtime.messages;
create policy "Conversation members receive call notifications"
  on realtime.messages for select to authenticated
  using (
    case
      when realtime.topic() ~ '^ziza:call-notifications:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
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

drop policy if exists "Conversation members send call notifications to recipients" on realtime.messages;
create policy "Conversation members send call notifications to recipients"
  on realtime.messages for insert to authenticated
  with check (
    case
      when realtime.topic() ~ '^ziza:call-notifications:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        and payload ->> 'kind' = 'invite'
        and payload ->> 'call_id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        and payload ->> 'mode' in ('audio', 'video')
        and payload ->> 'from_user_id' = (select auth.uid())::text
        and payload ->> 'to_user_id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        and payload ->> 'conversation_id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        and payload ->> 'conversation_id' = split_part(realtime.topic(), ':', 3)
      then public.is_conversation_member((payload ->> 'conversation_id')::uuid)
        and public.is_conversation_member(
          (payload ->> 'conversation_id')::uuid,
          (payload ->> 'to_user_id')::uuid
        )
        and not public.is_blocked_between(
          (payload ->> 'to_user_id')::uuid,
          (select auth.uid())
        )
      else false
    end
  );
