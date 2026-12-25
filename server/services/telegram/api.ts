import { getTelegramBotSettings, TELEGRAM_TURNED_OFF_MESSAGE } from "./settings";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RATE_LIMIT_WAIT_MS = 30_000;

export interface TelegramUser {
  id?: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
  last_name?: string;
  language_code?: string;
}

export interface TelegramChat {
  id?: number | string;
  type?: string;
}

export interface TelegramMessage {
  message_id?: number;
  /** Unix time in seconds. */
  date?: number;
  text?: string;
  chat?: TelegramChat;
  from?: TelegramUser;
}

export interface TelegramCallbackQuery {
  id?: string;
  data?: string;
  from?: TelegramUser;
  message?: TelegramMessage;
}

export interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

interface TelegramApiBody<T = unknown> {
  ok?: boolean;
  result?: T;
  description?: string;
  parameters?: { retry_after?: number };
}

/** A call Telegram refused, or one that got no answer (status 0). Never contains the bot token. */
export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = "TelegramApiError";
  }
}

let clockOffsetMs = 0;

/** Telegram's clock, from its last answer: message ages must not depend on this server's clock. */
export function telegramNow(): number {
  return Date.now() + clockOffsetMs;
}

export function resetTelegramClock(): void {
  clockOffsetMs = 0;
}

/** Calls Telegram, unless it is turned off; `whileOff` is for checking a token before it is saved. */
export async function callTelegram<T = unknown>(
  botToken: string,
  method: string,
  params: Record<string, unknown> | FormData = {},
  { timeoutMs = REQUEST_TIMEOUT_MS, signal, whileOff = false }: {
    timeoutMs?: number;
    signal?: AbortSignal;
    whileOff?: boolean;
  } = {},
): Promise<T> {
  // Checked for every call, because what is going on may have started before it was turned off.
  if (!whileOff && !getTelegramBotSettings().enabled) throw new TelegramApiError(TELEGRAM_TURNED_OFF_MESSAGE, 0);
  const redact = (value: string) => value.replaceAll(botToken, "[token]");
  const timeout = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      ...(params instanceof FormData
        ? { body: params }
        : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      // Following a redirect would hand the token to another address.
      redirect: "error",
    });
  } catch (error) {
    const reason = timeout.aborted
      ? "no answer in time"
      : redact(error instanceof Error ? error.message : String(error));
    throw new TelegramApiError(`Telegram ${method} failed: ${reason}`, 0);
  }

  const serverTime = Date.parse(res.headers.get("date") ?? "");
  if (Number.isFinite(serverTime)) clockOffsetMs = serverTime - Date.now();

  const body = await res.json().catch(() => null) as TelegramApiBody<T> | null;
  if (res.ok && body?.ok) return body.result as T;
  const retryAfter = Number(body?.parameters?.retry_after);
  throw new TelegramApiError(
    redact(body?.description || `Telegram ${method} failed (${res.status})`),
    // An answer that is not Telegram's, for example from a proxy, is no answer.
    res.ok ? 0 : res.status,
    retryAfter > 0 ? retryAfter * 1000 : 0,
  );
}

/** Repeats a call once when Telegram asks to slow down for a moment. */
export async function callTelegramPatiently<T = unknown>(
  botToken: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  try {
    return await callTelegram<T>(botToken, method, params);
  } catch (error) {
    if (
      !(error instanceof TelegramApiError) ||
      error.status !== 429 ||
      error.retryAfterMs === 0 ||
      error.retryAfterMs > MAX_RATE_LIMIT_WAIT_MS
    ) {
      throw error;
    }
    const waitMs = error.retryAfterMs;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return callTelegram<T>(botToken, method, params);
  }
}

/** Telegram answers 401 for revoked or unknown tokens and 404 for malformed ones. */
export function isInvalidTokenError(error: unknown): boolean {
  return error instanceof TelegramApiError && (error.status === 401 || error.status === 404);
}

export async function fetchBotUsername(botToken: string, options: { whileOff?: boolean } = {}): Promise<string> {
  const me = await callTelegram<{ username?: string }>(botToken, "getMe", {}, options);
  if (!me?.username) throw new TelegramApiError("Telegram did not return the name of the bot", 0);
  return me.username;
}

export function telegramDisplayName(user: TelegramUser): string {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return (fullName || (user.username ? `@${user.username}` : "") || String(user.id ?? "")).slice(0, 128);
}
