/**
 * Bot Constants - Centralized strings and configuration
 */

import pkg from "../../package.json" with { type: "json" };
import type { Complexity } from "@/types/question.js";

export const TARGET_DOMAIN = "gotquestions.online";
export const PACK_MAX_QUESTIONS_TO_SHOW = 36;
export const PACK_QUESTIONS_PER_ROW = 6;

/** Emoji mapped to each complexity level. */
export const COMPLEXITY_EMOJI: Record<Complexity, string> = {
  random: "🌀",
  easy: "🎯",
  medium: "💡",
  hard: "🤯",
};

export const MESSAGES = {
  MENU_HELP: "📖 Помощь",
  MENU_INFO: "ℹ️ О боте",
  BUTTON_MENU: "❓ Меню",
  START: `👋 <b>Добро пожаловать в «Что? Где? Когда?»</b>

Проверяйте свою эрудицию, тренируйте логику и играйте вместе с друзьями!

🎯 Выбирайте сложность вопросов
📦 Играйте целые турнирные пакеты
✨ Получайте подсказки от ИИ
📊 Следите за своей статистикой
⏰ Получайте новый вопрос каждый день

Готовы начать?`,
  HELP: `📖 <b>Справка по командам</b>

<b>❓ Вопросы</b>

/question — случайный вопрос
/questioneasy — лёгкий вопрос
/questionmedium — стандартный вопрос
/questionhard — сложный вопрос
/pack — случайный пакет вопросов

<b>🎮 Как играть</b>

Получите вопрос и попробуйте найти ответ самостоятельно или вместе с командой.

✨ <b>Подсказка</b> — получить подсказку от ИИ
📖 <b>Ответ</b> — посмотреть правильный ответ
✅ <b>Засчитать ответ</b> — отметить вопрос как отвеченный

<b>⏰ Ежедневный вопрос</b>

/cron on — включить
/cron off — выключить
/cron status — проверить состояние

<b>📋 Остальные команды</b>

/menu — главное меню
/stats — статистика чата
/info — информация о боте
/help — справка по командам

<b>💡 Полезно знать</b>

Можно загрузить конкретный вопрос или пакет по номеру:

<code>/question 12345</code>
<code>/pack 12345</code>`,
  INFO: `ℹ️ <b>Что? Где? Когда?</b>

Telegram-бот для любителей интеллектуальных игр.

Играйте самостоятельно или вместе с друзьями, обсуждайте вопросы в групповых чатах и совершенствуйте свои навыки.

<b>Возможности</b>

🎯 Вопросы разной сложности
📦 Турнирные пакеты вопросов
✨ Подсказки на основе ИИ
📊 Статистика и серии ответов
⏰ Ежедневная отправка вопросов
💬 Поддержка групп и тем

<b>📚 Источники вопросов</b>

• <a href="https://gotquestions.online">gotquestions.online</a>
• <a href="https://questions.chgk.info">questions.chgk.info</a>

<b>Версия:</b> ${pkg.version}`,
  MENU_TITLE: "❓ Меню:",
  DIFFICULTY_EASY: "🎯 Лёгкий вопрос",
  DIFFICULTY_MEDIUM: "💡 Стандартный вопрос",
  DIFFICULTY_HARD: "🤯 Сложный вопрос",
  DIFFICULTY_RANDOM: "🌀 Случайный вопрос",
  MENU_STATS: "📊 Статистика",
  MENU_CRON: "⏰ Ежедневный вопрос",

  CRON_ENABLE: "✅ Включить",
  CRON_DISABLE: "⏸ Выключить",

  LOADING_QUESTION: "🔄 Загружаю вопрос...",
  LOADING_PACK: "🔄 Загружаю пакет...",

  ANSWER_TITLE: "Ответ на вопрос",
  ANSWER_EXPIRED: "⏰ Время ответа истекло.\nУвидеть ответ можно по ссылке ниже ↗️",
  ANSWER_LOAD_FAILED: "⚠️ Не удалось загрузить ответ. Попробуйте ещё раз.",
  HINT_EXPIRED: "⏰ Время подсказки истекло.",
  HINT_LOADING: "✨ Загружаю подсказку...",
  HINT_LOAD_FAILED: "⚠️ Не удалось загрузить подсказку. Попробуйте ещё раз.",

  BUTTON_ANSWER: "📖 Ответ",
  BUTTON_HINT: "✨ Подсказка",
  BUTTON_PLAY_PACK: "📦 Играть весь пакет",
  BUTTON_ANSWERED: "✅ Засчитать ответ",
  BUTTON_QUESTION_PREFIX: "❓ Вопрос",

  ANSWER_COUNTED: "✅ Ответ засчитан\nПосмотреть статистику можно в меню или командой /stats.",

  ERROR_LOADING_QUESTION: "❌ Ошибка при загрузке вопроса",
  ERROR_LOADING_ANSWER: "❌ Ошибка при загрузке ответа",
  ERROR_LOADING_HINT: "❌ Ошибка при загрузке подсказки",
  ERROR_LOADING_PACK: "❌ Ошибка при загрузке пакета. Попробуйте позже.",
} as const;
