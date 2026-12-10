import { Hono } from "hono";
import { Cron } from "croner";
import { eq } from "drizzle-orm";
import * as notificationService from "../services/notification-service";
import * as notificationRuntime from "../services/notification-runtime";
import { getDb } from "../db";
import { notifications } from "../db/schema";
import * as scheduleService from "../services/schedule-service";
import * as scheduler from "../services/scheduler";
import { getProvider, getProviderNames, type NotificationConfig } from "../services/notifications";
import {
  sanitizeNotificationConfig,
} from "../services/notification-service";
import type { SessionData } from "../auth/session";
import { asObject, parseId } from "../utils/request-input";

const VALID_TYPES = getProviderNames();
const VALID_EVENTS = ["updates", "unreachable", "appUpdates", "rebootRequired"];
const MAX_NAME_LENGTH = 100;
const MAX_CONFIG_JSON_LENGTH = 50_000;

function isValidType(value: unknown): value is string {
  return typeof value === "string" && VALID_TYPES.includes(value);
}

function isValidSchedule(value: unknown): value is string | null {
  if (value === null || value === "immediate") return true;
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    // Validate cron expression — Cron constructor throws on invalid patterns
    new Cron(value);
    return true;
  } catch {
    return false;
  }
}

function parseScheduleId(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "immediate" || value === "") return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

function parseScheduleIds(value: unknown): number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const ids = value.map((entry) => Number(entry));
  return ids.every((id) => Number.isInteger(id) && id > 0)
    ? Array.from(new Set(ids))
    : undefined;
}

function validateScheduleIds(ids: number[] | null | undefined): string | null {
  if (ids === undefined || ids === null) return null;
  for (const id of ids) {
    const schedule = scheduleService.getSchedule(id);
    if (!schedule || schedule.type !== "notification_digest") {
      return "schedule IDs must reference existing notification schedules";
    }
  }
  return null;
}

function parseNotificationIdList(input: unknown): number[] | null {
  if (!Array.isArray(input)) return null;

  const ids = input.map((value) => Number(value));
  if (!ids.every((id) => Number.isInteger(id) && id > 0)) return null;

  return ids;
}

function parseConfigJson(raw: string): NotificationConfig {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function containsStoredSentinel(value: unknown): boolean {
  if (value === "(stored)") return true;
  if (Array.isArray(value)) return value.some(containsStoredSentinel);
  if (value && typeof value === "object") {
    return Object.values(value).some(containsStoredSentinel);
  }
  return false;
}

function validateConfigShape(config: unknown): string | null {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return "config must be an object";
  }

  try {
    const serialized = JSON.stringify(config);
    if (!serialized || serialized.length > MAX_CONFIG_JSON_LENGTH) {
      return `config must serialize to at most ${MAX_CONFIG_JSON_LENGTH} characters`;
    }
  } catch {
    return "config must be JSON-serializable";
  }

  return null;
}

function validateProviderConfig(type: string, config: NotificationConfig): string | null {
  const provider = getProvider(type);
  if (!provider) {
    return `type must be one of: ${VALID_TYPES.join(", ")}`;
  }

  return provider.validateConfig(config);
}

type AuthEnv = {
  Variables: {
    user: SessionData;
  };
};

const notificationsRouter = new Hono<AuthEnv>();

function getActorUserId(c: { get: (key: "user") => SessionData | undefined }): number | undefined {
  const user = c.get("user");
  return user?.userId;
}

// List all notifications
notificationsRouter.get("/", (c) => {
  const items = notificationService.listNotifications();
  return c.json({ notifications: items });
});

notificationsRouter.put("/reorder", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  const notificationIds = parseNotificationIdList(body?.notificationIds);

  if (!notificationIds) {
    return c.json({ error: "notificationIds must be an array of positive integers" }, 400);
  }

  try {
    notificationService.reorderNotifications(notificationIds);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to reorder notifications";
    return c.json({ error: message }, 400);
  }

  return c.json({ status: "ok" });
});

// Get single notification
notificationsRouter.get("/:id", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid ID" }, 400);

  const item = notificationService.getNotification(id);
  if (!item) return c.json({ error: "Not found" }, 404);
  return c.json(item);
});

notificationsRouter.post("/:id/telegram/link", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid ID" }, 400);

  const row = getDb().select().from(notifications).where(eq(notifications.id, id)).get();
  if (!row || row.type !== "telegram") {
    return c.json({ error: "Telegram notification not found" }, 404);
  }

  try {
    const userId = getActorUserId(c);
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const result = await notificationRuntime.createBindingLink(id, userId);
    return c.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create Telegram link";
    return c.json({ error: message }, 400);
  }
});

notificationsRouter.post("/:id/telegram/unlink", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid ID" }, 400);

  const row = getDb().select().from(notifications).where(eq(notifications.id, id)).get();
  if (!row || row.type !== "telegram") {
    return c.json({ error: "Telegram notification not found" }, 404);
  }

  try {
    await notificationRuntime.unlinkNotification(id);
    return c.json({ status: "ok" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to unlink Telegram chat";
    return c.json({ error: message }, 400);
  }
});

notificationsRouter.post("/:id/telegram/reissue-command-token", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid ID" }, 400);

  const row = getDb().select().from(notifications).where(eq(notifications.id, id)).get();
  if (!row || row.type !== "telegram") {
    return c.json({ error: "Telegram notification not found" }, 404);
  }

  const userId = getActorUserId(c);
  if (!userId) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  try {
    await notificationRuntime.reissueCommandToken(id, userId);
    return c.json({ status: "ok" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to reissue Telegram command token";
    return c.json({ error: message }, 400);
  }
});

// Create notification
notificationsRouter.post("/", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const { name, type, enabled, notifyOn, systemIds } = body;
  const config = body.config as NotificationConfig;
  const sourceNotificationId =
    body.sourceNotificationId === undefined
      ? undefined
      : typeof body.sourceNotificationId === "number" &&
          Number.isInteger(body.sourceNotificationId) &&
          body.sourceNotificationId > 0
        ? body.sourceNotificationId
        : null;

  // Validate name
  if (typeof name !== "string" || !name.trim() || name.length > MAX_NAME_LENGTH) {
    return c.json({ error: "name is required and must be 1-100 characters" }, 400);
  }

  if (sourceNotificationId === null) {
    return c.json({ error: "sourceNotificationId must be a positive integer" }, 400);
  }

  // Validate type
  if (!isValidType(type)) {
    return c.json({ error: `type must be one of: ${VALID_TYPES.join(", ")}` }, 400);
  }

  // Validate config
  const configShapeError = validateConfigShape(config);
  if (configShapeError) {
    return c.json({ error: configShapeError }, 400);
  }

  if (sourceNotificationId !== undefined) {
    const source = getDb().select().from(notifications).where(eq(notifications.id, sourceNotificationId)).get();
    if (!source) {
      return c.json({ error: "sourceNotificationId must reference an existing notification channel" }, 400);
    }
    if (source.type !== type) {
      return c.json({ error: "sourceNotificationId type must match the notification type" }, 400);
    }
  }

  const rawProviderConfigError = validateProviderConfig(type, config);
  if (rawProviderConfigError) {
    const canReuseSourceConfig =
      type === "telegram" &&
      sourceNotificationId !== undefined &&
      containsStoredSentinel(config);
    if (!canReuseSourceConfig) {
      return c.json({ error: rawProviderConfigError }, 400);
    }

    const sourceConfig = parseConfigJson(
      getDb().select({ config: notifications.config }).from(notifications).where(eq(notifications.id, sourceNotificationId)).get()?.config || "{}",
    );
    const effectiveConfig = notificationService.mergeStoredSensitiveConfig(
      type,
      sourceConfig,
      config,
    );
    const mergedProviderConfigError = validateProviderConfig(type, effectiveConfig);
    if (mergedProviderConfigError) {
      return c.json({ error: mergedProviderConfigError }, 400);
    }
  }

  // Validate notifyOn
  if (notifyOn !== undefined) {
    if (!Array.isArray(notifyOn) || !notifyOn.every((e: unknown) => VALID_EVENTS.includes(String(e)))) {
      return c.json({ error: `notifyOn must be an array of: ${VALID_EVENTS.join(", ")}` }, 400);
    }
  }

  // Validate systemIds
  if (systemIds !== undefined && systemIds !== null) {
    if (!Array.isArray(systemIds) || !systemIds.every((id: unknown) => typeof id === "number" && Number.isInteger(id) && id > 0)) {
      return c.json({ error: "systemIds must be null or an array of positive integers" }, 400);
    }
  }

  // Validate enabled
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return c.json({ error: "enabled must be a boolean" }, 400);
  }

  // Validate schedule
  const { schedule } = body;
  if (schedule !== undefined && !isValidSchedule(schedule)) {
    return c.json({ error: "schedule must be null, \"immediate\", or a valid cron expression" }, 400);
  }
  const scheduleId = parseScheduleId(body.scheduleId);
  if (scheduleId === undefined && body.scheduleId !== undefined) {
    return c.json({ error: "scheduleId must be null or a positive integer" }, 400);
  }
  const scheduleIds = parseScheduleIds(body.scheduleIds);
  if (scheduleIds === undefined && body.scheduleIds !== undefined) {
    return c.json({ error: "scheduleIds must be an array of positive integers" }, 400);
  }
  const effectiveScheduleIds =
    scheduleIds ?? (scheduleId === undefined ? undefined : scheduleId === null ? [] : [scheduleId]);
  const scheduleError = validateScheduleIds(effectiveScheduleIds);
  if (scheduleError) return c.json({ error: scheduleError }, 400);

  const id = notificationService.createNotification({
    name: name.trim(),
    type,
    enabled,
    notifyOn,
    systemIds,
    config,
    schedule: schedule ?? null,
    scheduleId,
    scheduleIds: effectiveScheduleIds,
    sourceNotificationId: sourceNotificationId ?? undefined,
  });
  if (effectiveScheduleIds !== undefined) scheduler.restart();

  const created = getDb().select().from(notifications).where(eq(notifications.id, id)).get() || null;
  await notificationRuntime.reconcileNotificationChange(null, created, getActorUserId(c));

  return c.json({ id }, 201);
});

// Update notification
notificationsRouter.put("/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid ID" }, 400);

  const db = getDb();
  const existing = db.select().from(notifications).where(eq(notifications.id, id)).get();
  if (!existing) return c.json({ error: "Not found" }, 404);

  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  // Whitelist allowed fields
  const allowed: Record<string, unknown> = {};

  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > MAX_NAME_LENGTH) {
      return c.json({ error: "name must be 1-100 characters" }, 400);
    }
    allowed.name = body.name.trim();
  }

  if (body.type !== undefined) {
    if (!isValidType(body.type)) {
      return c.json({ error: `type must be one of: ${VALID_TYPES.join(", ")}` }, 400);
    }
    allowed.type = body.type;
  }

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      return c.json({ error: "enabled must be a boolean" }, 400);
    }
    allowed.enabled = body.enabled;
  }

  if (body.notifyOn !== undefined) {
    if (!Array.isArray(body.notifyOn) || !body.notifyOn.every((e: unknown) => VALID_EVENTS.includes(String(e)))) {
      return c.json({ error: `notifyOn must be an array of: ${VALID_EVENTS.join(", ")}` }, 400);
    }
    allowed.notifyOn = body.notifyOn;
  }

  if (body.systemIds !== undefined) {
    if (body.systemIds !== null) {
      if (!Array.isArray(body.systemIds) || !body.systemIds.every((sid: unknown) => typeof sid === "number" && Number.isInteger(sid) && sid > 0)) {
        return c.json({ error: "systemIds must be null or an array of positive integers" }, 400);
      }
    }
    allowed.systemIds = body.systemIds;
  }

  if (body.config !== undefined) {
    const configShapeError = validateConfigShape(body.config);
    if (configShapeError) {
      return c.json({ error: configShapeError }, 400);
    }
    allowed.config = body.config;
  }

  if (body.schedule !== undefined) {
    if (!isValidSchedule(body.schedule)) {
      return c.json({ error: "schedule must be null, \"immediate\", or a valid cron expression" }, 400);
    }
    allowed.schedule = body.schedule;
  }

  if (body.scheduleId !== undefined) {
    const scheduleId = parseScheduleId(body.scheduleId);
    if (scheduleId === undefined) {
      return c.json({ error: "scheduleId must be null or a positive integer" }, 400);
    }
    const scheduleError = validateScheduleIds(scheduleId === null ? [] : [scheduleId]);
    if (scheduleError) return c.json({ error: scheduleError }, 400);
    allowed.scheduleId = scheduleId;
  }

  if (body.scheduleIds !== undefined) {
    const scheduleIds = parseScheduleIds(body.scheduleIds);
    if (scheduleIds === undefined) {
      return c.json({ error: "scheduleIds must be an array of positive integers" }, 400);
    }
    const scheduleError = validateScheduleIds(scheduleIds);
    if (scheduleError) return c.json({ error: scheduleError }, 400);
    allowed.scheduleIds = scheduleIds;
  }

  if (body.type !== undefined || body.config !== undefined) {
    const mergedType = typeof body.type === "string" ? body.type : existing.type;
    const storedConfig =
      mergedType === existing.type
        ? parseConfigJson(existing.config)
        : {};
    const effectiveConfig = notificationService.mergeStoredSensitiveConfig(
      mergedType,
      storedConfig,
      (body.config as NotificationConfig | undefined) ?? {}
    );
    const providerConfigError = validateProviderConfig(
      mergedType,
      effectiveConfig
    );
    if (providerConfigError) {
      return c.json({ error: providerConfigError }, 400);
    }
  }

  const previous = existing;
  const ok = notificationService.updateNotification(id, allowed as any);
  if (!ok) return c.json({ error: "Not found" }, 404);
  if (body.scheduleId !== undefined || body.scheduleIds !== undefined) scheduler.restart();

  const current = getDb().select().from(notifications).where(eq(notifications.id, id)).get() || null;
  await notificationRuntime.reconcileNotificationChange(previous, current, getActorUserId(c));

  return c.json({ ok: true });
});

// Delete notification
notificationsRouter.delete("/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid ID" }, 400);

  const existing = getDb().select().from(notifications).where(eq(notifications.id, id)).get() || null;
  const ok = notificationService.deleteNotification(id);
  if (!ok) return c.json({ error: "Not found" }, 404);
  await notificationRuntime.reconcileNotificationChange(existing, null, getActorUserId(c));
  return c.json({ ok: true });
});

notificationsRouter.post("/:id/reset-update-dedupe", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid ID" }, 400);

  const ok = notificationService.resetNotificationUpdateDedupe(id);
  if (!ok) return c.json({ error: "Not found" }, 404);

  return c.json({ ok: true });
});

// Test notification config inline (no saved notification required)
notificationsRouter.post("/test", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const { type, config, name, existingId } = body;

  if (!isValidType(type)) {
    return c.json({ error: `type must be one of: ${VALID_TYPES.join(", ")}` }, 400);
  }

  const configShapeError = validateConfigShape(config);
  if (configShapeError) {
    return c.json({ error: configShapeError }, 400);
  }

  // Validate name if provided
  if (name !== undefined && (typeof name !== "string" || name.length > MAX_NAME_LENGTH)) {
    return c.json({ error: "name must be a string of 1-100 characters" }, 400);
  }

  let effectiveConfig = config as NotificationConfig;
  if (existingId !== undefined) {
    if (typeof existingId !== "number" || !Number.isInteger(existingId) || existingId <= 0) {
      return c.json({ error: "existingId must be a positive integer" }, 400);
    }

    const existing = getDb()
      .select()
      .from(notifications)
      .where(eq(notifications.id, existingId))
      .get();

    if (!existing) {
      return c.json({ error: "Existing notification not found" }, 404);
    }

    if (existing.type !== type) {
      return c.json({ error: "existingId type does not match the test notification type" }, 400);
    }

    if (existing.type === "mqtt" && existing.enabled !== 1) {
      return c.json({ error: "MQTT notification is disabled" }, 400);
    }

    effectiveConfig = notificationService.mergeStoredSensitiveConfig(
      type,
      parseConfigJson(existing.config),
      config as NotificationConfig
    );
  }

  const providerConfigError = validateProviderConfig(
    type,
    notificationService.sanitizeNotificationConfig(type, effectiveConfig)
  );
  if (providerConfigError) {
    return c.json({ error: providerConfigError }, 400);
  }

  try {
    const result = await notificationService.testNotificationConfig(
      type,
      notificationService.sanitizeNotificationConfig(type, effectiveConfig),
      name
    );
    return c.json(result);
  } catch {
    return c.json({ success: false, error: "Internal error while sending test notification" }, 500);
  }
});

// Test saved notification by ID
notificationsRouter.post("/:id/test", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid ID" }, 400);

  try {
    const result = await notificationService.testNotification(id);
    return c.json(result);
  } catch {
    return c.json({ success: false, error: "Internal error while sending test notification" }, 500);
  }
});

export default notificationsRouter;
