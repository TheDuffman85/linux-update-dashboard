import { asc, eq } from "drizzle-orm";
import { getDb } from "../../db";
import { homeAssistantDevices } from "../../db/schema";
import {
  checkMqttTopic,
  DEFAULT_HOME_ASSISTANT_SETUP,
  DEFAULT_MQTT_PUBLISHING,
  MAX_MQTT_NAME_LENGTH,
  type HomeAssistantSetup,
  type MqttPublishing,
} from "../../../shared/mqtt";
import { getAppName } from "../branding-service";
import { getMqttBroker, MqttInputError } from "./brokers";

export type HomeAssistantDeviceRow = typeof homeAssistantDevices.$inferSelect;
type HomeAssistantValues = Pick<HomeAssistantDeviceRow, "discoveryEnabled" | "name" | "discoveryPrefix">;
type PublishingValues =
  Omit<HomeAssistantDeviceRow, "id" | "brokerId" | "channelName" | "publishedTopics" | keyof HomeAssistantValues>;
export type DeviceValues = PublishingValues & HomeAssistantValues;

/** What is published about the systems, and how Home Assistant shows it, if it was ever set up. */
export function getHomeAssistantDevice(): HomeAssistantDeviceRow | undefined {
  return getDb().select().from(homeAssistantDevices).orderBy(asc(homeAssistantDevices.id)).limit(1).get();
}

/**
 * The device while it is published, with or without Home Assistant. None while MQTT is turned off,
 * and never one that belongs to another broker, which is only there while the setups of an earlier version could not be moved.
 */
export function getEnabledDevice(): HomeAssistantDeviceRow | undefined {
  const device = getHomeAssistantDevice();
  const broker = getMqttBroker();
  return device?.enabled === 1 && broker?.enabled === 1 && device.brokerId === broker.id ? device : undefined;
}

function parseList(stored: string | null): unknown[] | null {
  if (stored === null) return null;
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The systems a device includes; null for all, and none when the stored list is damaged. */
export function getDeviceSystemIds(device: Pick<HomeAssistantDeviceRow, "systemIds">): number[] | null {
  return parseList(device.systemIds)?.filter((id): id is number => Number.isInteger(id)) ?? null;
}

/** The topics that hold a retained message of the device. */
export function getPublishedTopics(device: Pick<HomeAssistantDeviceRow, "publishedTopics">): string[] {
  return parseList(device.publishedTopics)?.filter((topic): topic is string => typeof topic === "string") ?? [];
}

export function savePublishedTopics(id: number, topics: Iterable<string>): void {
  getDb()
    .update(homeAssistantDevices)
    .set({ publishedTopics: JSON.stringify([...topics]) })
    .where(eq(homeAssistantDevices.id, id))
    .run();
}

export function summarizePublishing(row: HomeAssistantDeviceRow): MqttPublishing {
  return {
    enabled: row.enabled === 1,
    baseTopic: row.baseTopic,
    systemIds: getDeviceSystemIds(row),
    publishApp: row.publishApp === 1,
    publishPackages: row.publishPackages === 1,
    publishConnectionDetails: row.publishConnectionDetails === 1,
    commandsEnabled: row.commandsEnabled === 1,
    payloadInstall: row.payloadInstall,
  };
}

export function summarizeHomeAssistant(row: HomeAssistantDeviceRow): HomeAssistantSetup {
  return { enabled: row.discoveryEnabled === 1, name: row.name, discoveryPrefix: row.discoveryPrefix };
}

function readRequiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new MqttInputError(`${label} is required`);
  return value.trim();
}

function readFlag(value: unknown, label: string): number {
  if (typeof value !== "boolean") throw new MqttInputError(`${label} must be a boolean`);
  return value ? 1 : 0;
}

function readTopic(value: unknown, key: string, label: string): string {
  const topic = readRequiredText(value, key);
  const error = checkMqttTopic(topic, label);
  if (error) throw new MqttInputError(error);
  return topic;
}

/** Reads what a request wants to publish. */
export function readPublishingInput(body: Record<string, unknown>): PublishingValues {
  const input = body as Partial<Record<keyof MqttPublishing, unknown>>;
  const { systemIds } = input;
  if (
    systemIds !== null &&
    !(Array.isArray(systemIds) && systemIds.every((id) => Number.isInteger(id) && id > 0))
  ) {
    throw new MqttInputError("publishing.systemIds must be null or an array of positive integers");
  }
  const flag = (
    key: "enabled" | "publishApp" | "publishPackages" | "publishConnectionDetails" | "commandsEnabled",
  ) => readFlag(input[key], `publishing.${key}`);
  return {
    enabled: flag("enabled"),
    baseTopic: readTopic(input.baseTopic, "publishing.baseTopic", "MQTT base topic"),
    systemIds: systemIds === null ? null : JSON.stringify([...new Set(systemIds as number[])]),
    publishApp: flag("publishApp"),
    publishPackages: flag("publishPackages"),
    publishConnectionDetails: flag("publishConnectionDetails"),
    commandsEnabled: flag("commandsEnabled"),
    payloadInstall: readRequiredText(input.payloadInstall, "publishing.payloadInstall"),
  };
}

/** Reads the Home Assistant settings a request describes. */
export function readHomeAssistantInput(body: Record<string, unknown>): HomeAssistantValues {
  const input = body as Partial<Record<keyof HomeAssistantSetup, unknown>>;
  const name = readRequiredText(input.name, "homeAssistant.name");
  if (name.length > MAX_MQTT_NAME_LENGTH) {
    throw new MqttInputError(`homeAssistant.name must be 1-${MAX_MQTT_NAME_LENGTH} characters`);
  }
  return {
    discoveryEnabled: readFlag(input.enabled, "homeAssistant.enabled"),
    name,
    discoveryPrefix: readTopic(input.discoveryPrefix, "homeAssistant.discoveryPrefix", "Home Assistant discovery prefix"),
  };
}

/** Changes the given values, or adds the device the first time. Its ID stays, because it is part of the topics. */
export function saveHomeAssistantDevice(brokerId: number, values: Partial<DeviceValues>): void {
  const existing = getHomeAssistantDevice();
  if (existing) {
    getDb().update(homeAssistantDevices).set(values).where(eq(homeAssistantDevices.id, existing.id)).run();
    return;
  }
  // Only one of the two may be set up; the other one stays off.
  getDb().insert(homeAssistantDevices).values({
    brokerId,
    enabled: 0,
    baseTopic: DEFAULT_MQTT_PUBLISHING.baseTopic,
    payloadInstall: DEFAULT_MQTT_PUBLISHING.payloadInstall,
    name: getAppName(),
    discoveryEnabled: 0,
    discoveryPrefix: DEFAULT_HOME_ASSISTANT_SETUP.discoveryPrefix,
    ...values,
  }).run();
}

export function deleteHomeAssistantDevice(): void {
  getDb().delete(homeAssistantDevices).run();
}
