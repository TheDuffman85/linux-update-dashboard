import type { WSContext } from "hono/ws";
import { getSessionKey, verifySessionToken } from "../auth/session";
import { logger } from "../logger";

/** Close code the client treats as an auth failure and does not reconnect after. */
export const SESSION_ENDED_CLOSE_CODE = 4001;

interface SocketSession {
  /** Stable across rolling refreshes, so logout matches sockets of older tokens. */
  key: string;
  /** Latest known token of the session, used to check it is still valid. */
  token: string;
}

// Open WebSockets authorized by a browser session. Auth is only checked on the
// upgrade request, so sockets must be closed explicitly when their session ends.
const sockets = new Map<WSContext, SocketSession>();

export function trackSessionSocket(ws: WSContext, sessionToken: string): void {
  sockets.set(ws, { key: getSessionKey(sessionToken), token: sessionToken });
}

export function untrackSessionSocket(ws: WSContext): void {
  sockets.delete(ws);
}

function closeSocket(ws: WSContext): void {
  sockets.delete(ws);
  try {
    ws.close(SESSION_ENDED_CLOSE_CODE, "Session ended");
  } catch {
    // Already closing; onClose cleans up the stream subscription.
  }
}

/** Closes the sockets of this token's session, including ones opened before a refresh. */
export function closeSessionSockets(sessionToken: string): number {
  const key = getSessionKey(sessionToken);
  let closed = 0;
  for (const [ws, session] of [...sockets]) {
    if (session.key !== key) continue;
    closeSocket(ws);
    closed += 1;
  }
  return closed;
}

/** Records the token a rolling refresh issued for the sockets' session. */
export function refreshSessionSockets(sessionToken: string): void {
  const key = getSessionKey(sessionToken);
  for (const session of sockets.values()) {
    if (session.key === key) session.token = sessionToken;
  }
}

/**
 * Moves sockets to a new session of the same browser, e.g. after a password
 * change, so ending the other sessions keeps them open.
 */
export function rebindSessionSockets(fromToken: string, toToken: string): void {
  const fromKey = getSessionKey(fromToken);
  const to = { key: getSessionKey(toToken), token: toToken };
  for (const [ws, session] of sockets) {
    if (session.key === fromKey) sockets.set(ws, { ...to });
  }
}

/**
 * Closes sockets whose session no longer verifies, e.g. after a back-channel
 * logout, a password change, or an SSO user losing access.
 */
export async function closeEndedSessionSockets(): Promise<number> {
  const verified = new Map<string, boolean>();
  let closed = 0;
  for (const [ws, { token }] of [...sockets]) {
    let valid = verified.get(token);
    if (valid === undefined) {
      valid = !!(await verifySessionToken(token));
      verified.set(token, valid);
    }
    if (valid) continue;

    closeSocket(ws);
    closed += 1;
  }
  return closed;
}

/** How often open sockets are rechecked when nothing in this process asked for it. */
export const SESSION_SOCKET_RECHECK_INTERVAL_MS = 15_000;

let recheckTimer: ReturnType<typeof setInterval> | null = null;
let recheckRunning = false;

/**
 * Rechecks the sessions of open sockets on a timer. Routes close sockets right
 * after ending sessions, but changes made outside the server process, such as a
 * password reset from the command line, only show up in the database.
 */
export function startSessionSocketRecheck(
  intervalMs = SESSION_SOCKET_RECHECK_INTERVAL_MS,
): void {
  if (recheckTimer) return;
  recheckTimer = setInterval(() => {
    if (recheckRunning || sockets.size === 0) return;
    recheckRunning = true;
    closeEndedSessionSockets()
      .catch((error: unknown) => {
        logger.warn("Could not recheck the sessions of open output streams", {
          error: String(error),
        });
      })
      .finally(() => {
        recheckRunning = false;
      });
  }, intervalMs);
  recheckTimer.unref();
}

export function stopSessionSocketRecheck(): void {
  if (recheckTimer) clearInterval(recheckTimer);
  recheckTimer = null;
}
