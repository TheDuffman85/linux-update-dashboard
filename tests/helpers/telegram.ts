import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { vi } from "vitest";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { telegramLinks, users } from "../../server/db/schema";
import { initEncryptor } from "../../server/security";
import { __testing as botTesting } from "../../server/services/telegram/bot";
import type { TelegramUpdate } from "../../server/services/telegram/api";

export const BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXyz_12345";
export const OTHER_BOT_TOKEN = "987654321:ABCDEFGHIJKLMNOPQRSTUVWXyz_12345";

export function telegramReply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status });
}

export interface TelegramCall {
  token: string;
  method: string;
  body: Record<string, any>;
}

/** Stands in for api.telegram.org, and keeps what was sent to it. */
export function fakeTelegram() {
  const calls: TelegramCall[] = [];
  const originalFetch = globalThis.fetch;
  const fake = {
    calls,
    validTokens: new Set([BOT_TOKEN, OTHER_BOT_TOKEN]),
    /** Answers a method instead of the default answer. */
    on: {} as Record<string, (call: TelegramCall) => Response | Promise<Response>>,
    of: (method: string) => calls.filter((call) => call.method === method),
    /** The texts sent to a chat, or to any. */
    texts: (chatId?: string) =>
      calls
        .filter((call) => call.method === "sendMessage" && (!chatId || call.body.chat_id === chatId))
        .map((call) => call.body.text as string),
    lastMessage: () => calls.filter((call) => call.method === "sendMessage").at(-1)?.body,
    /** The buttons of the last message, by text. */
    buttons: (): Record<string, string> =>
      Object.fromEntries(
        (fake.lastMessage()?.reply_markup?.inline_keyboard ?? [])
          .flat()
          .map((button: { text: string; callback_data: string }) => [button.text, button.callback_data]),
      ),
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
  globalThis.fetch = (async (input, init) => {
    const [, token, method] = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(String(input)) ?? [];
    if (!method) throw new Error(`Unexpected request: ${String(input)}`);
    const call = { token, method, body: typeof init?.body === "string" ? JSON.parse(init.body) : { form: init?.body } };
    calls.push(call);
    if (!fake.validTokens.has(token)) return telegramReply(401, { ok: false, description: "Unauthorized" });
    if (fake.on[method]) return fake.on[method](call);
    // A long poll without any messages.
    if (method === "getUpdates") return new Promise<Response>(() => {});
    return telegramReply(200, { ok: true, result: method === "getMe" ? { username: "ludash_test_bot" } : true });
  }) as typeof fetch;
  return fake;
}

/** A database of its own for one test, and the bot as after a start. */
export function setUpTelegram() {
  const tempDir = mkdtempSync(join(tmpdir(), "ludash-telegram-test-"));
  initDatabase(join(tempDir, "dashboard.db"));
  initEncryptor(randomBytes(32).toString("base64"));
  botTesting.reset();
  const telegram = fakeTelegram();
  return {
    telegram,
    tempDir,
    tearDown: () => {
      botTesting.reset();
      telegram.restore();
      vi.useRealTimers();
      vi.restoreAllMocks();
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

export function addUser(username: string, values: Partial<typeof users.$inferInsert> = {}): number {
  return getDb()
    .insert(users)
    .values({ username, passwordHash: "unused", isAdmin: 1, role: "admin", ...values })
    .returning()
    .get().id;
}

export function addLink(
  userId: number,
  telegramUserId: string,
  values: Partial<typeof telegramLinks.$inferInsert> = {},
): number {
  return getDb()
    .insert(telegramLinks)
    .values({ userId, telegramUserId, permissions: '["updates:check","updates:apply"]', ...values })
    .returning()
    .get().id;
}

export function messageFrom(telegramUserId: string, text: string, extra: Record<string, unknown> = {}): TelegramUpdate {
  const id = Number(telegramUserId);
  return {
    update_id: 1,
    message: {
      message_id: 1,
      text,
      chat: { id, type: "private" },
      from: { id, first_name: "Alice" },
      ...extra,
    },
  };
}

export function pressFrom(telegramUserId: string, data: string): TelegramUpdate {
  const id = Number(telegramUserId);
  return {
    update_id: 1,
    callback_query: {
      id: "press",
      data,
      from: { id, first_name: "Alice" },
      message: { message_id: 1, chat: { id, type: "private" } },
    },
  };
}

/** Lets work that goes on after an answer finish. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
