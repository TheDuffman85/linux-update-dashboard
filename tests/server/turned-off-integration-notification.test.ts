import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { getDb } from "../../server/db";
import { mqttBrokers, notifications, systems, updateCache } from "../../server/db/schema";
import { __testing as clientTesting } from "../../server/services/mqtt/client";
import {
  processRebootRequiredResult,
  processScheduledNotificationDeliveries,
  processScheduledResults,
  testNotification,
} from "../../server/services/notification-service";
import { saveTelegramBotSettings } from "../../server/services/telegram/settings";
import { BOT_TOKEN, setUpTelegram, telegramReply } from "../helpers/telegram";

describe("notifications of an integration that is turned off", () => {
  let env: ReturnType<typeof setUpTelegram>;
  let systemId: number;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    env = setUpTelegram();
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    systemId = getDb().insert(systems).values({
      name: "web", hostname: "web.internal", port: 22, authType: "password", username: "root",
    }).returning().get().id;
    getDb().insert(updateCache).values({ systemId, pkgManager: "apt", packageName: "bash", newVersion: "2" }).run();
    saveTelegramBotSettings({ botToken: BOT_TOKEN, enabled: false });
    getDb().insert(mqttBrokers).values({ url: "mqtt://broker.invalid:1883", enabled: 0 }).run();
    clientTesting.setConnectFactory(() => {
      throw new Error("Nothing may connect");
    });
  });

  afterEach(() => {
    clientTesting.reset();
    env.tearDown();
  });

  const reboot = () => ({ systemId, systemName: "web", packages: [] });
  const check = () => processScheduledResults([{
    systemId, systemName: "web", updateCount: 1, securityCount: 0, keptBackCount: 0,
    previouslyReachable: true, nowUnreachable: false,
  }]);
  const row = (id: number) => getDb().select().from(notifications).where(eq(notifications.id, id)).get()!;

  function addChannel(type: "telegram" | "mqtt", values: Partial<typeof notifications.$inferInsert> = {}): number {
    return getDb().insert(notifications).values({
      name: type,
      type,
      notifyOn: '["updates","rebootRequired"]',
      config: JSON.stringify(type === "mqtt" ? { topic: "events" } : { chatId: "42" }),
      ...values,
    }).returning().get().id;
  }

  test.each(["telegram", "mqtt"] as const)("%s: are skipped, which is no failure", async (type) => {
    const id = addChannel(type);
    await check();
    await processRebootRequiredResult(reboot());
    expect(row(id)).toMatchObject({ lastDeliveryStatus: null, lastDeliveryMessage: null });
    expect(errorLog).not.toHaveBeenCalled();
    // Somebody who tests it wants to know why nothing comes.
    expect(await testNotification(id)).toMatchObject({ success: false, error: expect.stringContaining("turned off") });
  });

  test.each(["telegram", "mqtt"] as const)("%s: a schedule skips them, keeps what was pending, and collects nothing", async (type) => {
    const pendingEvents = JSON.stringify({ updates: [], unreachable: [], appUpdate: null, rebootRequired: [reboot()] });
    const id = addChannel(type, { schedule: "0 8 * * *", pendingEvents });
    await check();
    expect(row(id).pendingEvents).toBe(pendingEvents);
    expect(await processScheduledNotificationDeliveries([id])).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(row(id)).toMatchObject({ pendingEvents, lastDeliveryStatus: null });
    expect(errorLog).not.toHaveBeenCalled();
  });

  test("available updates are reported after it is turned on again", async () => {
    const id = addChannel("telegram");
    await check();
    expect(env.telegram.calls).toEqual([]);
    saveTelegramBotSettings({ enabled: true });
    await check();
    expect(env.telegram.of("sendMessage")).toHaveLength(1);
    expect(row(id).lastDeliveryStatus).toBe("success");
  });

  test("turning it off during a delivery is no failure either, but other problems are", async () => {
    const id = addChannel("telegram");
    saveTelegramBotSettings({ enabled: true });
    env.telegram.on.sendMessage = () => {
      saveTelegramBotSettings({ enabled: false });
      return telegramReply(429, { ok: false, description: "Slow down", parameters: { retry_after: 0.01 } });
    };
    await check();
    expect(env.telegram.of("sendMessage")).toHaveLength(1);
    expect(row(id).lastDeliveryStatus).toBeNull();

    saveTelegramBotSettings({ enabled: true });
    env.telegram.on.sendMessage = () => telegramReply(500, { ok: false, description: "Internal" });
    await check();
    expect(row(id).lastDeliveryStatus).toBe("failed");
  });
});
