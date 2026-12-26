import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import nodemailer from "nodemailer";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { mqttBrokers, notificationDeliveredUpdates, notifications, schedules, systems } from "../../server/db/schema";
import notificationsRoutes from "../../server/routes/notifications";
import * as scheduler from "../../server/services/scheduler";
import { getEncryptor, initEncryptor } from "../../server/security";

describe("notifications routes validation", () => {
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-notifications-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    initEncryptor(randomBytes(32).toString("base64"));

    app = new Hono();
    app.route("/api/notifications", notificationsRoutes);
  });

  afterEach(() => {
    scheduler.stop();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("creates ntfy notifications with valid overrides", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops ntfy",
        type: "ntfy",
        enabled: true,
        notifyOn: ["updates", "appUpdates"],
        systemIds: null,
        config: {
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "updates",
          ntfyPriorityOverride: "urgent",
        },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBeGreaterThan(0);

    const stored = getDb().select().from(notifications).get();
    expect(stored?.config).toContain('"ntfyPriorityOverride":"urgent"');
    expect(stored?.notifyOn).toBe('["updates","appUpdates"]');
  });

  test("creates email notifications with inline SMTP auth", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops email",
        type: "email",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: {
          smtpHost: "smtp.example.com",
          smtpPort: "587",
          smtpTlsMode: "starttls",
          allowInsecureTls: "false",
          smtpUser: "mailer",
          smtpPassword: "smtp-secret",
          smtpFrom: "dashboard@example.com",
          emailTo: "admin@example.com",
        },
      }),
    });

    expect(res.status).toBe(201);
    const stored = getDb().select().from(notifications).get();
    expect(stored?.config).toContain('"smtpTlsMode":"starttls"');
    expect(stored?.config).toContain('"allowInsecureTls":"false"');
    expect(stored?.config).toContain('"smtpUser":"mailer"');
    expect(stored?.config).toContain('"smtpPassword":"');
    expect(stored?.config).not.toContain("smtp-secret");
  });

  test("persists, updates, tests, and clears email subject prefixes", async () => {
    const originalCreateTransport = nodemailer.createTransport;
    const subjects: string[] = [];
    (nodemailer as any).createTransport = () => ({
      sendMail: async (mail: { subject: string }) => { subjects.push(mail.subject); },
    });

    try {
      const config = {
        smtpHost: "smtp.example.com",
        smtpFrom: "dashboard@example.com",
        emailTo: "admin@example.com",
        emailSubjectPrefix: "[LINUX-UPDATE]",
      };
      const createRes = await app.request("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Ops email", type: "email", config }),
      });
      expect(createRes.status).toBe(201);
      const { id } = await createRes.json();
      const url = `/api/notifications/${id}`;

      const readRes = await app.request(url);
      expect((await readRes.json()).config.emailSubjectPrefix).toBe("[LINUX-UPDATE]");
      const listRes = await app.request("/api/notifications");
      expect((await listRes.json()).notifications[0].config.emailSubjectPrefix).toBe("[LINUX-UPDATE]");

      const savedTestRes = await app.request(`${url}/test`, { method: "POST" });
      expect((await savedTestRes.json()).success).toBe(true);
      expect(subjects[0]).toBe("[LINUX-UPDATE] ✅ Test Notification");

      const inlineTestRes = await app.request("/api/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "email", config: { ...config, emailSubjectPrefix: "[PREVIEW]" } }),
      });
      expect((await inlineTestRes.json()).success).toBe(true);
      expect(subjects[1]).toBe("[PREVIEW] ✅ Test Notification");

      for (const prefix of ["[OPS]", ""]) {
        const updateRes = await app.request(url, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ config: { emailSubjectPrefix: prefix } }),
        });
        expect(updateRes.status).toBe(200);
        const updatedRes = await app.request(url);
        expect((await updatedRes.json()).config.emailSubjectPrefix).toBe(prefix);
        const testRes = await app.request(`${url}/test`, { method: "POST" });
        expect((await testRes.json()).success).toBe(true);
        expect(subjects.at(-1)).toBe(prefix ? `${prefix} ✅ Test Notification` : "✅ Test Notification");
      }
    } finally {
      (nodemailer as any).createTransport = originalCreateTransport;
    }
  });

  test("defaults new notifications to updates and app updates", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Default events email",
        type: "email",
        enabled: true,
        systemIds: null,
        config: {
          smtpHost: "smtp.example.com",
          smtpPort: "587",
          smtpTlsMode: "starttls",
          allowInsecureTls: "false",
          smtpUser: "mailer",
          smtpPassword: "smtp-secret",
          smtpFrom: "dashboard@example.com",
          emailTo: "admin@example.com",
        },
      }),
    });

    expect(res.status).toBe(201);

    const stored = getDb().select().from(notifications).get();
    expect(stored?.notifyOn).toBe('["updates","appUpdates"]');
  });

  test("assigns notification delivery to an existing schedule", async () => {
    const notificationSchedule = getDb().insert(schedules).values({
      name: "Morning schedule",
      type: "notification_digest",
      enabled: 1,
      systemIds: null,
      config: JSON.stringify({ cron: "0 9 * * 1", notificationIds: [] }),
    }).returning({ id: schedules.id }).get();

    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Scheduled email",
        type: "email",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        scheduleId: notificationSchedule.id,
        config: {
          smtpHost: "smtp.example.com",
          smtpPort: "587",
          smtpTlsMode: "starttls",
          allowInsecureTls: "false",
          smtpUser: "mailer",
          smtpPassword: "smtp-secret",
          smtpFrom: "dashboard@example.com",
          emailTo: "admin@example.com",
        },
      }),
    });

    expect(res.status).toBe(201);
    const notification = getDb().select().from(notifications).get();
    const schedule = getDb().select().from(schedules).where(eq(schedules.id, notificationSchedule.id)).get();
    expect(notification?.schedule).toBeNull();
    expect(JSON.parse(schedule?.config || "{}").notificationIds).toEqual([notification?.id]);

    const listRes = await app.request("/api/notifications");
    const body = await listRes.json() as {
      notifications: Array<{ scheduleId: number | null; scheduleName: string | null }>;
    };
    expect(body.notifications[0].scheduleId).toBe(notificationSchedule.id);
    expect(body.notifications[0].scheduleName).toBe("Morning schedule");
  });

  test("assigns notification delivery to multiple schedules", async () => {
    const morning = getDb().insert(schedules).values({
      sortOrder: 0,
      name: "Morning schedule",
      type: "notification_digest",
      enabled: 1,
      systemIds: null,
      config: JSON.stringify({ cron: "0 9 * * 1", notificationIds: [] }),
    }).returning({ id: schedules.id }).get();
    const evening = getDb().insert(schedules).values({
      sortOrder: 1,
      name: "Evening schedule",
      type: "notification_digest",
      enabled: 1,
      systemIds: null,
      config: JSON.stringify({ cron: "0 18 * * 1", notificationIds: [] }),
    }).returning({ id: schedules.id }).get();

    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Scheduled email",
        type: "email",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        scheduleIds: [morning.id, evening.id],
        config: {
          smtpHost: "smtp.example.com",
          smtpPort: "587",
          smtpTlsMode: "starttls",
          allowInsecureTls: "false",
          smtpUser: "mailer",
          smtpPassword: "smtp-secret",
          smtpFrom: "dashboard@example.com",
          emailTo: "admin@example.com",
        },
      }),
    });

    expect(res.status).toBe(201);
    const notification = getDb().select().from(notifications).get();
    const configs = getDb()
      .select()
      .from(schedules)
      .where(eq(schedules.type, "notification_digest"))
      .all()
      .map((schedule) => JSON.parse(schedule.config));
    expect(configs.map((config) => config.notificationIds)).toEqual([
      [notification?.id],
      [notification?.id],
    ]);

    const listRes = await app.request("/api/notifications");
    const body = await listRes.json() as {
      notifications: Array<{ scheduleIds: number[]; scheduleNames: string[] }>;
    };
    expect(body.notifications[0].scheduleIds).toEqual([morning.id, evening.id]);
    expect(body.notifications[0].scheduleNames).toEqual(["Morning schedule", "Evening schedule"]);
  });

  test("updates notification delivery across multiple schedules", async () => {
    const notification = getDb().insert(notifications).values({
      name: "Scheduled email",
      type: "email",
      enabled: 1,
      notifyOn: '["updates"]',
      systemIds: null,
      config: "{}",
    }).returning({ id: notifications.id }).get();
    const first = getDb().insert(schedules).values({
      sortOrder: 0,
      name: "First schedule",
      type: "notification_digest",
      enabled: 1,
      systemIds: null,
      config: JSON.stringify({ cron: "0 8 * * 1", notificationIds: [notification.id] }),
    }).returning({ id: schedules.id }).get();
    const second = getDb().insert(schedules).values({
      sortOrder: 1,
      name: "Second schedule",
      type: "notification_digest",
      enabled: 1,
      systemIds: null,
      config: JSON.stringify({ cron: "0 16 * * 1", notificationIds: [] }),
    }).returning({ id: schedules.id }).get();

    const res = await app.request(`/api/notifications/${notification.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scheduleIds: [first.id, second.id] }),
    });

    expect(res.status).toBe(200);
    const configs = getDb()
      .select()
      .from(schedules)
      .where(eq(schedules.type, "notification_digest"))
      .all()
      .map((schedule) => JSON.parse(schedule.config));
    expect(configs.map((config) => config.notificationIds)).toEqual([
      [notification.id],
      [notification.id],
    ]);
  });

  test("changes to channels leave a schedule with a damaged configuration alone", async () => {
    const send = (method: string, path: string, body?: object) => app.request(`/api/notifications${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const channel = getDb().insert(notifications).values({
      name: "Ops", type: "email", enabled: 1, notifyOn: '["updates"]', systemIds: null, config: "{}",
    }).returning({ id: notifications.id }).get();
    const broken = `{"cron":"0 8 * * 1","notificationIds":[${channel.id}`;
    const [damaged, intact] = getDb().insert(schedules).values([
      { sortOrder: 0, name: "Damaged digest", type: "notification_digest", config: broken },
      { sortOrder: 1, name: "Intact digest", type: "notification_digest", config: '{"cron":"0 9 * * 1","notificationIds":[]}' },
    ]).returning({ id: schedules.id }).all();
    const stored = (id: number) => getDb().select().from(schedules).where(eq(schedules.id, id)).get()?.config;

    const refused = await send("PUT", `/${channel.id}`, { scheduleIds: [damaged.id, intact.id] });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toContain("Damaged digest");
    expect(stored(intact.id)).toContain('"notificationIds":[]');

    expect((await send("PUT", `/${channel.id}`, { scheduleIds: [intact.id] })).status).toBe(200);
    expect(stored(intact.id)).toContain(`"notificationIds":[${channel.id}]`);
    expect((await send("DELETE", `/${channel.id}`)).status).toBe(200);
    expect(stored(damaged.id)).toBe(broken);
  });

  test("creates gotify notifications", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops gotify",
        type: "gotify",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: {
          gotifyUrl: "https://gotify.example.com",
          gotifyToken: "app-token",
          gotifyPriorityOverride: "8",
        },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBeGreaterThan(0);

    const stored = getDb().select().from(notifications).get();
    expect(stored?.config).toContain('"gotifyPriorityOverride":"8"');
    expect(stored?.config).toContain('"gotifyToken":"');
  });

  test("rejects ntfy notifications with unsupported config keys", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops ntfy",
        type: "ntfy",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: {
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "updates",
          unsupportedKey: "value",
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("Unsupported ntfy config key");
  });

  test("rejects email updates with invalid importance overrides", async () => {
    const db = getDb();
    const inserted = db.insert(notifications).values({
      name: "Ops Email",
      type: "email",
      enabled: 1,
      notifyOn: '["updates"]',
      config: JSON.stringify({
        smtpHost: "smtp.example.com",
        smtpPort: "587",
        smtpTlsMode: "starttls",
        smtpFrom: "dashboard@example.com",
        emailTo: "admin@example.com",
      }),
    }).returning({ id: notifications.id }).get();

    const res = await app.request(`/api/notifications/${inserted.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          emailImportanceOverride: "critical",
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("email importance override");
  });

  test("rejects email notifications with invalid tls modes", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops email",
        type: "email",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: {
          smtpHost: "smtp.example.com",
          smtpPort: "587",
          smtpTlsMode: "bogus",
          smtpFrom: "dashboard@example.com",
          emailTo: "admin@example.com",
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("smtp TLS mode");
  });

  test("rejects inline test requests with invalid ntfy priority overrides", async () => {
    const res = await app.request("/api/notifications/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops ntfy",
        type: "ntfy",
        config: {
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "updates",
          ntfyPriorityOverride: "critical",
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("ntfy priority override");
  });

  test("mqtt notifications only name a topic", async () => {
    const send = (path: string, method: string, body: object) => app.request(`/api/notifications${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const create = (config: object) => send("", "POST", { name: "Ops mqtt", type: "mqtt", notifyOn: ["updates"], config });
    const errorOf = async (res: Response) => [res.status, (await res.json()).error];

    expect(await errorOf(await create({ topic: "   " }))).toEqual([400, "MQTT topic is required"]);
    expect(await errorOf(await create({ topic: "a/#" }))).toEqual([400, "MQTT topic must not contain MQTT wildcards"]);
    expect(await errorOf(await create({ brokerUrl: "mqtt://other", topic: "a" }))).toEqual([400, expect.stringContaining("Settings")]);
    expect(await errorOf(await send("/test", "POST", { type: "mqtt", config: { topic: "" } })))
      .toEqual([400, "MQTT topic is required"]);

    const created = await create({ topic: "ludash/events", retainEvents: true });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect((await (await app.request(`/api/notifications/${id}`)).json()).config)
      .toEqual({ topic: "ludash/events", retainEvents: true });

    expect(await errorOf(await send(`/${id}`, "PUT", { config: { brokerUrl: "mqtt://other", topic: "a" } })))
      .toEqual([400, expect.stringContaining("Settings")]);
    // Must not look as if it had turned commands off.
    expect(await errorOf(await send(`/${id}`, "PUT", { config: { commandsEnabled: false } })))
      .toEqual([400, expect.stringMatching(/commandsEnabled.*Settings/)]);
    expect((await send(`/${id}`, "PUT", { config: { topic: "other" } })).status).toBe(200);
    expect(JSON.parse(getDb().select().from(notifications).get()!.config))
      .toEqual({ topic: "other", retainEvents: true });
  });

  test.each([
    { brokerId: 2, topic: "ludash/events", retainEvents: false },
    { brokerUrl: "mqtt://other", password: "secret", topic: "ludash/events" },
  ])("an mqtt notification that could not be migrated keeps its broker: %j", async (config) => {
    const stored = JSON.stringify(config);
    // Where it must not go.
    getDb().insert(mqttBrokers).values({ url: "mqtt://127.0.0.1:1", connectTimeoutMs: 1000 }).run();
    const { id } = getDb().insert(notifications).values({ name: "Ops", type: "mqtt", config: stored }).returning().get();
    const send = async (path: string, method: string, body: object) => {
      const res = await app.request(`/api/notifications${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return [res.status, (await res.json()).error];
    };
    const refused = [400, expect.stringContaining("could not be moved")];
    const incoming = { type: "mqtt", config: { topic: "other", retainEvents: true } };

    expect(await send("/test", "POST", { ...incoming, existingId: id })).toEqual(refused);
    expect(await send(`/${id}`, "PUT", incoming)).toEqual(refused);
    expect(await send(`/${id}`, "PUT", { config: incoming.config })).toEqual(refused);
    expect(await send("", "POST", { ...incoming, name: "Copy", sourceNotificationId: id })).toEqual(refused);
    // Whatever does not concern the broker still works.
    expect(await send(`/${id}`, "PUT", { enabled: false })).toEqual([200, undefined]);
    expect(getDb().select().from(notifications).all()).toMatchObject([{ id, enabled: 0, config: stored }]);
  });

  test("resets update dedupe state for a notification channel", async () => {
    const db = getDb();
    const system = db.insert(systems).values({
      name: "Alpha",
      hostname: "alpha.local",
      port: 22,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get();
    const inserted = db.insert(notifications).values({
      name: "Ops webhook",
      type: "webhook",
      enabled: 1,
      notifyOn: '["updates"]',
      config: JSON.stringify({
        preset: "custom",
        method: "POST",
        url: "http://example.com/hook",
        query: [],
        headers: [],
        auth: { mode: "none" },
        body: { mode: "text", template: "{{event.body}}" },
        timeoutMs: 10000,
        retryAttempts: 0,
        retryDelayMs: 0,
        allowInsecureTls: false,
      }),
    }).returning({ id: notifications.id }).get();

    db.insert(notificationDeliveredUpdates).values({
      notificationId: inserted.id,
      systemId: system.id,
      pkgManager: "apt",
      packageName: "bash",
      newVersion: "1.1",
    }).run();

    const res = await app.request(`/api/notifications/${inserted.id}/reset-update-dedupe`, {
      method: "POST",
    });

    expect(res.status).toBe(200);

    const delivered = db.select()
      .from(notificationDeliveredUpdates)
      .where(eq(notificationDeliveredUpdates.notificationId, inserted.id))
      .all();
    expect(delivered).toHaveLength(0);
  });

  test("rejects gotify notifications with invalid priority overrides", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops gotify",
        type: "gotify",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: {
          gotifyUrl: "https://gotify.example.com",
          gotifyToken: "app-token",
          gotifyPriorityOverride: "11",
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("gotify priority override");
  });

  test("creates webhook notifications with nested config and encrypted secrets", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops webhook",
        type: "webhook",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: {
          preset: "custom",
          method: "POST",
          url: "https://example.com/webhook",
          query: [{ name: "source", value: "{{event.eventTypes.0}}" }],
          headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
          auth: { mode: "bearer", token: "bearer-secret" },
          body: { mode: "text", template: "hello" },
          timeoutMs: 10000,
          retryAttempts: 2,
          retryDelayMs: 30000,
          allowInsecureTls: false,
        },
      }),
    });

    expect(res.status).toBe(201);

    const stored = getDb().select().from(notifications).get();
    expect(stored?.config).not.toContain("header-secret");
    expect(stored?.config).not.toContain("bearer-secret");
    expect(stored?.config).toContain('"template":"hello"');
  });

  test("rejects webhook notifications with invalid methods", async () => {
    const res = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bad webhook",
        type: "webhook",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: {
          preset: "custom",
          method: "DELETE",
          url: "https://example.com/webhook",
          query: [],
          headers: [],
          auth: { mode: "none" },
          body: { mode: "text", template: "hello" },
          timeoutMs: 10000,
          retryAttempts: 2,
          retryDelayMs: 30000,
          allowInsecureTls: false,
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("POST, PUT, or PATCH");
  });

  test("masks and reuses stored webhook secrets", async () => {
    const inserted = getDb().insert(notifications).values({
      name: "Ops webhook",
      type: "webhook",
      enabled: 1,
      notifyOn: '["updates"]',
      config: JSON.stringify({
        preset: "custom",
        method: "POST",
        url: "https://example.com/webhook",
        query: [],
        headers: [{ name: "X-Api-Key", value: getEncryptor().encrypt("header-secret"), sensitive: true }],
        auth: { mode: "bearer", token: getEncryptor().encrypt("bearer-secret") },
        body: { mode: "text", template: "body-secret" },
        timeoutMs: 10000,
        retryAttempts: 2,
        retryDelayMs: 30000,
        allowInsecureTls: false,
      }),
    }).returning({ id: notifications.id }).get();

    const updateRes = await app.request(`/api/notifications/${inserted.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          preset: "custom",
          method: "POST",
          url: "https://example.com/webhook",
          query: [],
          headers: [{ name: "X-Api-Key", value: "(stored)", sensitive: true }],
          auth: { mode: "bearer", token: "(stored)" },
          body: { mode: "text", template: "body-secret-updated" },
          timeoutMs: 10000,
          retryAttempts: 2,
          retryDelayMs: 30000,
          allowInsecureTls: false,
        },
      }),
    });

    expect(updateRes.status).toBe(200);

    const getRes = await app.request(`/api/notifications/${inserted.id}`);
    expect(getRes.status).toBe(200);

    const body = await getRes.json();
    expect(body.config.headers[0].value).toBe("(stored)");
    expect(body.config.auth.token).toBe("(stored)");
    expect(body.config.body.template).toBe("body-secret-updated");
  });

  test("masks and reuses stored email passwords", async () => {
    const originalCreateTransport = nodemailer.createTransport;
    let sentAuth: Record<string, unknown> | undefined;

    (nodemailer as any).createTransport = (options: Record<string, unknown>) => {
      sentAuth = options.auth as Record<string, unknown> | undefined;
      return {
        sendMail: async () => {},
      };
    };

    try {
      const encryptedPassword = getEncryptor().encrypt("smtp-secret");
      const inserted = getDb().insert(notifications).values({
        name: "Existing email",
        type: "email",
        enabled: 1,
        notifyOn: '["updates"]',
        config: JSON.stringify({
          smtpHost: "smtp.example.com",
          smtpPort: "587",
          smtpSecure: "true",
          smtpUser: "mailer",
          smtpPassword: encryptedPassword,
          smtpFrom: "dashboard@example.com",
          emailTo: "admin@example.com",
        }),
      }).returning({ id: notifications.id }).get();

      const listRes = await app.request("/api/notifications");
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      expect(listBody.notifications[0].config.smtpPassword).toBe("(stored)");
      expect(listBody.notifications[0].config.smtpTlsMode).toBe("starttls");
      expect(listBody.notifications[0].config.smtpSecure).toBeUndefined();

      const updateRes = await app.request(`/api/notifications/${inserted.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: {
            smtpPassword: "(stored)",
            emailImportanceOverride: "important",
          },
        }),
      });
      expect(updateRes.status).toBe(200);

      const stored = getDb()
        .select()
        .from(notifications)
        .where(eq(notifications.id, inserted.id))
        .get();
      expect(stored?.config).toContain(encryptedPassword);
      expect(stored?.config).toContain('"smtpTlsMode":"starttls"');
      expect(stored?.config).not.toContain('"smtpSecure"');
      expect(stored?.config).not.toContain('"(stored)"');

      const testRes = await app.request("/api/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          existingId: inserted.id,
          name: "Existing email",
          type: "email",
          config: {
            smtpHost: "smtp.example.com",
            smtpPort: "587",
            smtpTlsMode: "starttls",
            allowInsecureTls: "false",
            smtpUser: "mailer",
            smtpPassword: "(stored)",
            smtpFrom: "dashboard@example.com",
            emailTo: "admin@example.com",
            emailImportanceOverride: "important",
          },
        }),
      });

      expect(testRes.status).toBe(200);
      const testBody = await testRes.json();
      expect(testBody.success).toBe(true);
      expect(sentAuth).toEqual({
        user: "mailer",
        pass: "smtp-secret",
      });
    } finally {
      (nodemailer as any).createTransport = originalCreateTransport;
    }
  });

  test("inline test reuses stored ntfy token for existing notifications", async () => {
    const originalFetch = globalThis.fetch;
    let authorizationHeader: string | null = null;

    globalThis.fetch = (async (_input, init) => {
      authorizationHeader = new Headers(init?.headers).get("Authorization");
      return new Response("", { status: 200 });
    }) as typeof fetch;

    try {
      const encryptedToken = getEncryptor().encrypt("secret-token");
      const inserted = getDb().insert(notifications).values({
        name: "Existing ntfy",
        type: "ntfy",
        enabled: 1,
        notifyOn: '["updates"]',
        config: JSON.stringify({
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "updates",
          ntfyToken: encryptedToken,
          ntfyPriorityOverride: "high",
        }),
      }).returning({ id: notifications.id }).get();

      const res = await app.request("/api/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          existingId: inserted.id,
          name: "Existing ntfy",
          type: "ntfy",
          config: {
            ntfyUrl: "https://ntfy.sh",
            ntfyTopic: "updates",
            ntfyToken: "(stored)",
            ntfyPriorityOverride: "urgent",
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(authorizationHeader).toBe("Bearer secret-token");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("inline test reuses stored gotify token for existing notifications", async () => {
    const originalFetch = globalThis.fetch;
    let requestUrl: string | null = null;

    globalThis.fetch = (async (input) => {
      requestUrl = String(input);
      return new Response("", { status: 200 });
    }) as typeof fetch;

    try {
      const encryptedToken = getEncryptor().encrypt("secret-gotify-token");
      const inserted = getDb().insert(notifications).values({
        name: "Existing gotify",
        type: "gotify",
        enabled: 1,
        notifyOn: '["updates"]',
        config: JSON.stringify({
          gotifyUrl: "https://gotify.example.com",
          gotifyToken: encryptedToken,
          gotifyPriorityOverride: "8",
        }),
      }).returning({ id: notifications.id }).get();

      const res = await app.request("/api/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          existingId: inserted.id,
          name: "Existing gotify",
          type: "gotify",
          config: {
            gotifyUrl: "https://gotify.example.com",
            gotifyToken: "(stored)",
            gotifyPriorityOverride: "10",
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(requestUrl).toBe("https://gotify.example.com/message?token=secret-gotify-token");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("removes unsupported ntfy config from existing database rows", async () => {
    const db = getDb();
    const inserted = db.insert(notifications).values({
      name: "Legacy ntfy",
      type: "ntfy",
      enabled: 1,
      notifyOn: '["updates"]',
      config: JSON.stringify({
        ntfyUrl: "https://ntfy.sh",
        ntfyTopic: "updates",
        ntfyPriorityOverride: "high",
        staleField: "legacy-value",
      }),
    }).returning({ id: notifications.id }).get();

    const res = await app.request("/api/notifications");
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.notifications).toHaveLength(1);
    expect(body.notifications[0].config.staleField).toBeUndefined();
    expect(body.notifications[0].config.ntfyPriorityOverride).toBe("high");

    const stored = db
      .select()
      .from(notifications)
      .where(eq(notifications.id, inserted.id))
      .get();
    expect(stored?.config).not.toContain("staleField");
  });

  test("reorders notifications when given a complete ordered ID list", async () => {
    const inserted = getDb().insert(notifications).values([
      {
        sortOrder: 0,
        name: "Alpha",
        type: "ntfy",
        enabled: 1,
        notifyOn: '["updates"]',
        config: JSON.stringify({
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "alpha",
        }),
      },
      {
        sortOrder: 1,
        name: "Bravo",
        type: "ntfy",
        enabled: 1,
        notifyOn: '["updates"]',
        config: JSON.stringify({
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "bravo",
        }),
      },
      {
        sortOrder: 2,
        name: "Charlie",
        type: "ntfy",
        enabled: 1,
        notifyOn: '["updates"]',
        config: JSON.stringify({
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "charlie",
        }),
      },
    ]).returning({ id: notifications.id }).all();

    const res = await app.request("/api/notifications/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        notificationIds: [inserted[2].id, inserted[0].id, inserted[1].id],
      }),
    });

    expect(res.status).toBe(200);

    const listRes = await app.request("/api/notifications");
    expect(listRes.status).toBe(200);
    const body = await listRes.json();
    expect(body.notifications.map((notification: { name: string }) => notification.name)).toEqual([
      "Charlie",
      "Alpha",
      "Bravo",
    ]);
  });

  test("creates notification channels from a duplicated draft using stored sensitive config", async () => {
    const notificationSchedule = getDb().insert(schedules).values({
      name: "Morning digest",
      type: "notification_digest",
      enabled: 1,
      config: JSON.stringify({ cron: "0 9 * * 1", notificationIds: [] }),
    }).returning({ id: schedules.id }).get();

    const createRes = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops gotify",
        type: "gotify",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        scheduleIds: [notificationSchedule.id],
        config: {
          gotifyUrl: "https://gotify.example.com",
          gotifyToken: "gotify-secret",
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();

    const duplicateRes = await app.request("/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Ops gotify (Copy)",
        type: "gotify",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        scheduleIds: [notificationSchedule.id],
        sourceNotificationId: created.id,
        config: {
          gotifyUrl: "https://gotify.example.com",
          gotifyToken: "(stored)",
        },
      }),
    });
    expect(duplicateRes.status).toBe(201);
    const duplicated = await duplicateRes.json();

    const rows = getDb()
      .select()
      .from(notifications)
      .orderBy(notifications.id)
      .all();
    expect(rows.map((row) => row.name)).toEqual(["Ops gotify", "Ops gotify (Copy)"]);

    const copiedConfig = JSON.parse(rows.find((row) => row.id === duplicated.id)?.config || "{}");
    expect(getEncryptor().decrypt(copiedConfig.gotifyToken)).toBe("gotify-secret");

    const copiedSchedule = getDb()
      .select()
      .from(schedules)
      .where(eq(schedules.id, notificationSchedule.id))
      .get();
    expect(JSON.parse(copiedSchedule?.config || "{}").notificationIds).toEqual([
      created.id,
      duplicated.id,
    ]);
  });

  test("rejects notification reorder payloads that omit notifications", async () => {
    const inserted = getDb().insert(notifications).values([
      {
        name: "Alpha",
        type: "ntfy",
        enabled: 1,
        notifyOn: '["updates"]',
        config: JSON.stringify({
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "alpha",
        }),
      },
      {
        name: "Bravo",
        type: "ntfy",
        enabled: 1,
        notifyOn: '["updates"]',
        config: JSON.stringify({
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "bravo",
        }),
      },
    ]).returning({ id: notifications.id }).all();

    const res = await app.request("/api/notifications/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        notificationIds: [inserted[0].id],
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("include every notification exactly once");
  });
});
