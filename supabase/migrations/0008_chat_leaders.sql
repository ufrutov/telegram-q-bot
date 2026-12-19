-- Count repeat deliveries once. Legacy sends without question IDs stand alone.
create or replace function tq_bot_chat_leaders()
returns table (metric text, place bigint, chat_id uuid, answered bigint, questions bigint)
language sql stable
as $$
  with questions_by_chat as (
    select s.chat_id, bool_or(s.question_answered) as solved
    from "tq-bot-question_sends" s
    where not s.is_integration_test
    group by s.chat_id, s.question_id, case when s.question_id is null then s.id end
  ), totals as (
    select q.chat_id, count(*) filter (where q.solved) as answered, count(*) as questions
    from questions_by_chat q
    group by q.chat_id
    having bool_or(q.solved)
  )
  (select 'answers', rank() over (order by t.answered desc), t.*
   from totals t order by 2, t.chat_id limit 5)
  union all
  (select 'rate', rank() over (order by t.answered::numeric / t.questions desc), t.*
   from totals t where t.questions >= 10
   order by 2, t.answered desc, t.chat_id limit 5);
$$;

revoke execute on function tq_bot_chat_leaders() from public, anon, authenticated;
grant execute on function tq_bot_chat_leaders() to service_role;
