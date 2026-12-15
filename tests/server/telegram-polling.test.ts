import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { notifications } from "../../server/db/schema";
import { initEncryptor } from "../../server/security";
import { logger } from "../../server/logger";
import { getNotification, testNotification } from "../../server/services/notification-service";
import { prepareTelegramConfigForStorage } from "../../server/services/notifications/telegram";
import {
  __testing as telegramTesting,
  createBindingLink,
  reconcileNotificationChange,
  start,
  stop,
} from "../../server/services/telegram-bot";

const OLD_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXyz_12345";
const NEW_TOKEN = "987654321:ABCDEFGHIJKLMNOPQRSTUVWXyz_12345";

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status });
}
const unauthorized = () => reply(401, { ok: false, description: "Unauthorized" });
const accepted = (result: unknown = true) => reply(200, { ok: true, result });
/** A long poll without any messages. */
const idle = () => new Promise<Response>(() => {});

describe("telegram polling failures", () => {
  let tempDir: string;
  let id: number;
  let polls: string[];
  let onPoll: (token: string, call: number) => Response | Promise<Response>;
  let validTokens: Set<string>;
  let errorLog: ReturnType<typeof vi.spyOn>;
  let infoLog: ReturnType<typeof vi.spyOn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    tempDir = mkdtempSync(join(tmpdir(), "ludash-telegram-polling-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    initEncryptor(randomBytes(32).toString("base64"));
    telegramTesting.resetTestingState();
    errorLog = vi.spyOn(logger, "error").mockImplementation(() => {});
    infoLog = vi.spyOn(logger, "info").mockImplementation(() => {});

    id = getDb().insert(notifications).values({
      name: "homelab",
      type: "telegram",
      enabled: 1,
      notifyOn: '["updates"]',
      systemIds: null,
      config: storedConfig(OLD_TOKEN),
    }).returning({ id: notifications.id }).get().id;

    polls = [];
    onPoll = idle;
    validTokens = new Set([OLD_TOKEN, NEW_TOKEN]);
    globalThis.fetch = (async (input) => {
      const [, token, method] = /\/bot([^/]+)\/(\w+)$/.exec(String(input)) ?? [];
      if (method === "getUpdates") polls.push(token);
      if (!validTokens.has(token)) return unauthorized();
      if (method === "getUpdates") return onPoll(token, polls.length);
      if (method === "getMe") return accepted({ username: "ludash_test_bot" });
      return accepted();
    }) as typeof fetch;
  });

  afterEach(() => {
    stop();
    telegramTesting.resetTestingState();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.useRealTimers();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function storedConfig(telegramBotToken: string): string {
    return JSON.stringify(prepareTelegramConfigForStorage({
      telegramBotToken,
      chatBindingStatus: "unbound",
      commandsEnabled: false,
    }));
  }
  const row = () => getDb().select().from(notifications).where(eq(notifications.id, id)).get()!;
  const botStatus = () => getNotification(id)?.config.botStatus;

  async function saveToken(token: string): Promise<void> {
    const previous = row();
    getDb().update(notifications).set({ config: storedConfig(token) }).where(eq(notifications.id, id)).run();
    await reconcileNotificationChange(previous, row());
  }

  test("a token rejected on start is reported once and never polled", async () => {
    validTokens.clear();
    await start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(polls).toHaveLength(0);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]).toEqual([
      "Telegram rejected the bot token, polling stopped",
      expect.objectContaining({ notification: "homelab", error: expect.stringContaining("Unauthorized") }),
    ]);
    expect(botStatus()).toBe("invalid-token");

    // Saving an unrelated change checks again, but does not repeat the log entry.
    await reconcileNotificationChange(row(), row());
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  test("a token revoked while polling stops the polling", async () => {
    onPoll = unauthorized;
    await start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(polls).toHaveLength(1);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(botStatus()).toBe("invalid-token");
  });

  test("saving a working token starts polling again", async () => {
    validTokens.delete(OLD_TOKEN);
    await start();
    expect(botStatus()).toBe("invalid-token");

    await saveToken(NEW_TOKEN);
    expect(polls).toEqual([NEW_TOKEN]);
    expect(botStatus()).toBe("ok");
  });

  test("creating a link explains a rejected token and restarts polling once it works", async () => {
    validTokens.clear();
    await start();
    await expect(createBindingLink(id, 1)).rejects.toThrow("Telegram rejected the bot token");
    expect(getNotification(id)?.config.chatBindingStatus).toBe("unbound");

    validTokens.add(OLD_TOKEN);
    const link = await createBindingLink(id, 1);
    expect(link.url).toContain("https://t.me/ludash_test_bot?start=");
    expect(polls).toEqual([OLD_TOKEN]);
    expect(botStatus()).toBe("ok");
  });

  test("the test notification names the rejected token instead of the missing chat", async () => {
    await start();
    expect((await testNotification(id)).error).toContain("No Telegram chat is linked yet");

    validTokens.clear();
    await reconcileNotificationChange(row(), row());
    expect((await testNotification(id)).error).toContain("Telegram rejected the bot token");
  });

  test("temporary failures back off, are logged once, and recover", async () => {
    onPoll = (_token, call) => {
      if (call <= 3) throw new TypeError("fetch failed");
      return call === 4 ? accepted([]) : idle();
    };
    await start();
    await vi.advanceTimersByTimeAsync(0);
    expect(polls).toHaveLength(1);
    expect(botStatus()).toBe("unreachable");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(polls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(polls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(polls).toHaveLength(3);
    expect(errorLog).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(polls).toHaveLength(5);
    expect(botStatus()).toBe("ok");
    expect(infoLog).toHaveBeenCalledWith("Telegram polling recovered", { notification: "homelab" });
  });

  test("retry delays stop growing at five minutes", async () => {
    onPoll = () => reply(502, { ok: false, description: "Bad Gateway" });
    await start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const before = polls.length;
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(polls.length - before).toBe(6);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  test("a save retries a conflict at once", async () => {
    onPoll = (_token, call) => call === 1
      ? reply(409, { ok: false, description: "Conflict: terminated by other getUpdates request" })
      : idle();
    await start();
    await vi.advanceTimersByTimeAsync(0);
    expect(botStatus()).toBe("conflict");

    await reconcileNotificationChange(row(), row());
    await vi.advanceTimersByTimeAsync(0);
    expect(polls).toHaveLength(2);
  });

  test("waits as long as Telegram asks, even when something is saved", async () => {
    onPoll = (_token, call) => call === 1
      ? reply(429, { ok: false, description: "Too Many Requests", parameters: { retry_after: 60 } })
      : idle();
    await start();
    await vi.advanceTimersByTimeAsync(0);
    await reconcileNotificationChange(row(), row());
    await vi.advanceTimersByTimeAsync(59_000);
    expect(polls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(polls).toHaveLength(2);
  });

  test("a stopped worker's last poll does not change the status", async () => {
    let failOldPoll: (response: Response) => void = () => {};
    onPoll = (_token, call) => call === 1
      ? new Promise<Response>((resolve) => { failOldPoll = resolve; })
      : idle();
    await start();
    stop();
    await start();
    failOldPoll(reply(409, { ok: false, description: "Conflict" }));
    await vi.advanceTimersByTimeAsync(0);

    expect(polls).toHaveLength(2);
    expect(botStatus()).toBe("ok");
    expect(errorLog).not.toHaveBeenCalled();
  });
});
