import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { isSecureRequest } from "../request-security";
import { getTelegramRequestAccess } from "../services/telegram/gateway";

const CSRF_COOKIE = "ludash_csrf";
const CSRF_HEADER = "x-csrf-token";
const BACKCHANNEL_LOGOUT_PATH = "/api/auth/oidc/backchannel-logout";

function ensureToken(c: Context): string | null {
  return getCookie(c, CSRF_COOKIE) ?? null;
}

function setToken(c: Parameters<typeof setCookie>[0], token: string): void {
  setCookie(c, CSRF_COOKIE, token, {
    httpOnly: false,
    sameSite: "Lax",
    secure: isSecureRequest(c),
    maxAge: 86400 * 30,
    path: "/",
  });
}

function isUnsafeMethod(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

export const csrfMiddleware = createMiddleware(async (c, next) => {
  // WebSocket upgrade requests must pass through untouched.
  if (c.req.header("upgrade")?.toLowerCase() === "websocket") {
    return next();
  }

  // Bearer token requests are stateless — no CSRF risk. Auth routes still
  // use cookies for browser sessions, so do not let a bearer header bypass
  // CSRF there.
  if (
    !c.req.path.startsWith("/api/auth") &&
    c.req.header("authorization")?.startsWith("Bearer ")
  ) {
    return next();
  }

  // The identity provider posts back-channel logout tokens server-to-server;
  // the signed token, not a browser cookie, authenticates the request.
  if (c.req.path === BACKCHANNEL_LOGOUT_PATH && c.req.method === "POST") {
    return next();
  }

  // The Telegram bot's own requests come from inside this process, not from a browser.
  if (getTelegramRequestAccess(c.env)) return next();

  let token = ensureToken(c);
  if (!token) {
    token = crypto.randomUUID();
    setToken(c, token);
  }

  if (!isUnsafeMethod(c.req.method)) {
    return next();
  }

  const headerToken = c.req.header(CSRF_HEADER);
  if (!headerToken || headerToken !== token) {
    return c.json({ error: "CSRF token missing or invalid" }, 403);
  }

  return next();
});

export { CSRF_COOKIE, CSRF_HEADER };
