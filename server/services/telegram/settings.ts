import { eq } from "drizzle-orm";
import { getDb } from "../../db";
import { telegramBot } from "../../db/schema";
import { getEncryptor, looksLikeEncryptedValue } from "../../security";
import { DEFAULT_TELEGRAM_ACCESS_DAYS } from "../../../shared/telegram";

const ROW_ID = 1;

export interface TelegramBotSettings {
  botToken: string | null;
  username: string | null;
  commandsEnabled: boolean;
  upgradesEnabled: boolean;
  accessDays: number | null;
}

const DEFAULTS: TelegramBotSettings = {
  botToken: null,
  username: null,
  commandsEnabled: false,
  upgradesEnabled: false,
  accessDays: DEFAULT_TELEGRAM_ACCESS_DAYS,
};

export function nowSql(date = new Date()): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

/** The plain value of a stored secret, or null when this instance's key does not open it. */
export function decryptStored(value: string): string | null {
  // Values from before secrets were encrypted are kept as they are.
  if (!looksLikeEncryptedValue(value)) return value;
  try {
    return getEncryptor().decrypt(value);
  } catch {
    return null;
  }
}

function readRow() {
  return getDb().select().from(telegramBot).where(eq(telegramBot.id, ROW_ID)).get();
}

/** Whether a bot was ever set up here, even if an administrator removed it since. */
export function hasTelegramBotRow(): boolean {
  return !!readRow();
}

export function getTelegramBotSettings(): TelegramBotSettings {
  const row = readRow();
  if (!row) return { ...DEFAULTS };
  return {
    botToken: row.encryptedToken ? decryptStored(row.encryptedToken) : null,
    username: row.username,
    commandsEnabled: row.commandsEnabled === 1,
    upgradesEnabled: row.upgradesEnabled === 1,
    accessDays: row.accessDays,
  };
}

export function saveTelegramBotSettings(changes: Partial<TelegramBotSettings>): void {
  const values = {
    ...(changes.botToken !== undefined
      ? { encryptedToken: changes.botToken ? getEncryptor().encrypt(changes.botToken) : null }
      : {}),
    ...(changes.username !== undefined ? { username: changes.username } : {}),
    ...(changes.commandsEnabled !== undefined ? { commandsEnabled: changes.commandsEnabled ? 1 : 0 } : {}),
    ...(changes.upgradesEnabled !== undefined ? { upgradesEnabled: changes.upgradesEnabled ? 1 : 0 } : {}),
    ...(changes.accessDays !== undefined ? { accessDays: changes.accessDays } : {}),
    updatedAt: nowSql(),
  };
  getDb()
    .insert(telegramBot)
    .values({ id: ROW_ID, accessDays: DEFAULTS.accessDays, ...values })
    .onConflictDoUpdate({ target: telegramBot.id, set: values })
    .run();
}

/** The token of the bot set up in Settings, or null when there is none. */
export function getMainBotToken(): string | null {
  return getTelegramBotSettings().botToken;
}
