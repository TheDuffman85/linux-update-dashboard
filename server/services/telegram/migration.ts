import { createHash } from "crypto";
import { asc, eq } from "drizzle-orm";
import { getDb } from "../../db";
import { apiTokens, notifications, telegramLinks, users } from "../../db/schema";
import { normalizeLinkedSsoRole, normalizeUserRole } from "../../auth/session";
import { logger } from "../../logger";
import { getEncryptor } from "../../security";
import { parseApiTokenPermissions } from "../../../shared/api-token-permissions";
import { parseSystemScope } from "./links";
import { decryptStored, getTelegramBotSettings, hasTelegramBotRow, saveTelegramBotSettings } from "./settings";

type NotificationRow = typeof notifications.$inferSelect;

interface Channel {
  row: NotificationRow;
  config: Record<string, unknown>;
  botToken: string | null;
  chatId: string | null;
  commandToken: string | null;
}

interface CommandAccess {
  chatId: string;
  name: string | null;
  userId: number;
  roleSource: string;
  permissions: string[];
  systemIds: number[] | null;
  /** Whether its user can administer now, so that the commands worked in full. */
  activeAdmin: boolean;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A Telegram channel's config, or null when it is damaged or this instance's key does not open it. */
function readChannel(row: NotificationRow): Channel | null {
  let config: unknown;
  try {
    config = JSON.parse(row.config);
  } catch {
    return null;
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  const record = config as Record<string, unknown>;
  const storedToken = text(record.telegramBotToken);
  const botToken = storedToken ? decryptStored(storedToken) : null;
  // Left alone, because the token may open once the encryption key was migrated.
  if (storedToken && !botToken) return null;
  const storedCommandToken = text(record.commandApiTokenEncrypted);
  return {
    row,
    config: record,
    botToken,
    chatId: text(record.chatId),
    commandToken: storedCommandToken ? decryptStored(storedCommandToken) : null,
  };
}

/** The API token a channel ran its commands with. The hash decides, as it did for each request. */
function findCommandToken(channel: Channel) {
  if (!channel.commandToken) return undefined;
  return getDb()
    .select({ token: apiTokens, user: users })
    .from(apiTokens)
    .innerJoin(users, eq(apiTokens.userId, users.id))
    .where(eq(apiTokens.tokenHash, createHash("sha256").update(channel.commandToken).digest("hex")))
    .get();
}

/** What a channel let its chat do, or null when its commands were off or did not work. */
function readCommandAccess(channel: Channel): CommandAccess | null {
  const { row, config, chatId, botToken } = channel;
  if (row.enabled !== 1 || config.commandsEnabled !== true || !botToken) return null;
  // Commands only ever worked in private chats, whose ID is that of the Telegram account.
  if (!chatId || !/^\d{1,20}$/.test(chatId)) return null;
  const found = findCommandToken(channel);
  if (!found) return null;
  const { token, user } = found;
  if (token.expiresAt && !(Date.parse(`${token.expiresAt.replace(" ", "T")}Z`) > Date.now())) return null;
  const role = token.roleSource === "oidc" && user.oidcLinkedAt
    ? normalizeLinkedSsoRole(user.oidcRole)
    : normalizeUserRole(user.role);
  return {
    chatId,
    name: text(config.chatDisplayName),
    userId: user.id,
    roleSource: token.roleSource === "oidc" ? "oidc" : "local",
    permissions: parseApiTokenPermissions(token.permissions),
    systemIds: parseSystemScope(row.systemIds),
    activeAdmin: role === "admin" && user.disabled === 0,
  };
}

/** The systems of all entries together; null for all systems. */
function joinScopes(entries: CommandAccess[]): number[] | null {
  const scopes = entries.map((entry) => entry.systemIds);
  return scopes.includes(null) ? null : [...new Set(scopes.flatMap((scope) => scope ?? []))];
}

/**
 * One connection per chat, with the systems of all its owner's channels. A connection has
 * the same permissions for all its systems, so it only gets those that the channels gave
 * for every one of them.
 */
function mergeCommandAccess(entries: CommandAccess[]): CommandAccess[] {
  const byChat = new Map<string, CommandAccess[]>();
  // A chat can only belong to one user, preferably one whose commands work.
  for (const entry of [...entries].sort((a, b) => Number(b.activeAdmin) - Number(a.activeAdmin))) {
    const group = byChat.get(entry.chatId);
    if (!group) byChat.set(entry.chatId, [entry]);
    else if (group[0].userId === entry.userId && group[0].roleSource === entry.roleSource) group.push(entry);
  }
  return [...byChat.values()].map((group) => {
    const systemIds = joinScopes(group);
    const permissions = [...new Set(group.flatMap((entry) => entry.permissions))].filter((permission) => {
      const allowed = joinScopes(group.filter((entry) => entry.permissions.includes(permission)));
      return allowed === null || (systemIds !== null && systemIds.every((id) => allowed.includes(id)));
    });
    return { ...group[0], name: group.find((entry) => entry.name)?.name ?? null, permissions, systemIds };
  });
}

/** Channels need no token of their own when it is that of the bot in Settings. */
export function dropRedundantBotTokens(): void {
  const mainToken = getTelegramBotSettings().botToken;
  if (!mainToken) return;
  for (const channel of readChannels()) {
    if (channel.botToken !== mainToken) continue;
    const { telegramBotToken: _token, ...config } = channel.config;
    writeConfig(channel.row, config);
  }
}

function readChannels(): Channel[] {
  return getDb()
    .select()
    .from(notifications)
    .where(eq(notifications.type, "telegram"))
    .orderBy(asc(notifications.sortOrder), asc(notifications.id))
    .all()
    .map(readChannel)
    .filter((channel): channel is Channel => !!channel);
}

function writeConfig(row: NotificationRow, config: Record<string, unknown>): void {
  const next = JSON.stringify(config);
  if (next === row.config) return;
  getDb().update(notifications).set({ config: next }).where(eq(notifications.id, row.id)).run();
}

/**
 * Moves Telegram setups from before the bot was set up in Settings. Each notification
 * channel had its own bot token, and could give its chat commands through an API token
 * of the administrator who linked it. Now one bot serves the instance, and connections
 * let chats send commands, so everything that worked keeps working:
 *
 * - one of the tokens becomes the bot in Settings; channels with another one keep it;
 * - every chat whose commands worked becomes a connection of the token's owner, with
 *   the same systems and permissions, and the API token is deleted.
 *
 * It looks at the data instead of a flag, because restoring a backup can bring old
 * channels back, and does nothing when there are none.
 */
export function migrateTelegramSetups(): void {
  try {
    moveTelegramSetups();
  } catch (error) {
    // Channels keep sending with their own bot, so this must not stop the dashboard.
    logger.error("Could not move the Telegram bot to Settings", { error: String(error) });
  }
}

function moveTelegramSetups(): void {
  let connections = 0;
  let promoted: string | null = null;

  getDb().transaction((tx) => {
    const channels = readChannels();
    if (channels.length === 0) return;

    const access = new Map<Channel, CommandAccess>();
    for (const channel of channels) {
      const entry = readCommandAccess(channel);
      if (entry) access.set(channel, entry);
    }

    if (!hasTelegramBotRow()) {
      const withToken = channels.filter((channel) => channel.botToken);
      const main =
        withToken.find((channel) => access.has(channel)) ??
        withToken.find((channel) => channel.row.enabled === 1 && channel.chatId) ??
        withToken.find((channel) => channel.row.enabled === 1) ??
        withToken[0];
      if (main) {
        const working = [...access.values()];
        saveTelegramBotSettings({
          botToken: main.botToken,
          username: text(main.config.botUsername),
          commandsEnabled: working.length > 0,
          upgradesEnabled: working.some((entry) => entry.permissions.includes("updates:apply")),
          // The API tokens had no time limit. Setups without commands start with the default one.
          ...(working.length > 0 ? { accessDays: null } : {}),
        });
        promoted = main.row.name;
      }
    }

    for (const entry of mergeCommandAccess([...access.values()])) {
      connections += tx
        .insert(telegramLinks)
        .values({
          userId: entry.userId,
          telegramUserId: entry.chatId,
          name: entry.name,
          roleSource: entry.roleSource,
          permissions: JSON.stringify(entry.permissions),
          systemIds: entry.systemIds === null ? null : JSON.stringify(entry.systemIds),
          migrated: 1,
        })
        .onConflictDoNothing()
        .run().changes;
    }

    const mainToken = getTelegramBotSettings().botToken;
    for (const channel of channels) {
      const commandToken = findCommandToken(channel);
      if (commandToken) tx.delete(apiTokens).where(eq(apiTokens.id, commandToken.token.id)).run();

      const chatDisplayName = text(channel.config.chatDisplayName);
      const stored = text(channel.config.telegramBotToken);
      const ownToken = channel.botToken && channel.botToken !== mainToken
        // Tokens from before secrets were encrypted are encrypted now.
        ? (stored === channel.botToken ? getEncryptor().encrypt(channel.botToken) : stored)
        : null;
      writeConfig(channel.row, {
        ...(ownToken ? { telegramBotToken: ownToken } : {}),
        ...(channel.chatId ? { chatId: channel.chatId } : {}),
        ...(channel.chatId && chatDisplayName ? { chatDisplayName } : {}),
      });
    }
  });

  if (promoted !== null || connections > 0) {
    logger.info("Moved the Telegram bot to Settings", { fromChannel: promoted ?? undefined, connections });
  }
}
