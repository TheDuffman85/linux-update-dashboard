import { asc, eq } from "drizzle-orm";
import { getDb } from "../../db";
import { mqttCleanups } from "../../db/schema";
import { getMqttBroker, type MqttBrokerConnection } from "./brokers";
import {
  getEnabledDevice,
  getHomeAssistantDevice,
  getPublishedTopics,
  savePublishedTopics,
  type HomeAssistantDeviceRow,
} from "./home-assistant";

export type MqttCleanupRow = typeof mqttCleanups.$inferSelect;

// A broker that is gone for good must not be asked forever.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Remembers topics to remove from a broker. This keeps its own copy of the connection, because
 * the broker may be changed or deleted before it can be reached.
 */
export function rememberTopics(deviceId: number, topics: string[], connection: MqttBrokerConnection): void {
  if (topics.length === 0) return;
  getDb().insert(mqttCleanups).values({
    ...connection,
    deviceId,
    topics: JSON.stringify(topics),
    createdAt: new Date().toISOString(),
  }).run();
}

/** Remembers what is on the broker now, before nothing is published any more, or on another one. */
export function rememberLeftovers(): void {
  const device = getHomeAssistantDevice();
  const broker = getMqttBroker();
  if (!device || device.brokerId !== broker?.id) return;
  const { id: _id, enabled: _enabled, ...connection } = broker;
  rememberTopics(device.id, getPublishedTopics(device), connection);
  savePublishedTopics(device.id, []);
}

export function listCleanups(): MqttCleanupRow[] {
  return getDb().select().from(mqttCleanups).orderBy(asc(mqttCleanups.id)).all();
}

export function deleteCleanup(id: number): void {
  getDb().delete(mqttCleanups).where(eq(mqttCleanups.id, id)).run();
}

export function isExpired(cleanup: MqttCleanupRow): boolean {
  return !(Date.now() - Date.parse(cleanup.createdAt) < MAX_AGE_MS);
}

export function getCleanupTopics(cleanup: MqttCleanupRow): string[] {
  return getPublishedTopics({ publishedTopics: cleanup.topics });
}

/** The device the topics belong to, if it is still published, on any broker. */
export function getActiveOwner(cleanup: MqttCleanupRow): HomeAssistantDeviceRow | undefined {
  const device = getEnabledDevice();
  return device?.id === cleanup.deviceId ? device : undefined;
}
