import { asc, eq } from "drizzle-orm";
import { getDb } from "../../db";
import { mqttBrokers } from "../../db/schema";
import { getEncryptor, looksLikeEncryptedValue } from "../../security";
import {
  checkMqttBrokerUrl,
  MQTT_CONNECT_TIMEOUT_RANGE,
  MQTT_KEEPALIVE_RANGE,
  type MqttConnectionInput,
} from "../../../shared/mqtt";

export type MqttBrokerRow = typeof mqttBrokers.$inferSelect;
/** What connecting takes; a broker that is only tested has no ID yet. */
export type MqttBrokerConnection = Omit<MqttBrokerRow, "id" | "enabled">;

/** The one broker that notifications and Home Assistant use, if it was set up. */
export function getMqttBroker(): MqttBrokerRow | undefined {
  return getDb().select().from(mqttBrokers).orderBy(asc(mqttBrokers.id)).limit(1).get();
}

function readText(value: unknown, label: string): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new MqttInputError(`${label} must be a string`);
  return value.trim();
}

function readInteger(value: unknown, label: string, [min, max]: readonly [number, number]): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new MqttInputError(`${label} must be a number from ${min} to ${max}`);
  }
  return value;
}

/** A request with settings that cannot be saved; the message says why. */
export class MqttInputError extends Error {}

/** Reads the broker a request describes, with the password of `existing` when it names none. */
export function readBrokerInput(body: Record<string, unknown>, existing?: MqttBrokerRow): MqttBrokerConnection {
  const input = body as Partial<Record<keyof MqttConnectionInput, unknown>>;
  const url = readText(input.url, "url");
  const urlError = checkMqttBrokerUrl(url);
  if (urlError) throw new MqttInputError(urlError);
  if (input.password !== undefined && typeof input.password !== "string") {
    throw new MqttInputError("password must be a string");
  }
  if (input.qos !== 0 && input.qos !== 1) throw new MqttInputError("qos must be 0 or 1");
  return {
    url,
    username: readText(input.username, "username") || null,
    encryptedPassword: input.password === undefined
      ? existing?.encryptedPassword ?? null
      : input.password ? getEncryptor().encrypt(input.password) : null,
    clientId: readText(input.clientId, "clientId") || null,
    keepaliveSeconds: readInteger(input.keepaliveSeconds, "keepaliveSeconds", MQTT_KEEPALIVE_RANGE),
    connectTimeoutMs: readInteger(input.connectTimeoutMs, "connectTimeoutMs", MQTT_CONNECT_TIMEOUT_RANGE),
    qos: input.qos,
  };
}

/** Changes the broker, or adds it the first time. Whether it is turned on stays as it is. */
export function saveMqttBroker(values: MqttBrokerConnection): MqttBrokerRow {
  const existing = getMqttBroker();
  return existing
    ? getDb().update(mqttBrokers).set(values).where(eq(mqttBrokers.id, existing.id)).returning().get()
    : getDb().insert(mqttBrokers).values(values).returning().get();
}

export function setMqttBrokerEnabled(enabled: boolean): void {
  getDb().update(mqttBrokers).set({ enabled: enabled ? 1 : 0 }).run();
}

export function deleteMqttBroker(): void {
  getDb().delete(mqttBrokers).run();
}

/** The address of a broker for the log, without a path, query or login, which can hold secrets. */
export function getLoggableAddress(url: string): string | null {
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}`;
  } catch {
    return null;
  }
}

/** Null if this instance's key does not open it. */
function openPassword(stored: string): string | null {
  if (!looksLikeEncryptedValue(stored)) return stored;
  try {
    return getEncryptor().decrypt(stored);
  } catch {
    return null;
  }
}

/** The password to connect with. A value that this instance's key does not open is used as it is. */
export function decryptBrokerPassword(stored: string | null): string | undefined {
  return stored ? openPassword(stored) ?? stored : undefined;
}

/**
 * Whether two stored passwords are the same, although each was encrypted on its own. Null if
 * nobody can tell, because this instance's key does not open them.
 */
export function isSamePassword(one: string | null, other: string | null): boolean | null {
  if (!one || !other) return !one && !other;
  if (one === other) return true;
  const [first, second] = [openPassword(one), openPassword(other)];
  return first === null || second === null ? null : first === second;
}

export function toQos(value: number): 0 | 1 {
  return value === 0 ? 0 : 1;
}
