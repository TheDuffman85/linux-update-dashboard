export type TelegramBotStatus = "ok" | "invalid-token" | "conflict" | "unreachable";

export const TELEGRAM_INVALID_TOKEN_MESSAGE =
  "Telegram rejected the bot token. Copy the current token from @BotFather and save it in this notification.";
export const TELEGRAM_NOT_LINKED_MESSAGE =
  "No Telegram chat is linked yet. Edit this notification, click \"Create Link\", and open the link in Telegram.";

// Bot token -> what Telegram last answered. In memory only: it is checked again on start.
const statuses = new Map<string, TelegramBotStatus>();

export function getTelegramBotStatus(botToken: string): TelegramBotStatus | undefined {
  return statuses.get(botToken);
}

export function setTelegramBotStatus(botToken: string, status: TelegramBotStatus): void {
  statuses.set(botToken, status);
}

/** Forgets every bot whose token is not in `botTokens`. */
export function retainTelegramBotStatuses(botTokens: ReadonlySet<string>): void {
  for (const botToken of statuses.keys()) {
    if (!botTokens.has(botToken)) statuses.delete(botToken);
  }
}

/** Telegram answers 401 for revoked or unknown tokens and 404 for malformed ones. */
export function isInvalidTelegramTokenStatus(httpStatus: number): boolean {
  return httpStatus === 401 || httpStatus === 404;
}
