import { createMiddleware } from "hono/factory";
import { eq, count } from "drizzle-orm";
import { getSession, refreshSessionIfNeeded, type SessionData } from "../auth/session";
import { validateToken } from "../auth/api-token";
import { getTokenCredentialReadDenial, getTokenWriteDenial, isCredentialRead } from "../auth/api-token-access";
import type { ApiTokenPermission } from "../../shared/api-token-permissions";
import { getTelegramRequestAccess } from "../services/telegram/gateway";
import { SESSION_ROLE_HEADER } from "../../shared/session-role";
import { refreshSessionSockets } from "../services/session-sockets";
import { getDb } from "../db";
import { users } from "../db/schema";
import { isLoopbackRequest, getClientIp } from "../request-security";
import { APP_LOGO_DARK_PATH, APP_LOGO_PATH } from "../services/branding-service";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Management areas closed to API tokens and read-only users. Read-only users
// may still read general settings because the UI needs them (language, time format).
export const MANAGEMENT_PREFIXES = [
  "/api/auth", "/api/settings", "/api/tokens",
  "/api/passkeys", "/api/notifications", "/api/schedules",
  "/api/scripts", "/api/custom-links", "/api/credentials", "/api/users", "/api/account",
  "/api/telegram", "/api/mqtt",
];

// Areas where every signed-in user manages their own account.
const ACCOUNT_PREFIXES = ["/api/passkeys", "/api/account"];

function matchesPrefix(path: string, prefixes: string[]): boolean {
  return prefixes.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

function isSettingsRead(path: string, method: string): boolean {
  return SAFE_METHODS.has(method) && (path === "/api/settings" || path === "/api/settings/");
}

function isReadOnlyAllowedPath(path: string, method: string): boolean {
  if (matchesPrefix(path, ACCOUNT_PREFIXES)) return true;
  if (!SAFE_METHODS.has(method)) return false;
  if (isSettingsRead(path, method)) return true;
  return !matchesPrefix(path, MANAGEMENT_PREFIXES);
}

// Rate-limit failed bearer token attempts: max 20 failures per IP per minute
const BEARER_FAIL_WINDOW_MS = 60_000;
const BEARER_FAIL_MAX = 20;
const bearerFailures = new Map<string, number[]>();

setInterval(() => {
  const now = Date.now();
  for (const [ip, timestamps] of bearerFailures) {
    const valid = timestamps.filter((t) => now - t < BEARER_FAIL_WINDOW_MS);
    if (valid.length === 0) bearerFailures.delete(ip);
    else bearerFailures.set(ip, valid);
  }
}, 120_000);

type AuthEnv = {
  Variables: {
    user: SessionData;
    apiToken: boolean;
    apiTokenId: number;
    apiTokenPermissions: ApiTokenPermission[];
  };
};

/** Why a request with an API token's limits may not go through, or null when it may. */
function getTokenDenial(
  method: string,
  path: string,
  permissions: readonly ApiTokenPermission[],
): string | null {
  // Block management endpoints — tokens are for data API only
  if (isCredentialRead(method, path)) return getTokenCredentialReadDenial(permissions);
  if (MANAGEMENT_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return "API tokens cannot access management endpoints";
  }
  return SAFE_METHODS.has(method) ? null : getTokenWriteDenial(method, path, permissions);
}

async function hasUsers(): Promise<boolean> {
  const db = getDb();
  const result = db.select({ count: count() }).from(users).get();
  return (result?.count ?? 0) > 0;
}

export const authMiddleware = createMiddleware<AuthEnv>(async (c, next) => {
  const path = c.req.path;
  const isWebSocketUpgrade = c.req.header("upgrade")?.toLowerCase() === "websocket";

  // Allow health check without auth when called from localhost (Docker HEALTHCHECK)
  if (path === "/api/health") {
    if (isLoopbackRequest(c)) {
      return next();
    }
  }

  // The Telegram bot's own requests, which only this process can make, act for the
  // connected user with the limits of an API token.
  const telegram = getTelegramRequestAccess(c.env);
  if (telegram) {
    const denial = getTokenDenial(c.req.method, path, telegram.permissions);
    if (denial) return c.json({ error: denial }, 403);
    c.set("user", { userId: telegram.userId, username: telegram.username, role: telegram.role });
    c.set("apiToken", true);
    c.set("apiTokenPermissions", telegram.permissions);
    return next();
  }

  // Allow auth routes and static files without auth
  if (
    path.startsWith("/api/auth") ||
    ((path === "/api/settings/public" || path === APP_LOGO_PATH || path === APP_LOGO_DARK_PATH) &&
      c.req.method === "GET") ||
    path.startsWith("/assets") ||
    path === "/favicon.ico"
  ) {
    return next();
  }

  // Check if setup is needed
  const usersExist = await hasUsers();

  // For API routes, return JSON errors
  if (path.startsWith("/api/")) {
    if (!usersExist) {
      return c.json({ error: "Setup required", setupRequired: true }, 401);
    }

    // --- Bearer token auth (for external API consumers) ---
    const authHeader = c.req.header("authorization");
    if (authHeader?.startsWith("Bearer ")) {
      // Rate-limit failed attempts per IP
      const ip = getClientIp(c) || "unknown";
      const now = Date.now();
      const failures = (bearerFailures.get(ip) || []).filter(
        (t) => now - t < BEARER_FAIL_WINDOW_MS
      );
      if (failures.length >= BEARER_FAIL_MAX) {
        return c.json({ error: "Too many failed attempts" }, 429);
      }

      const token = authHeader.slice(7);
      const tokenData = await validateToken(token);
      if (!tokenData) {
        failures.push(now);
        bearerFailures.set(ip, failures);
        return c.json({ error: "Invalid or expired API token" }, 401);
      }

      const denial = getTokenDenial(c.req.method, path, tokenData.permissions);
      if (denial) return c.json({ error: denial }, 403);

      c.set("user", {
        userId: tokenData.userId,
        username: tokenData.username,
        role: tokenData.role,
      });
      c.set("apiToken", true);
      c.set("apiTokenId", tokenData.id);
      c.set("apiTokenPermissions", tokenData.permissions);
      return next();
    }

    // --- Cookie/session auth (browser UI) ---
    const session = await getSession(c);
    if (!session) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    // Set before any denial below, so a demoted client learns its role from the 403 too.
    if (!isWebSocketUpgrade) c.header(SESSION_ROLE_HEADER, session.role);

    // Until the user replaces a password an administrator chose, only the settings
    // the UI needs for its language and time format stay readable.
    if (session.passwordChangeRequired && !isSettingsRead(path, c.req.method)) {
      return c.json(
        { error: "Change your password to continue", code: "PASSWORD_CHANGE_REQUIRED" },
        403,
      );
    }

    if (
      session.role === "read-only" &&
      !isReadOnlyAllowedPath(path, c.req.method)
    ) {
      return c.json({ error: "Read-only access", code: "READ_ONLY" }, 403);
    }

    c.set("user", session);

    // Avoid mutating cookies during WebSocket upgrade handshakes.
    if (!isWebSocketUpgrade) {
      // Rolling session: refresh token if it's past the halfway point
      const refreshedToken = await refreshSessionIfNeeded(c);
      if (refreshedToken) refreshSessionSockets(refreshedToken);
    }

    return next();
  }

  // For non-API routes (SPA), always serve the index.html
  // The SPA client handles auth state and redirects
  return next();
});
