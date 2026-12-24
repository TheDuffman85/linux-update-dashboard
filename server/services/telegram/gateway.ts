import type { ApiTokenPermission } from "../../../shared/api-token-permissions";
import { getTelegramRun, resolveTelegramAccess, type TelegramAccess } from "./links";

type RequestHandler = (request: Request, env: object) => Response | Promise<Response>;

// The environment object of each request the bot makes. Only this module creates them, and
// nothing in a request can refer to one, so no request from outside can pass for the bot's.
const botRequests = new WeakMap<object, TelegramAccess>();
let handleRequest: RequestHandler | null = null;

/** Set by the app: answers the bot's requests with the same routes as the web UI's. */
export function setTelegramRequestHandler(handler: RequestHandler): void {
  handleRequest = handler;
}

/** Who a request of the bot acts for, or null for a request from anywhere else. */
export function getTelegramRequestAccess(env: unknown): TelegramAccess | null {
  return env && typeof env === "object" ? botRequests.get(env) ?? null : null;
}

/** The connection may no longer do what was asked, or no longer exists. */
export class TelegramAccessEndedError extends Error {
  constructor() {
    super("This Telegram connection has no access");
    this.name = "TelegramAccessEndedError";
  }
}

export class DashboardApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "DashboardApiError";
  }
}

/** The connection's access as it is now, if it is still the same connection. */
export function refreshAccess(access: TelegramAccess): TelegramAccess | null {
  if (access.run !== getTelegramRun()) return null;
  const current = resolveTelegramAccess(access.telegramUserId);
  return current.ok && current.access.linkId === access.linkId && current.access.userId === access.userId
    ? current.access
    : null;
}

/**
 * Calls the dashboard's own API as the connected user, inside this process. The access is
 * read again for each call, and the middleware applies the same rules as for an API token.
 */
export async function callDashboardApi<T>(
  access: TelegramAccess,
  method: "GET" | "POST",
  path: string,
): Promise<T> {
  const current = refreshAccess(access);
  if (!current) throw new TelegramAccessEndedError();
  if (!handleRequest) throw new Error("The dashboard is not ready yet");
  const env = {};
  botRequests.set(env, current);
  const res = await handleRequest(new Request(`http://localhost${path}`, { method }), env);
  const body = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (!res.ok) throw new DashboardApiError(res.status, body?.error || `Request failed: ${res.status}`);
  return body as T;
}

export function can(access: TelegramAccess, permission: ApiTokenPermission): boolean {
  return access.permissions.includes(permission);
}
