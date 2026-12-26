import {
  createTranslator,
  pickLanguage,
  type SupportedLanguage,
  type Translator,
} from "../i18n";
import { getUserPreferences } from "../user-service";
import { logger } from "../../logger";
import { getAppName } from "../branding-service";
import { callTelegram, callTelegramPatiently } from "./api";
import { getTelegramBotSettings } from "./settings";
import { can } from "./gateway";
import type { TelegramAccess, TelegramAccessProblem } from "./links";

const MAX_MESSAGE_LENGTH = 3500;

export interface TelegramButton {
  text: string;
  callback_data: string;
}

export interface MessageOptions {
  html?: boolean;
  keyboard?: TelegramButton[][];
}

/** The language to write to someone in: their own choice, then the one of their Telegram app. */
export function languageFor(userId: number | null, telegramLanguage?: string): SupportedLanguage {
  // "browser" is no language, so it falls through to the app's.
  const preference = userId === null ? undefined : getUserPreferences(userId).language;
  return pickLanguage(preference, telegramLanguage);
}

export function translatorFor(userId: number | null, telegramLanguage?: string): Translator {
  return createTranslator(languageFor(userId, telegramLanguage));
}

export function describeProblem(t: Translator, problem: TelegramAccessProblem): string {
  const appName = getAppName();
  switch (problem) {
    case "commands-off": return t("server.telegram.commandsOff", { appName });
    case "not-connected": return t("server.telegram.notConnected", { appName });
    case "account-unavailable": return t("server.telegram.accountUnavailable", { appName });
    case "paused": return t("server.telegram.paused", { appName });
  }
}

export function truncateMessage(value: string): string {
  return value.length > MAX_MESSAGE_LENGTH
    ? `${value.slice(0, MAX_MESSAGE_LENGTH - 1)}…`
    : value;
}

/** Sends a message without checking access: for the bot's own answers, not for anything about systems. */
export async function sendMessage(
  botToken: string,
  chatId: string,
  text: string,
  { html, keyboard }: MessageOptions = {},
): Promise<void> {
  try {
    await callTelegramPatiently(botToken, "sendMessage", {
      chat_id: chatId,
      // Cutting HTML could break a tag, so those messages limit their own length.
      text: html ? text : truncateMessage(text),
      ...(html ? { parse_mode: "HTML" } : {}),
      disable_web_page_preview: true,
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  } catch (error) {
    // Expected when something finishes after Telegram was turned off.
    if (!getTelegramBotSettings().enabled) return;
    logger.error("Telegram message could not be sent", { error: String(error) });
  }
}

/** Every button press needs an answer, or Telegram keeps showing it as loading. */
export async function answerCallback(botToken: string, callbackId: string, text?: string): Promise<void> {
  await callTelegram(botToken, "answerCallbackQuery", {
    callback_query_id: callbackId,
    ...(text ? { text } : {}),
  }).catch((error) => {
    logger.debug("Telegram button press could not be answered", { error: String(error) });
  });
}

export interface CommandInfo {
  command: string;
  usage: string;
  description: string;
}

/** The commands a connection may use now, for /help and the menu of the Telegram app. */
export function listCommands(access: TelegramAccess, t: Translator): CommandInfo[] {
  const check = can(access, "updates:check");
  const apply = can(access, "updates:apply");
  const commands: Array<[command: string, args: string, available: boolean]> = [
    ["menu", "", true],
    ["status", "", true],
    ["packages", " <id>", true],
    ["refresh", " <id|all>", check],
    ["upgrade", " <id|all>", apply],
    ["fullupgrade", " <id|all>", apply],
    ["upgradepkg", " <id> <package>", apply],
    ["version", "", true],
    ["help", "", true],
    ["disconnect", "", true],
  ];
  return commands
    .filter(([, , available]) => available)
    .map(([command, args]) => ({
      command,
      usage: `/${command}${args}`,
      description: t(`server.telegram.command.${command}`),
    }));
}
