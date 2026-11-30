alter type public.message_type add value if not exists 'video';
alter type public.message_type add value if not exists 'call';
alter type public.disappearing_message_setting add value if not exists '1m';
alter type public.disappearing_message_setting add value if not exists '1h';
