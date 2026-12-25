import { asc, eq, ne } from "drizzle-orm";
import { getDb } from "../../db";
import { homeAssistantDevices, mqttBrokers, notifications, systems } from "../../db/schema";
import { logger } from "../../logger";
import { getEncryptor, looksLikeEncryptedValue } from "../../security";
import {
  DEFAULT_HOME_ASSISTANT_SETUP,
  DEFAULT_MQTT_CONNECTION,
  DEFAULT_MQTT_PUBLISHING,
  MQTT_CONNECT_TIMEOUT_RANGE,
  MQTT_KEEPALIVE_RANGE,
} from "../../../shared/mqtt";
import { getAppName } from "../branding-service";
import { updateNotificationScheduleAssignments } from "../schedule-service";
import {
  getLoggableAddress,
  getMqttBroker,
  isSamePassword,
  saveMqttBroker,
  type MqttBrokerConnection,
  type MqttBrokerRow,
} from "./brokers";
import { rememberLeftovers, rememberTopics } from "./cleanup";
import { getChannelTopics } from "./entities";
import { deleteHomeAssistantDevice, getHomeAssistantDevice, getPublishedTopics } from "./home-assistant";

type NotificationRow = typeof notifications.$inferSelect;
type OldConfig = Record<string, unknown>;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function topicPart(value: unknown, fallback: string): string {
  return text(value).replace(/^\/+|\/+$/g, "") || fallback;
}

function integer(value: unknown, fallback: number, [min, max]: readonly [number, number]): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseJson(raw: string | null): unknown {
  try {
    return JSON.parse(raw ?? "null");
  } catch {
    return undefined;
  }
}

function readConfig(row: NotificationRow): OldConfig {
  const config = parseJson(row.config);
  return config && typeof config === "object" && !Array.isArray(config) ? config as OldConfig : {};
}

/** The config of an MQTT channel from before brokers were set up in Settings, or null. */
function readOldConfig(row: NotificationRow): OldConfig | null {
  const config = readConfig(row);
  return "brokerUrl" in config ? config : null;
}

function listMqttChannels(): NotificationRow[] {
  return getDb().select().from(notifications).where(eq(notifications.type, "mqtt")).orderBy(asc(notifications.id)).all();
}

/** A login inside the URL took precedence over the other one. */
function splitUrl(raw: string): { url: string; username?: string; password?: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { url: raw };
  }
  if (!parsed.username && !parsed.password) return { url: raw };
  const decode = (value: string) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const { username, password } = parsed;
  parsed.username = "";
  parsed.password = "";
  return { url: parsed.toString(), username: decode(username), ...(password ? { password: decode(password) } : {}) };
}

function readBroker(config: OldConfig): MqttBrokerConnection {
  const { url, username, password } = splitUrl(text(config.brokerUrl));
  const stored = password ?? (typeof config.password === "string" ? config.password : "");
  return {
    url,
    username: username ?? (text(config.username) || null),
    encryptedPassword: !stored
      ? null
      // Moved as it is, because this may be before the right encryption key is back.
      : password === undefined && looksLikeEncryptedValue(stored) ? stored : getEncryptor().encrypt(stored),
    clientId: text(config.clientId) || null,
    keepaliveSeconds: integer(config.keepaliveSeconds, DEFAULT_MQTT_CONNECTION.keepaliveSeconds, MQTT_KEEPALIVE_RANGE),
    connectTimeoutMs: integer(config.connectTimeoutMs, DEFAULT_MQTT_CONNECTION.connectTimeoutMs, MQTT_CONNECT_TIMEOUT_RANGE),
    qos: config.qos === 0 ? 0 : 1,
  };
}

interface OldChannel {
  row: NotificationRow;
  config: OldConfig;
  /** Null when it had no address, so that it never worked. */
  broker: MqttBrokerConnection | null;
}

/** Only the protocol and host ignore case: another path or query can lead to another broker. */
function getAddress(url: string): string {
  try {
    const { protocol, hostname, port, pathname, search } = new URL(url);
    return `${protocol}//${hostname.toLowerCase()}:${port}${pathname === "/" ? "" : pathname}${search}`;
  } catch {
    return url;
  }
}

/**
 * Whether both lead to the same broker with the same login: another one may see and do other
 * things there. Null if nobody can tell without the right encryption key.
 */
function compareBrokers(one: MqttBrokerConnection, other: MqttBrokerConnection): boolean | null {
  return getAddress(one.url) === getAddress(other.url) &&
    one.username === other.username &&
    isSamePassword(one.encryptedPassword, other.encryptedPassword);
}

/**
 * Whether what uses `broker` can use `kept` instead. Fails if nobody can tell, so that everything
 * stays as it is until the right encryption key is back: what is turned off now would stay off.
 */
function isKeptBroker(broker?: MqttBrokerConnection | null, kept?: MqttBrokerConnection | null): boolean {
  if (!broker || !kept) return false;
  const same = compareBrokers(broker, kept);
  if (same === null) {
    throw new Error(
      `The encryption key does not open the passwords for ${getLoggableAddress(broker.url)}, so nobody can tell whether ` +
      "they are the same. Restore the key, or delete the notifications with an outdated password.",
    );
  }
  return same;
}

/** What `chosen` takes over from the others that lead to the same broker, which it replaces. */
function mergeConnections(
  chosen: MqttBrokerConnection,
  all: MqttBrokerConnection[],
): Pick<MqttBrokerConnection, "clientId" | "qos"> {
  const same = all.filter((broker) => compareBrokers(broker, chosen));
  return {
    clientId: chosen.clientId ?? same.find((broker) => broker.clientId)?.clientId ?? null,
    qos: Math.max(chosen.qos, ...same.map((broker) => broker.qos)),
  };
}

function warnTurnedOff(row: NotificationRow, broker?: MqttBrokerConnection): void {
  logger.warn("Only one MQTT connection is supported, so a notification with another broker or login was turned off", {
    notification: row.name,
    url: broker ? getLoggableAddress(broker.url) : null,
  });
}

function warnLeftOut(name: string): void {
  logger.warn("Only one Home Assistant setup is supported, so another one was left out", {
    leftOut: name,
  });
}

/**
 * Chooses the one broker that is kept, and saves it: the one that is already set up, or else the
 * one of Home Assistant, or else of the first channel that is turned on.
 */
function saveBroker(channels: OldChannel[]): MqttBrokerRow | null {
  const existing = getMqttBroker();
  if (existing) return existing;
  const usable = channels.filter((channel) => channel.broker);
  const isOn = ({ row }: OldChannel) => row.enabled === 1;
  const isHomeAssistant = ({ config }: OldChannel) => config.homeAssistantEnabled === true;
  const chosen = (
    usable.find((channel) => isOn(channel) && isHomeAssistant(channel)) ??
    usable.find(isOn) ??
    usable.find(isHomeAssistant) ??
    usable[0]
  )?.broker;
  if (!chosen) return null;
  return saveMqttBroker({ ...chosen, ...mergeConnections(chosen, usable.flatMap(({ broker }) => broker ?? [])) });
}

/**
 * Moves the Home Assistant setup of a channel. There is only one now: the first that is turned
 * on, or else the first. What another one left on its broker is removed. `kept` is null for one on
 * a broker that is not kept.
 */
function moveHomeAssistant(
  row: NotificationRow,
  config: OldConfig,
  broker: MqttBrokerConnection,
  kept: MqttBrokerRow | null,
): void {
  const events = parseJson(row.notifyOn);
  const notifyOn: unknown[] = Array.isArray(events) ? events : [];
  const systemIds = parseJson(row.systemIds);
  // The events of the channel also chose what Home Assistant showed.
  const showsSystems = notifyOn.includes("updates") || notifyOn.includes("unreachable");
  const values = {
    // Before devices had a name, they were called like their channel.
    name: "deviceName" in config ? text(config.deviceName) || getAppName() : row.name,
    channelName: row.name,
    enabled: row.enabled,
    discoveryEnabled: row.enabled,
    discoveryPrefix: topicPart(config.discoveryPrefix, DEFAULT_HOME_ASSISTANT_SETUP.discoveryPrefix),
    baseTopic: topicPart(config.baseTopic, DEFAULT_MQTT_PUBLISHING.baseTopic),
    publishApp: config.publishAppEntity !== false && notifyOn.includes("appUpdates") ? 1 : 0,
    systemIds: !showsSystems ? "[]" : Array.isArray(systemIds) ? JSON.stringify(systemIds) : null,
    // Automations may use what was always published.
    publishPackages: 1,
    publishConnectionDetails: 1,
    commandsEnabled: config.commandsEnabled === true ? 1 : 0,
    payloadInstall: text(config.payloadInstall) || DEFAULT_MQTT_PUBLISHING.payloadInstall,
  };
  // Already on the broker, and nobody knows that otherwise if it changes before the first
  // connection. The earlier version removed a channel that was turned off.
  const publishedTopics = row.enabled === 1
    ? getChannelTopics(
        { id: row.id, ...values },
        getDb().select({ id: systems.id }).from(systems).all()
          .map((system) => system.id)
          .filter((id) => !Array.isArray(systemIds) || systemIds.includes(id)),
      )
    : [];
  const existing = getHomeAssistantDevice();
  if (!kept || (existing && (existing.enabled === 1 || row.enabled !== 1))) {
    rememberTopics(row.id, publishedTopics, broker);
    warnLeftOut(row.name);
    return;
  }
  if (existing) {
    rememberLeftovers();
    deleteHomeAssistantDevice();
  }
  getDb().insert(homeAssistantDevices)
    .values({ id: row.id, brokerId: kept.id, ...values, publishedTopics: publishedTopics.length > 0 ? JSON.stringify(publishedTopics) : null })
    .run();
}

/**
 * Reduces the setups of a version that already had them in Settings, but several of each: every
 * notification and Home Assistant device chose one of the brokers. What is kept follows the same
 * rules as for the older setups below. Returns how many notifications were changed.
 */
function keepOneSetup(): number {
  const db = getDb();
  const brokers = db.select().from(mqttBrokers).orderBy(asc(mqttBrokers.id)).all();
  const devices = db.select().from(homeAssistantDevices).orderBy(asc(homeAssistantDevices.id)).all();
  const channels = listMqttChannels().flatMap((row) => {
    const config = readConfig(row);
    // With several brokers, nobody knows which one a channel used that does not name it.
    const isOutdated = "brokerId" in config || (brokers.length > 1 && !("brokerUrl" in config));
    return isOutdated ? [{ row, config, broker: brokers.find(({ id }) => id === config.brokerId) }] : [];
  });
  if (channels.length === 0 && brokers.length <= 1 && devices.length <= 1) return 0;

  const isOn = ({ enabled }: { enabled: number }) => enabled === 1;
  const brokerOf = (device?: { brokerId: number }) => brokers.find(({ id }) => id === device?.brokerId);
  const usable = channels.filter(({ broker }) => broker);
  const kept =
    brokerOf(devices.find(isOn)) ??
    usable.find(({ row }) => isOn(row))?.broker ??
    brokerOf(devices[0]) ??
    usable[0]?.broker ??
    brokers[0];

  const candidates = devices.filter((device) => isKeptBroker(brokerOf(device), kept));
  const keptDevice = candidates.find(isOn) ?? candidates[0];
  for (const device of devices) {
    if (device === keptDevice) {
      db.update(homeAssistantDevices).set({ brokerId: kept.id }).where(eq(homeAssistantDevices.id, device.id)).run();
      continue;
    }
    const broker = brokerOf(device);
    if (broker) {
      const { id: _id, enabled: _enabled, ...connection } = broker;
      rememberTopics(device.id, getPublishedTopics(device), connection);
    }
    db.delete(homeAssistantDevices).where(eq(homeAssistantDevices.id, device.id)).run();
    warnLeftOut(device.name);
  }

  for (const { row, config, broker } of channels) {
    const staysOn = isOn(row) && isKeptBroker(broker, kept);
    // Without a broker, it never worked.
    if (isOn(row) && !staysOn && config.brokerId !== null) warnTurnedOff(row, broker);
    db.update(notifications)
      .set({
        config: JSON.stringify({ topic: text(config.topic), retainEvents: config.retainEvents === true }),
        enabled: staysOn ? 1 : 0,
      })
      .where(eq(notifications.id, row.id))
      .run();
  }

  if (kept) {
    db.update(mqttBrokers).set(mergeConnections(kept, brokers)).where(eq(mqttBrokers.id, kept.id)).run();
    db.delete(mqttBrokers).where(ne(mqttBrokers.id, kept.id)).run();
  }
  return channels.length;
}

/**
 * Moves MQTT setups from before the connection and Home Assistant were set up in Settings. Each
 * notification channel had its own broker and could have a Home Assistant setup as well.
 * Everything keeps working, and nothing changes in Home Assistant, unless there were
 * several brokers or Home Assistant setups:
 *
 * - one broker is kept, and channels on another one, or with another login, are turned off;
 * - the Home Assistant setup keeps the ID of its channel, which is part of the topics and
 *   entity IDs;
 * - channels that published events keep doing that. Those that were only there for Home
 *   Assistant are gone.
 *
 * It looks at the data instead of a flag, because restoring a backup can bring old channels
 * back, and does nothing when there are none.
 */
export function migrateMqttSetups(): void {
  try {
    moveMqttSetups();
  } catch (error) {
    // The channels keep everything, so it is tried again on the next start.
    logger.error("Could not move the MQTT connection to Settings", { error: String(error) });
  }
}

function moveMqttSetups(): void {
  let moved = 0;

  getDb().transaction((tx) => {
    moved = keepOneSetup();
    const channels = listMqttChannels().flatMap((row): OldChannel[] => {
      const config = readOldConfig(row);
      return config ? [{ row, config, broker: text(config.brokerUrl) ? readBroker(config) : null }] : [];
    });
    if (channels.length === 0) return;
    moved += channels.length;
    const kept = saveBroker(channels);

    for (const channel of channels) {
      const { row, config, broker } = channel;
      const isHomeAssistant = !!broker && config.homeAssistantEnabled === true;
      // For one that is off anyway, an outdated password does not matter.
      const isKept = (isHomeAssistant || row.enabled === 1) && isKeptBroker(broker, kept);
      if (isHomeAssistant) moveHomeAssistant(row, config, broker, isKept ? kept : null);

      const publishesEvents = config.publishEvents !== false;
      if (isHomeAssistant && !publishesEvents) {
        updateNotificationScheduleAssignments(row.id, []);
        tx.delete(notifications).where(eq(notifications.id, row.id)).run();
        continue;
      }
      if (broker && !isKept && publishesEvents && row.enabled === 1) {
        warnTurnedOff(row, broker);
      }
      tx.update(notifications)
        .set({
          config: JSON.stringify({ topic: text(config.topic), retainEvents: config.retainEvents === true }),
          // It must not start to publish, or publish somewhere else.
          ...(publishesEvents && isKept ? {} : { enabled: 0 }),
        })
        .where(eq(notifications.id, row.id))
        .run();
    }
  });

  if (moved > 0) logger.info("Moved the MQTT connection to Settings", { channels: moved });
}
