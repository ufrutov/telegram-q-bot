-- Telegram refreshes title independently of the dashboard's per-topic override.
alter table "tq-bot-chats"
  add column if not exists custom_title text
    check (char_length(custom_title) between 1 and 128 and custom_title = btrim(custom_title));

-- Resolve the name before sorting and paginating the chat list.
alter table "tq-bot-chats"
  add column if not exists display_title text
    generated always as (coalesce(custom_title, title)) stored;
