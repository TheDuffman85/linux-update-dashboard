import { Hono, type Context } from "hono";
import type { SessionData } from "../auth/session";
import { isSessionVersionCurrent } from "../auth/session";
import { logger } from "../logger";
import type { TelegramAccountState, TelegramConnectState } from "../../shared/telegram";
import {
  announceConnection,
  getMainBotStatus,
  requestSync,
  startConnect,
  TelegramBotError,
} from "../services/telegram/bot";
import { deleteConnectCode, getConnectCode } from "../services/telegram/connect";
import {
  deleteTelegramLink,
  getUserTelegramLink,
  listTelegramLinks,
  saveTelegramLink,
  sessionRoleSource,
  summarizeTelegramLink,
  updateTelegramLink,
} from "../services/telegram/links";
import { getTelegramBotSettings } from "../services/telegram/settings";
import { getUserById } from "../services/user-service";
import { asObject, parseId } from "../utils/request-input";
import { verifyAccountHolder } from "./auth";

/** SSO sign-ins cannot be confirmed with a password, so they have to be this recent instead. */
const RECENT_SSO_SIGN_IN_SECONDS = 15 * 60;

type AuthEnv = {
  Variables: {
    user: SessionData;
  };
};

// The signed-in user's own Telegram accounts; open to read-only users too.
const accountTelegramRouter = new Hono<AuthEnv>();

function describeState(session: SessionData): TelegramAccountState {
  const settings = getTelegramBotSettings();
  return {
    available: settings.commandsEnabled && !!settings.botToken,
    botUsername: settings.username,
    upgradesAvailable: settings.upgradesEnabled && session.role === "admin",
    links: listTelegramLinks(session.userId).map((link) => summarizeTelegramLink(link, session)),
  };
}

/** Asks for proof of who is at the browser before another device gets access. */
async function verifyConnect(c: Context<AuthEnv>): Promise<Response | null> {
  const session = c.get("user");
  if (session.authMethod === "oidc") {
    const age = Math.floor(Date.now() / 1000) - (session.issuedAt ?? 0);
    return age <= RECENT_SSO_SIGN_IN_SECONDS
      ? null
      : c.json(
        {
          error: "Sign out and sign in with SSO again, then connect Telegram within 15 minutes",
          code: "RECENT_SIGN_IN_REQUIRED",
        },
        403,
      );
  }
  const user = getUserById(session.userId);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  const refusal = await verifyAccountHolder(c, user);
  if (refusal) return refusal;
  // An administrator may have reset the credentials during verification.
  return isSessionVersionCurrent(user.id, session.sessionVersion ?? 0)
    ? null
    : c.json({ error: "Not authenticated" }, 401);
}

accountTelegramRouter.get("/", (c) => c.json(describeState(c.get("user"))));

accountTelegramRouter.post("/connect", async (c) => {
  const settings = getTelegramBotSettings();
  if (!settings.commandsEnabled || !settings.botToken) {
    return c.json({ error: "Telegram commands are turned off" }, 409);
  }
  const refusal = await verifyConnect(c);
  if (refusal) return refusal;
  const session = c.get("user");
  try {
    return c.json(await startConnect("account", session.userId, sessionRoleSource(session)));
  } catch (error) {
    if (error instanceof TelegramBotError) return c.json({ error: error.message }, 409);
    throw error;
  }
});

accountTelegramRouter.get("/connect/:id", (c) => {
  const entry = getConnectCode("account", c.get("user").userId, c.req.param("id"));
  const state: TelegramConnectState = !entry
    ? { status: "expired" }
    : entry.account
      ? { status: "found", account: entry.account }
      : { status: "waiting", botStatus: getMainBotStatus() };
  return c.json(state);
});

accountTelegramRouter.delete("/connect/:id", (c) => {
  const entry = getConnectCode("account", c.get("user").userId, c.req.param("id"));
  if (entry) deleteConnectCode(entry.id);
  return c.json({ status: "ok" });
});

// The link alone connects nothing: anyone it was forwarded to could have opened it. The user
// confirms the account the page shows, and only that one.
accountTelegramRouter.post("/connect/:id/confirm", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  const session = c.get("user");
  const settings = getTelegramBotSettings();
  if (!settings.commandsEnabled || !settings.botToken) {
    return c.json({ error: "Telegram commands are turned off" }, 409);
  }
  const entry = getConnectCode("account", session.userId, c.req.param("id"));
  // The connection gets the role of the sign-in that started it, so the same one has to finish it.
  if (!entry?.account || entry.roleSource !== sessionRoleSource(session)) {
    return c.json({ error: "The connect link has expired. Start again." }, 410);
  }
  if (body?.telegramUserId !== entry.account.id) {
    return c.json({ error: "This is not the Telegram account that used the link" }, 409);
  }
  deleteConnectCode(entry.id);
  const link = saveTelegramLink(session.userId, entry.account, entry.roleSource);
  if (!link) {
    return c.json(
      { error: "This Telegram account is connected to another user. It has to be disconnected there first." },
      409,
    );
  }
  logger.info("Telegram: account connected", {
    actor: session.username,
    telegramUserId: link.telegramUserId,
  });
  announceConnection(link.userId, link.telegramUserId);
  return c.json(describeState(session), 201);
});

accountTelegramRouter.patch("/:linkId", async (c) => {
  const session = c.get("user");
  const linkId = parseId(c.req.param("linkId"));
  const link = linkId ? getUserTelegramLink(session.userId, linkId) : undefined;
  if (!link) return c.json({ error: "Not found" }, 404);
  if (!summarizeTelegramLink(link, session).editable) {
    return c.json({ error: "Sign in the way this account was connected to change this connection" }, 403);
  }
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const { allowUpgrades, systemIds } = body;
  if (allowUpgrades !== undefined && typeof allowUpgrades !== "boolean") {
    return c.json({ error: "allowUpgrades must be a boolean" }, 400);
  }
  // Stored now, it would take effect without anybody noticing once the user becomes an administrator.
  if (allowUpgrades && session.role !== "admin") {
    return c.json({ error: "Only administrators can install updates" }, 403);
  }
  if (
    systemIds !== undefined && systemIds !== null &&
    !(Array.isArray(systemIds) && systemIds.every((id) => Number.isInteger(id) && id > 0))
  ) {
    return c.json({ error: "systemIds must be null or an array of positive integers" }, 400);
  }
  updateTelegramLink(link.id, { allowUpgrades, systemIds: systemIds as number[] | null | undefined });
  requestSync();
  return c.json(describeState(session));
});

accountTelegramRouter.delete("/:linkId", (c) => {
  const session = c.get("user");
  const linkId = parseId(c.req.param("linkId"));
  const link = linkId ? getUserTelegramLink(session.userId, linkId) : undefined;
  if (!link) return c.json({ error: "Not found" }, 404);
  deleteTelegramLink(link.id);
  logger.info("Telegram: account disconnected", {
    actor: session.username,
    telegramUserId: link.telegramUserId,
  });
  requestSync();
  return c.json(describeState(session));
});

export default accountTelegramRouter;
