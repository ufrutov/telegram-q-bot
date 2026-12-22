-- The result gains a streak column, so PostgreSQL requires recreating the function.
drop function if exists tq_bot_chat_leaders();

-- Count repeat deliveries once. Legacy sends without question IDs stand alone.
create or replace function tq_bot_chat_leaders()
returns table (metric text, place bigint, chat_id uuid, answered bigint, questions bigint, streak bigint)
language sql stable
as $$
  with questions_by_chat as (
    select s.chat_id, bool_or(s.question_answered is true) as solved,
           min(s.created_at) as first_sent_at,
           (array_agg(s.id order by s.created_at, s.id))[1] as first_id
    from "tq-bot-question_sends" s
    where not s.is_integration_test
    group by s.chat_id, s.question_id, case when s.question_id is null then s.id end
  ), ordered_questions as (
    -- Match tq_bot_get_answer_streak, partitioning the sequence by chat.
    select chat_id, solved,
           row_number() over (partition by chat_id order by first_sent_at desc, first_id desc) as position
    from questions_by_chat
  ), totals as (
    select q.chat_id, count(*) filter (where q.solved) as answered, count(*) as questions,
           coalesce(min(q.position) filter (where not q.solved) - 1, count(*)) as streak
    from ordered_questions q
    group by q.chat_id
    having bool_or(q.solved)
  )
  (select 'answers', rank() over (order by t.answered desc), t.*
   from totals t order by 2, t.chat_id limit 5)
  union all
  (select 'rate', rank() over (order by t.answered::numeric / t.questions desc), t.*
   from totals t where t.questions >= 10
   order by 2, t.answered desc, t.chat_id limit 5)
  union all
  (select 'streak', rank() over (order by t.streak desc), t.*
   from totals t where t.streak > 0
   order by 2, t.chat_id limit 5);
$$;

revoke execute on function tq_bot_chat_leaders() from public, anon, authenticated;
grant execute on function tq_bot_chat_leaders() to service_role;
