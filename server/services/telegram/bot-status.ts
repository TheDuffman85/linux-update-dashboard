import type { TelegramBotStatus } from "../../../shared/telegram";

export type LiveBotStatus = Exclude<TelegramBotStatus, "not-configured" | "disabled">;

// Bot token -> what Telegram last answered. In memory only: it is checked again on start.
const statuses = new Map<string, LiveBotStatus>();

export function getTelegramBotStatus(botToken: string): LiveBotStatus | undefined {
  return statuses.get(botToken);
}

export function setTelegramBotStatus(botToken: string, status: LiveBotStatus): void {
  statuses.set(botToken, status);
}

/** Forgets every bot whose token is not in `botTokens`. */
export function retainTelegramBotStatuses(botTokens: ReadonlySet<string>): void {
  for (const botToken of statuses.keys()) {
    if (!botTokens.has(botToken)) statuses.delete(botToken);
  }
}
