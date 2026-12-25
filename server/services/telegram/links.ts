import { and, asc, eq } from "drizzle-orm";
import { getDb } from "../../db";
import { telegramLinks, users } from "../../db/schema";
import { normalizeLinkedSsoRole, normalizeUserRole, type SessionData } from "../../auth/session";
import type { UserRole } from "../../auth/oidc";
import {
  parseApiTokenPermissions,
  type ApiTokenPermission,
} from "../../../shared/api-token-permissions";
import type { TelegramAccount, TelegramLinkSummary } from "../../../shared/telegram";
import { areCommandsAvailable, getTelegramBotSettings, nowSql, type TelegramBotSettings } from "./settings";

const DAY_MS = 24 * 60 * 60_000;

export type TelegramLinkRow = typeof telegramLinks.$inferSelect;
export type LinkRoleSource = "local" | "oidc";

export interface TelegramAccess {
  linkId: number;
  telegramUserId: string;
  userId: number;
  username: string;
  role: UserRole;
  /** What the connection may do now, besides reading. */
  permissions: ApiTokenPermission[];
  /** The systems it is limited to; null for all. */
  systemIds: number[] | null;
  /** Which run of the bot it belongs to; see `endTelegramAccess`. */
  run: number;
}

let currentRun = 0;

/** Ends all access in use: after a restore, the same IDs can stand for something else. */
export function endTelegramAccess(): void {
  currentRun += 1;
}

export function getTelegramRun(): number {
  return currentRun;
}

export type TelegramAccessProblem = "commands-off" | "not-connected" | "account-unavailable" | "paused";

export type TelegramAccessResult =
  | { ok: true; access: TelegramAccess }
  | { ok: false; problem: TelegramAccessProblem };

/** The systems a stored list limits to. A damaged list allows none instead of all. */
export function parseSystemScope(stored: string | null): number[] | null {
  if (stored === null) return null;
  try {
    const parsed: unknown = JSON.parse(stored);
    if (parsed === null) return null;
    if (Array.isArray(parsed)) return parsed.filter((id): id is number => Number.isInteger(id) && id > 0);
  } catch {
    // Handled below.
  }
  return [];
}

function pausesAt(link: Pick<TelegramLinkRow, "lastActiveAt">, settings: TelegramBotSettings): Date | null {
  if (settings.accessDays === null) return null;
  const lastActive = Date.parse(`${link.lastActiveAt.replace(" ", "T")}Z`);
  // An unreadable date must not keep a connection open for good.
  return new Date((Number.isFinite(lastActive) ? lastActive : 0) + settings.accessDays * DAY_MS);
}

/** What a Telegram account may do right now. Read on every use, so every change applies at once. */
export function resolveTelegramAccess(telegramUserId: string): TelegramAccessResult {
  const settings = getTelegramBotSettings();
  // Without the bot from Settings, bots that channels still have take no commands either.
  if (!areCommandsAvailable(settings)) return { ok: false, problem: "commands-off" };

  const row = getDb()
    .select({
      link: telegramLinks,
      username: users.username,
      role: users.role,
      oidcRole: users.oidcRole,
      oidcLinkedAt: users.oidcLinkedAt,
      disabled: users.disabled,
    })
    .from(telegramLinks)
    .innerJoin(users, eq(telegramLinks.userId, users.id))
    .where(eq(telegramLinks.telegramUserId, telegramUserId))
    .get();
  if (!row) return { ok: false, problem: "not-connected" };
  if (row.disabled === 1) return { ok: false, problem: "account-unavailable" };
  const pause = pausesAt(row.link, settings);
  if (pause && pause.getTime() <= Date.now()) return { ok: false, problem: "paused" };

  const role = row.link.roleSource === "oidc" && row.oidcLinkedAt
    ? normalizeLinkedSsoRole(row.oidcRole)
    : normalizeUserRole(row.role);
  // A connection never grants more than its user's role allows.
  const permissions = role === "read-only"
    ? []
    : parseApiTokenPermissions(row.link.permissions).filter(
      (permission) =>
        permission === "updates:check" || (permission === "updates:apply" && settings.upgradesEnabled),
    );
  return {
    ok: true,
    access: {
      linkId: row.link.id,
      telegramUserId,
      userId: row.link.userId,
      username: row.username,
      role,
      permissions,
      systemIds: parseSystemScope(row.link.systemIds),
      run: currentRun,
    },
  };
}

export function listTelegramLinks(userId?: number): TelegramLinkRow[] {
  return getDb()
    .select()
    .from(telegramLinks)
    .where(userId === undefined ? undefined : eq(telegramLinks.userId, userId))
    .orderBy(asc(telegramLinks.id))
    .all();
}

/** The role source of what this sign-in creates, as for API tokens. */
export function sessionRoleSource(session: SessionData): LinkRoleSource {
  return session.linkedSso ? "oidc" : "local";
}

export function summarizeTelegramLink(row: TelegramLinkRow, session: SessionData): TelegramLinkSummary {
  const pause = pausesAt(row, getTelegramBotSettings());
  return {
    id: row.id,
    account: { id: row.telegramUserId, name: row.name || row.telegramUserId, username: row.username },
    linkedAt: row.linkedAt,
    allowUpgrades: parseApiTokenPermissions(row.permissions).includes("updates:apply"),
    systemIds: parseSystemScope(row.systemIds),
    pausesAt: pause?.toISOString() ?? null,
    paused: !!pause && pause.getTime() <= Date.now(),
    migrated: row.migrated === 1,
    // The connection may have more rights than this sign-in, which must not extend them.
    editable: row.roleSource === sessionRoleSource(session) || (!session.linkedSso && session.role === "admin"),
  };
}

/**
 * Connects a Telegram account to a user. New connections can look and check, but not
 * install updates until their user allows it. Connecting an account again keeps the systems
 * it is limited to. Returns null when another user has the account.
 */
export function saveTelegramLink(
  userId: number,
  account: TelegramAccount,
  roleSource: LinkRoleSource,
): TelegramLinkRow | null {
  return getDb().transaction((tx) => {
    const existing = tx
      .select()
      .from(telegramLinks)
      .where(eq(telegramLinks.telegramUserId, account.id))
      .get();
    if (existing && existing.userId !== userId) return null;
    const now = nowSql();
    const values = {
      userId,
      telegramUserId: account.id,
      name: account.name,
      username: account.username,
      roleSource,
      permissions: JSON.stringify(["updates:check"]),
      systemIds: existing?.systemIds ?? null,
      migrated: 0,
      linkedAt: now,
      lastActiveAt: now,
    };
    return existing
      ? tx.update(telegramLinks).set(values).where(eq(telegramLinks.id, existing.id)).returning().get()
      : tx.insert(telegramLinks).values(values).returning().get();
  });
}

export function getUserTelegramLink(userId: number, linkId: number): TelegramLinkRow | undefined {
  return getDb()
    .select()
    .from(telegramLinks)
    .where(and(eq(telegramLinks.id, linkId), eq(telegramLinks.userId, userId)))
    .get();
}

export function updateTelegramLink(
  linkId: number,
  changes: { allowUpgrades?: boolean; systemIds?: number[] | null },
): void {
  getDb()
    .update(telegramLinks)
    .set({
      ...(changes.allowUpgrades !== undefined
        ? {
          permissions: JSON.stringify(
            changes.allowUpgrades ? ["updates:check", "updates:apply"] : ["updates:check"],
          ),
        }
        : {}),
      ...(changes.systemIds !== undefined
        ? { systemIds: changes.systemIds === null ? null : JSON.stringify(changes.systemIds) }
        : {}),
      // The user has looked at it.
      migrated: 0,
    })
    .where(eq(telegramLinks.id, linkId))
    .run();
}

export function deleteTelegramLink(linkId: number): void {
  getDb().delete(telegramLinks).where(eq(telegramLinks.id, linkId)).run();
}
