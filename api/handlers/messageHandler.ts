/**
 * Message Handler - Processes text commands
 */

import type TelegramBot from "node-telegram-bot-api";
import type { RedisClientType } from "redis";

import { sendQuestionMessage } from "@/services/questionSender.js";
import { sendPackMessage } from "@/services/packSender.js";
import { sendMenuScreen } from "./commands/menuCommand.js";
import { getChatInteractionSettings } from "@/services/chatInteractionSettings.js";
import cronCommand from "./commands/cronCommand.js";
import statsCommand from "./commands/statsCommand.js";
import type { Complexity } from "@/types/question.js";
import { resolveChatTitle } from "@/utils/telegramChat.js";

interface TelegramMessage {
  chat?: {
    id?: number | string;
    title?: string;
    first_name?: string;
    last_name?: string;
    username?: string;
  };
  text?: string;
  message_thread_id?: number;
}

const COMPLEXITY_MAP: Record<string, Complexity> = {
  "/question": "random",
  "/questioneasy": "easy",
  "/questionmedium": "medium",
  "/questionhard": "hard",
};

/**
 * Extract question id from a message text.
 * Looks at the second whitespace-separated token and pulls out
 * the numeric id from it, regardless of format.
 *
 * `"#i12345"` -> `"12345"`
 * `"#12345"` -> `"12345"`
 * `"i12345"` -> `"12345"`
 * `"https://gotquestions.online/question/12345"` -> `"12345"`
 * `"just some text"` -> `null`
 */
function extractQuestionId(messageText: string): string | null {
  const parts = messageText.split(/\s+/);

  if (parts.length < 2) {
    return null;
  }

  const tag = parts[1];
  const match = tag.match(/(\d+)\s*$/);

  if (match && match.length > 1) {
    return match[1];
  }

  console.error(`[E][GotQuestionsOnlineLoader] Failed to extract Question ID from tag ${tag}`);

  return null;
}

async function handleQuestionCommand(
  bot: TelegramBot,
  redis: RedisClientType | null,
  chatId: number | string,
  messageText: string,
  threadId: number | undefined,
  title: string | undefined,
): Promise<void> {
  const questionId = extractQuestionId(messageText);
  const parts = messageText.split(/\s+/);
  const complexity = COMPLEXITY_MAP[parts[0] ?? ""] ?? "random";

  await sendQuestionMessage(
    bot,
    redis ?? undefined,
    chatId,
    complexity,
    questionId ?? undefined,
    threadId,
    title,
  );
}

async function handlePackCommand(
  bot: TelegramBot,
  redis: RedisClientType | null,
  chatId: number | string,
  messageText: string,
  threadId: number | undefined,
): Promise<void> {
  const parts = messageText.split(/\s+/);
  const packId = parts.length > 1 && /^\d+$/.test(parts[1] ?? "") ? parts[1] : null;

  await sendPackMessage(bot, redis ?? undefined, chatId, packId, threadId);
}

/**
 * Main message handler
 */
export default async function messageHandler(
  bot: TelegramBot,
  redis: RedisClientType | null,
  message: TelegramMessage,
): Promise<void> {
  const chatId = message.chat?.id;
  const messageText = message.text;
  const threadId = message.message_thread_id;

  if (!chatId) {
    console.error("Invalid message structure: missing chat.id");
    return;
  }

  if (!messageText) return;

  const match = messageText.match(
    /^\/(question|questioneasy|questionmedium|questionhard|start|help|info|menu|pack|stats|cron)(?:@([A-Za-z0-9_]+))?(?=\s|$)/,
  );
  if (!match) return;
  const command = `/${match[1]}`;

  try {
    if (match[2]) {
      const me = await bot.getMe();
      if (me.username?.toLowerCase() !== match[2].toLowerCase()) return;
    }
    const settings = await getChatInteractionSettings(chatId, threadId);
    if (!settings.commands_enabled) return;
    const normalizedText = command + messageText.slice(match[0].length);

    if (command === "/cron") {
      await cronCommand(bot, message, threadId);
    } else if (command === "/stats") {
      await statsCommand(bot, message, threadId);
    } else if (command in COMPLEXITY_MAP) {
      await handleQuestionCommand(
        bot,
        redis,
        chatId,
        normalizedText,
        threadId,
        resolveChatTitle(message.chat),
      );
    } else if (
      match[1] === "menu" ||
      match[1] === "start" ||
      match[1] === "help" ||
      match[1] === "info"
    ) {
      await sendMenuScreen(bot, chatId, threadId, match[1]);
    } else if (command === "/pack") {
      await handlePackCommand(bot, redis, chatId, normalizedText, threadId);
    }
  } catch (error) {
    console.error("Error handling message:", error);
  }
}
