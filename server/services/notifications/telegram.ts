import { getEncryptor, looksLikeEncryptedValue } from "../../security";
import { TELEGRAM_CHAT_ID_PATTERN, type TelegramBotStatus } from "../../../shared/telegram";
import { callTelegramPatiently, isInvalidTokenError, TelegramApiError } from "../telegram/api";
import { getTelegramBotStatus, setTelegramBotStatus } from "../telegram/bot-status";
import { decryptStored, getMainBotToken, getTelegramBotSettings, TELEGRAM_TURNED_OFF_MESSAGE } from "../telegram/settings";
import { decorateNotificationTitle } from "./presentation";
import { resolveNotificationLinkLabel, resolveNotificationLinkUrl } from "./link-target";
import type { NotificationConfig, NotificationProvider } from "./types";

const STORED_SENTINEL = "(stored)";
const OWN_BOT_REFUSED_MESSAGE = "The Telegram bot is set up under Settings → Integrations";
const CONFIG_KEYS = new Set(["telegramBotToken", "chatId", "chatDisplayName"]);
const MAX_CHAT_NAME_LENGTH = 128;

export const TELEGRAM_NOT_CONFIGURED_MESSAGE =
  "No Telegram bot is set up. Add one under Settings → Integrations.";
export const TELEGRAM_NOT_CONNECTED_MESSAGE =
  "No Telegram chat is connected yet. Edit this notification and click \"Connect chat\".";
const TELEGRAM_CANNOT_WRITE_MESSAGE =
  "Telegram does not let the bot write to this chat. Open the bot in Telegram and press Start, or connect the chat again.";

export interface TelegramConfig {
  /**
   * Encrypted token of the channel's own bot. Only channels from before the bot was
   * set up in Settings have one, and only when it was not the bot that moved there.
   */
  telegramBotToken?: string;
  chatId?: string;
  chatDisplayName?: string;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readTelegramConfig(config: NotificationConfig): TelegramConfig {
  const telegramBotToken = readString(config.telegramBotToken);
  const chatId = readString(config.chatId);
  const chatDisplayName = readString(config.chatDisplayName)?.slice(0, MAX_CHAT_NAME_LENGTH);
  return {
    ...(telegramBotToken ? { telegramBotToken } : {}),
    ...(chatId ? { chatId } : {}),
    ...(chatId && chatDisplayName ? { chatDisplayName } : {}),
  };
}

/** The token a channel sends with: its own bot's, or that of the bot in Settings. Null for both while Telegram is off. */
export function resolveTelegramBotToken(config: NotificationConfig): string | null {
  if (!getTelegramBotSettings().enabled) return null;
  const { telegramBotToken } = readTelegramConfig(config);
  return telegramBotToken ? decryptStored(telegramBotToken) : getMainBotToken();
}

/** Whether a channel has a bot, but Telegram is turned off. */
function isTurnedOff(config: NotificationConfig): boolean {
  const { enabled, botToken } = getTelegramBotSettings();
  return !enabled && !!(readTelegramConfig(config).telegramBotToken || botToken);
}

export function invalidTokenMessage(ownBot: boolean): string {
  return ownBot
    ? "Telegram rejected the bot token of this notification. Edit the notification and connect the chat again to use the bot from Settings."
    : "Telegram rejected the bot token. Copy the current token from @BotFather and save it under Settings → Integrations.";
}

function escapeTelegramHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Why a config sent to the API is refused: a channel can only keep or give up a bot of its own. */
export function checkIncomingTelegramConfig(config: NotificationConfig): string | null {
  const { telegramBotToken } = readTelegramConfig(config);
  return telegramBotToken && telegramBotToken !== STORED_SENTINEL ? OWN_BOT_REFUSED_MESSAGE : null;
}

export const telegramProvider: NotificationProvider = {
  name: "telegram",

  sanitizeConfig(config) {
    return { ...readTelegramConfig(config) };
  },

  maskConfig(config) {
    const telegram = readTelegramConfig(config);
    const botToken = resolveTelegramBotToken(config);
    const botStatus: TelegramBotStatus | undefined = isTurnedOff(config)
      ? "disabled"
      : botToken
        ? getTelegramBotStatus(botToken)
        : telegram.telegramBotToken ? "invalid-token" : "not-configured";
    return {
      ...telegram,
      ...(telegram.telegramBotToken ? { telegramBotToken: STORED_SENTINEL } : {}),
      ...(botStatus ? { botStatus } : {}),
    };
  },

  mergeConfig(storedConfig, incomingConfig) {
    const incoming = readTelegramConfig(incomingConfig);
    const merged: NotificationConfig = { ...readTelegramConfig(storedConfig) };
    if ("chatId" in incomingConfig) {
      merged.chatId = incoming.chatId;
      merged.chatDisplayName = incoming.chatDisplayName;
    }
    // A channel can keep its own bot or give it up; validation refuses another one.
    if ("telegramBotToken" in incomingConfig && incoming.telegramBotToken !== STORED_SENTINEL) {
      merged.telegramBotToken = incoming.telegramBotToken;
    }
    return { ...readTelegramConfig(merged) };
  },

  prepareConfigForStorage(config) {
    const { telegramBotToken, ...rest } = readTelegramConfig(config);
    if (!telegramBotToken || telegramBotToken === STORED_SENTINEL) return rest;
    return {
      telegramBotToken: looksLikeEncryptedValue(telegramBotToken)
        ? telegramBotToken
        : getEncryptor().encrypt(telegramBotToken),
      ...rest,
    };
  },

  validateConfig(config) {
    for (const key of Object.keys(config)) {
      if (!CONFIG_KEYS.has(key)) return `Unsupported telegram config key: ${key}`;
    }
    const telegram = readTelegramConfig(config);
    // Also refuses the placeholder of a stored token, which only means something with its channel.
    if (telegram.telegramBotToken && !looksLikeEncryptedValue(telegram.telegramBotToken)) {
      return OWN_BOT_REFUSED_MESSAGE;
    }
    if (telegram.chatId && !TELEGRAM_CHAT_ID_PATTERN.test(telegram.chatId)) {
      return "The Telegram chat ID is invalid";
    }
    return null;
  },

  isTurnedOff,

  async send(payload, config) {
    if (isTurnedOff(config)) return { success: false, error: TELEGRAM_TURNED_OFF_MESSAGE };
    const telegram = readTelegramConfig(config);
    const ownBot = !!telegram.telegramBotToken;
    const botToken = resolveTelegramBotToken(config);
    if (!botToken) {
      return { success: false, error: ownBot ? invalidTokenMessage(true) : TELEGRAM_NOT_CONFIGURED_MESSAGE };
    }
    if (!telegram.chatId) {
      // Connecting a chat needs a working bot, so a rejected token is the thing to fix first.
      const tokenRejected = getTelegramBotStatus(botToken) === "invalid-token";
      return {
        success: false,
        error: tokenRejected ? invalidTokenMessage(ownBot) : TELEGRAM_NOT_CONNECTED_MESSAGE,
      };
    }

    try {
      await callTelegramPatiently(botToken, "sendMessage", {
        chat_id: telegram.chatId,
        text: [
          `<b>${escapeTelegramHtml(decorateNotificationTitle(payload))}</b>`,
          escapeTelegramHtml(payload.body),
        ].filter(Boolean).join("\n\n"),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [[{
            text: resolveNotificationLinkLabel(payload),
            url: resolveNotificationLinkUrl(payload),
          }]],
        },
      });
      if (getTelegramBotStatus(botToken) === "invalid-token") setTelegramBotStatus(botToken, "ok");
      return { success: true, statusCode: 200, summary: "telegram message sent" };
    } catch (error) {
      const statusCode = error instanceof TelegramApiError && error.status ? error.status : undefined;
      if (isInvalidTokenError(error)) {
        // A bot that takes no commands is not polled, so nothing else would notice.
        setTelegramBotStatus(botToken, "invalid-token");
        return { success: false, error: invalidTokenMessage(ownBot), statusCode };
      }
      const message = error instanceof Error ? error.message : String(error);
      if (statusCode === 403 || /chat not found/i.test(message)) {
        return { success: false, error: TELEGRAM_CANNOT_WRITE_MESSAGE, statusCode };
      }
      return {
        success: false,
        error: statusCode ? `telegram returned ${statusCode}: ${message}` : message,
        statusCode,
        ...(statusCode ? { summary: `telegram returned ${statusCode}` } : {}),
      };
    }
  },
};
