-- PostgREST computed field for ordering chats before applying the page limit.
create index if not exists tq_bot_question_sends_last_activity
  on public."tq-bot-question_sends" (chat_id, updated_at desc, id desc)
  where not is_integration_test;

create or replace function public.last_activity_at(public."tq-bot-chats")
returns timestamptz
language sql stable
as $$
  select s.updated_at
  from public."tq-bot-question_sends" s
  where s.chat_id = $1.id and not s.is_integration_test
  order by s.updated_at desc, s.id desc
  limit 1;
$$;

revoke execute on function public.last_activity_at(public."tq-bot-chats") from public, anon, authenticated;
grant execute on function public.last_activity_at(public."tq-bot-chats") to service_role;
