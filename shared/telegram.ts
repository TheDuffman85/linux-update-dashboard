/** Telegram bot types shared by the server and the client. */

export const TELEGRAM_BOT_TOKEN_PATTERN = /^\d{6,}:[A-Za-z0-9_-]{20,}$/;
export const TELEGRAM_CHAT_ID_PATTERN = /^-?\d{1,20}$/;

/**
 * What Telegram last answered for a bot; "not-configured" when no bot is set up, and "disabled"
 * while Telegram is turned off.
 */
export type TelegramBotStatus = "ok" | "invalid-token" | "conflict" | "unreachable" | "not-configured" | "disabled";

export const DEFAULT_TELEGRAM_ACCESS_DAYS = 90;
export const TELEGRAM_ACCESS_DAYS_OPTIONS = [7, 30, 90, 180, 365] as const;

export interface TelegramSettings {
  /** Turned off, nothing is sent or received through Telegram, but everything stays set up. */
  enabled: boolean;
  tokenStored: boolean;
  botUsername: string | null;
  botStatus: TelegramBotStatus | null;
  commandsEnabled: boolean;
  upgradesEnabled: boolean;
  /** Days a connection lasts after its user last used the dashboard; null for no limit. */
  accessDays: number | null;
  /** Channels of an earlier version that still use a bot of their own. */
  ownBotChannels: Array<{ id: number; name: string }>;
  connectionCount: number;
}

export interface TelegramConnectStart {
  id: string;
  url: string;
  expiresAt: string;
}

export interface TelegramAccount {
  /** Telegram's user ID, which is also the ID of the private chat with this account. */
  id: string;
  name: string;
  username: string | null;
}

/** "found" once someone pressed Start with the code; "expired" when the code is gone. */
export type TelegramConnectState =
  | { status: "waiting"; botStatus: TelegramBotStatus | null }
  | { status: "found"; account: TelegramAccount }
  | { status: "expired" };

export interface TelegramLinkSummary {
  id: number;
  account: TelegramAccount;
  linkedAt: string;
  allowUpgrades: boolean;
  /** The systems this connection is limited to; null for all. */
  systemIds: number[] | null;
  /** When the connection pauses unless its user signs in before; null for no limit. */
  pausesAt: string | null;
  paused: boolean;
  /** Made automatically from a notification channel of an earlier version. */
  migrated: boolean;
  /** Whether this sign-in may change what the connection may do. */
  editable: boolean;
}

export interface TelegramAccountState {
  /** Whether users can connect Telegram accounts now. */
  available: boolean;
  botUsername: string | null;
  /** Whether this sign-in could install updates through Telegram at all. */
  upgradesAvailable: boolean;
  links: TelegramLinkSummary[];
}
