import { SESSION_ROLE_HEADER } from "../../shared/session-role";

const BASE_URL = "/api";
const CSRF_COOKIE = "ludash_csrf";
const CSRF_HEADER = "X-CSRF-Token";
export const AUTH_STATUS_PATH = "/auth/status";

function getCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const entries = document.cookie ? document.cookie.split(";") : [];
  for (const entry of entries) {
    const [rawKey, ...rest] = entry.split("=");
    if (rawKey.trim() !== name) continue;
    return decodeURIComponent(rest.join("="));
  }
  return null;
}

function methodIsUnsafe(method?: string): boolean {
  const normalized = (method || "GET").toUpperCase();
  return normalized !== "GET" && normalized !== "HEAD" && normalized !== "OPTIONS";
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** What an API response reveals about the session it was sent with. */
export interface SessionHint {
  /** Answered with 401: the session may have ended, but a wrong password does this too. */
  unauthorized: boolean;
  /** The session's current role, or null when the response does not state it. */
  role: string | null;
}

type SessionHintListener = (hint: SessionHint) => void;
const sessionHintListeners = new Set<SessionHintListener>();

/**
 * Calls `listener` for every API response, so a session that ended or changed its role
 * elsewhere is noticed. The sign-in status check itself is not reported, so reacting
 * with that check cannot repeat itself.
 */
export function onSessionHint(listener: SessionHintListener): () => void {
  sessionHintListeners.add(listener);
  return () => {
    sessionHintListeners.delete(listener);
  };
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const res = await apiRequest(path, options);
  return res.json();
}

/**
 * Sends an API request with the session cookie and CSRF token and returns the raw
 * response, for bodies that are not JSON such as file downloads and uploads.
 * Throws an `ApiError` when the response is not OK.
 */
export async function apiRequest(
  path: string,
  options: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(options.headers || {});
  // A form sets its own multipart type, with the boundary.
  if (!headers.has("Content-Type") && !(options.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }
  if (methodIsUnsafe(options.method)) {
    const csrf = getCookie(CSRF_COOKIE);
    if (csrf && !headers.has(CSRF_HEADER)) {
      headers.set(CSRF_HEADER, csrf);
    }
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    credentials: "include",
    headers,
  });

  if (path !== AUTH_STATUS_PATH && sessionHintListeners.size > 0) {
    const hint = {
      unauthorized: res.status === 401,
      role: res.headers.get(SESSION_ROLE_HEADER),
    };
    for (const listener of [...sessionHintListeners]) listener(hint);
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(
      res.status,
      body.error || body.message || `Request failed: ${res.status}`,
      body && typeof body === "object" && !Array.isArray(body)
        ? body as Record<string, unknown>
        : {},
    );
  }

  return res;
}

// Poll a background job until it completes
export async function pollJob<T>(
  jobId: string,
  intervalMs = 2000,
  maxAttempts = 300, // 10 minutes at 2s interval
  options?: {
    recoverMissingJob?: () => Promise<T> | T;
  }
): Promise<T> {
  for (let i = 0; i < maxAttempts; i++) {
    let job: { status: string; result?: T };
    try {
      job = await apiFetch<{ status: string; result?: T }>(`/jobs/${jobId}`);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401 || error.status === 403) throw error;
        if (error.status === 404 && error.message === "Job not found" && options?.recoverMissingJob) {
          return options.recoverMissingJob();
        }
        if (error.status < 500) throw error;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
      continue;
    }

    if (job.status === "done") return job.result as T;
    if (job.status === "failed") {
      const err = (job.result as { error?: string })?.error ?? "Job failed";
      throw new ApiError(500, err);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new ApiError(504, "Operation timed out");
}
