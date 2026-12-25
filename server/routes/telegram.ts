import { Hono } from "hono";
import type { SessionData } from "../auth/session";
import { logger } from "../logger";
import {
  TELEGRAM_BOT_TOKEN_PATTERN,
  type TelegramConnectState,
  type TelegramSettings,
} from "../../shared/telegram";
import { fetchBotUsername, isInvalidTokenError } from "../services/telegram/api";
import {
  getMainBotStatus,
  listOwnBotChannels,
  requestSync,
  resetForNewBot,
  startConnect,
  stopTurnedOff,
  TelegramBotError,
} from "../services/telegram/bot";
import { clearConnectCodes, deleteConnectCode, getConnectCode } from "../services/telegram/connect";
import { listTelegramLinks } from "../services/telegram/links";
import { dropRedundantBotTokens } from "../services/telegram/migration";
import {
  getTelegramBotSettings,
  saveTelegramBotSettings,
  type TelegramBotSettings,
} from "../services/telegram/settings";
import { asObject } from "../utils/request-input";

const MAX_ACCESS_DAYS = 3650;

type AuthEnv = {
  Variables: {
    user: SessionData;
  };
};

// Only administrators get here: the auth middleware keeps read-only users and API tokens out.
const telegramRouter = new Hono<AuthEnv>();

function describeSettings(): TelegramSettings {
  const settings = getTelegramBotSettings();
  return {
    enabled: settings.enabled,
    tokenStored: !!settings.botToken,
    botUsername: settings.username,
    botStatus: getMainBotStatus(),
    commandsEnabled: settings.commandsEnabled,
    upgradesEnabled: settings.upgradesEnabled,
    accessDays: settings.accessDays,
    ownBotChannels: listOwnBotChannels().map(({ id, name }) => ({ id, name })),
    connectionCount: listTelegramLinks().length,
  };
}

telegramRouter.get("/settings", (c) => c.json(describeSettings()));

// Fields that are left out stay as they are; an empty token removes the bot.
telegramRouter.put("/settings", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);

  const changes: Partial<TelegramBotSettings> = {};
  for (const key of ["enabled", "commandsEnabled", "upgradesEnabled"] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== "boolean") return c.json({ error: `${key} must be a boolean` }, 400);
    changes[key] = body[key];
  }
  if (body.accessDays !== undefined) {
    const days = body.accessDays;
    if (days !== null && !(typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= MAX_ACCESS_DAYS)) {
      return c.json({ error: `accessDays must be null or a number from 1 to ${MAX_ACCESS_DAYS}` }, 400);
    }
    changes.accessDays = days as number | null;
  }

  if (body.botToken !== undefined) {
    if (typeof body.botToken !== "string") return c.json({ error: "botToken must be a string" }, 400);
    const botToken = body.botToken.trim();
    if (!botToken) {
      Object.assign(changes, { botToken: null, username: null });
    } else if (!TELEGRAM_BOT_TOKEN_PATTERN.test(botToken)) {
      return c.json({ error: "The bot token format is invalid" }, 400);
    } else {
      try {
        Object.assign(changes, { botToken, username: await fetchBotUsername(botToken, { whileOff: true }) });
      } catch (error) {
        return isInvalidTokenError(error)
          ? c.json({ error: "Telegram rejected this token. Copy it again from @BotFather." }, 400)
          : c.json({ error: "Telegram could not be reached to check the token. Nothing was saved." }, 502);
      }
    }
  }

  const before = getTelegramBotSettings();
  const tokenChanged = changes.botToken !== undefined && changes.botToken !== before.botToken;
  // The first bot works right away. While channels have their own, they must stay off with it.
  if (changes.botToken && changes.enabled === undefined && !before.botToken && listOwnBotChannels().length === 0) {
    changes.enabled = true;
  }
  saveTelegramBotSettings(changes);
  if (changes.commandsEnabled === false) clearConnectCodes("account");
  if (tokenChanged) dropRedundantBotTokens();
  if (changes.enabled === false) {
    stopTurnedOff();
  } else if (tokenChanged) {
    resetForNewBot();
  } else {
    requestSync();
  }
  logger.info("Telegram settings changed", {
    actor: c.get("user").username,
    ...(tokenChanged ? { bot: changes.username ?? "removed" } : {}),
    enabled: changes.enabled,
    commandsEnabled: changes.commandsEnabled,
    upgradesEnabled: changes.upgradesEnabled,
    accessDays: changes.accessDays === null ? "unlimited" : changes.accessDays,
  });
  return c.json(describeSettings());
});

// Finds out the ID of a chat for a notification channel: whoever opens the link and presses
// Start is shown in the form, which stores the chat when the notification is saved.
telegramRouter.post("/chats/connect", async (c) => {
  try {
    return c.json(await startConnect("chat", c.get("user").userId));
  } catch (error) {
    if (error instanceof TelegramBotError) return c.json({ error: error.message }, 409);
    throw error;
  }
});

telegramRouter.get("/chats/connect/:id", (c) => {
  const entry = getConnectCode("chat", c.get("user").userId, c.req.param("id"));
  const state: TelegramConnectState = !entry
    ? { status: "expired" }
    : entry.account
      ? { status: "found", account: entry.account }
      : { status: "waiting", botStatus: getMainBotStatus() };
  return c.json(state);
});

telegramRouter.delete("/chats/connect/:id", (c) => {
  const entry = getConnectCode("chat", c.get("user").userId, c.req.param("id"));
  if (entry) deleteConnectCode(entry.id);
  return c.json({ status: "ok" });
});

export default telegramRouter;
