import type TelegramBot from "node-telegram-bot-api";
import { MESSAGES } from "@/bot/constants.js";
import type { CallbackAction } from "@/types/telegram.js";

function button(text: string, data: CallbackAction) {
  return { text, callback_data: JSON.stringify(data) };
}

const random = button(MESSAGES.DIFFICULTY_RANDOM, { action: "question", complexity: "random" });
const menu = button(MESSAGES.BUTTON_MENU, { action: "menu" });
const help = button(MESSAGES.MENU_HELP, { action: "help" });
const info = button(MESSAGES.MENU_INFO, { action: "info" });

const screens = {
  start: { text: MESSAGES.START, keyboard: [[random], [menu], [help, info]] },
  help: { text: MESSAGES.HELP, keyboard: [[menu], [info]] },
  info: { text: MESSAGES.INFO, keyboard: [[random], [menu, help]] },
  menu: {
    text: MESSAGES.MENU_TITLE,
    keyboard: [
      [button(MESSAGES.DIFFICULTY_EASY, { action: "question", complexity: "easy" })],
      [button(MESSAGES.DIFFICULTY_MEDIUM, { action: "question", complexity: "medium" })],
      [button(MESSAGES.DIFFICULTY_HARD, { action: "question", complexity: "hard" })],
      [random],
      [button(MESSAGES.MENU_STATS, { action: "stats" })],
      [button(MESSAGES.MENU_CRON, { action: "cronStatus" })],
      [help, info],
    ],
  },
};

export async function sendMenuScreen(
  bot: TelegramBot,
  chatId: number | string,
  threadId: number | undefined,
  screen: keyof typeof screens,
) {
  const { text, keyboard } = screens[screen];
  await bot.sendMessage(chatId, text, {
    ...(threadId ? { message_thread_id: threadId } : {}),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: keyboard },
  });
}
