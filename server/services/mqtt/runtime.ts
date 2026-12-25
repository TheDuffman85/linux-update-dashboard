import { randomUUID } from "crypto";
import type { MqttClient } from "mqtt";
import { eq } from "drizzle-orm";
import { getDb } from "../../db";
import { systems } from "../../db/schema";
import { logger } from "../../logger";
import { getActiveOperation } from "../active-operation-store";
import * as systemService from "../system-service";
import * as updateService from "../update-service";
import { getLoggableAddress, getMqttBroker, isSamePassword, toQos, type MqttBrokerRow } from "./brokers";
import {
  deleteCleanup,
  getActiveOwner,
  getCleanupTopics,
  isExpired,
  listCleanups,
  rememberLeftovers,
  type MqttCleanupRow,
} from "./cleanup";
import {
  CLOSE_TIMEOUT_MS,
  closeMqttClient,
  describeMqttError,
  openMqttClient,
  publishMqtt,
  subscribeMqtt,
  unsubscribeMqtt,
  withTemporaryClient,
} from "./client";
import { setPermanentConnection, withFreeClientId, type BrokerConnection } from "./connections";
import {
  buildEntities,
  getCommandTopic,
  getStatusTopic,
  isMutatingOperation,
  type InstallResult,
} from "./entities";
import {
  getDeviceSystemIds,
  getEnabledDevice,
  getHomeAssistantDevice,
  getPublishedTopics,
  savePublishedTopics,
  type HomeAssistantDeviceRow,
} from "./home-assistant";

// How long to wait before leftovers on a broker that could not be reached are tried again.
const CLEANUP_RETRY_MS = 60 * 60 * 1000;
const CLEANUP_CONNECT_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_GRACE_MS = 500;

/** The permanent connection, on which the systems are published. */
interface Connection extends BrokerConnection {
  /** What the connection was opened with; it has to be opened again when that changes. */
  fingerprint: string;
  statusTopic: string;
  /** Command topic -> system. */
  commands: Map<string, number>;
  subscriptions: Set<string>;
  stopped: boolean;
  running: Promise<void>;
  /** A sync that did not start yet, which covers every change until it does. */
  queued: Promise<void> | null;
}

let current: Connection | undefined;
// System -> how its last installation went. In memory only, to publish it.
const installResults = new Map<number, InstallResult>();
let started = false;
// Counts the times the runtime was stopped: after a restore, the same IDs may be other systems.
let generation = 0;
let changes: Promise<void> = Promise.resolve();
let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
let commandExecutor: (systemId: number) => ReturnType<typeof updateService.applyUpgradeAll> =
  (systemId) => updateService.applyUpgradeAll(systemId);

function connectionFingerprint(broker: MqttBrokerRow, statusTopic: string): string {
  return JSON.stringify([broker, statusTopic]);
}

// --- keeping the broker up to date ---

async function removeRetained(client: MqttClient, topics: string[], qos: 0 | 1): Promise<void> {
  await publishMqtt(client, topics.map((topic) => ({ topic, payload: "", retain: true, qos })));
}

/** Whether everything is still set up as it was, on the broker the connection leads to. */
function isUnchanged({ broker }: Connection, device: HomeAssistantDeviceRow): boolean {
  const now = getHomeAssistantDevice();
  const setup = (row: HomeAssistantDeviceRow) => JSON.stringify({ ...row, publishedTopics: null });
  const brokerNow = getMqttBroker();
  return !!now && setup(now) === setup(device) && brokerNow?.enabled === 1 && brokerNow.url === broker.url;
}

async function syncConnection(connection: Connection): Promise<void> {
  if (connection.stopped || !connection.connected) return;
  const { client, broker, statusTopic } = connection;
  const qos = toQos(broker.qos);
  const device = getEnabledDevice();
  // Otherwise this connection is about to be closed.
  if (!device) return;
  await publishMqtt(client, [{ topic: statusTopic, payload: "online", retain: true, qos }]);

  const entities = await buildEntities({
    device,
    qos,
    statusTopic,
    getInstallResult: (systemId) => installResults.get(systemId),
  });
  // From here to the first message nothing waits, so everything that is published was remembered.
  if (connection.stopped || !isUnchanged(connection, device)) return;

  const messages = entities.flatMap((entity) => entity.messages);
  const topics = messages.map((message) => message.topic);
  if (statusTopic === getStatusTopic(device)) topics.push(statusTopic);
  // Read again: turning it off and on starts a new list.
  const previous = getPublishedTopics(getHomeAssistantDevice() ?? device);
  const outdated = previous.filter((topic) => !topics.includes(topic));
  const isNew = topics.some((topic) => !previous.includes(topic));
  // Remembered before they are published, so that none is forgotten when this is interrupted.
  if (isNew) savePublishedTopics(device.id, [...outdated, ...topics]);

  await removeRetained(client, outdated, qos);
  for (const message of messages) {
    // Each one waits for the broker, and what it says may not be meant to be published any more.
    if (connection.stopped || !isUnchanged(connection, device)) return;
    await publishMqtt(client, [{ ...message, retain: true, qos }]);
  }
  if (connection.stopped || !isUnchanged(connection, device)) return;

  const commandTopics: string[] = [];
  for (const { commandTopic, systemId } of entities) {
    if (!commandTopic || systemId === null) continue;
    connection.commands.set(commandTopic, systemId);
    commandTopics.push(commandTopic);
  }
  const added = commandTopics.filter((topic) => !connection.subscriptions.has(topic));
  await subscribeMqtt(client, added, qos);
  for (const topic of added) connection.subscriptions.add(topic);

  if (outdated.length > 0 && !connection.stopped && isUnchanged(connection, device)) savePublishedTopics(device.id, topics);

  const removed = [...connection.subscriptions].filter((topic) => !commandTopics.includes(topic));
  for (const topic of removed) {
    connection.commands.delete(topic);
    connection.subscriptions.delete(topic);
  }
  await unsubscribeMqtt(client, removed);
}

/** Brings the broker up to date, together with every change until it is its turn. */
function queueSync(connection: Connection): Promise<void> {
  connection.queued ??= connection.running.then(() => {
    connection.queued = null;
    connection.running = syncConnection(connection).catch((error) => {
      if (connection.stopped) return;
      logger.warn("Could not update the MQTT broker", { error: describeMqttError(error) });
    });
    return connection.running;
  });
  return connection.queued;
}

// --- the connection ---

function openConnection(broker: MqttBrokerRow, device: HomeAssistantDeviceRow): void {
  const statusTopic = getStatusTopic(device);
  // The broker may publish the last will at any time from now on.
  savePublishedTopics(device.id, new Set([...getPublishedTopics(device), statusTopic]));

  const client = openMqttClient(broker, {
    // The broker publishes this when the dashboard is gone, so that nothing looks up to date.
    will: { topic: statusTopic, payload: Buffer.from("offline"), retain: true, qos: toQos(broker.qos) },
  });
  const connection: Connection = {
    broker,
    client,
    connected: client.connected,
    error: null,
    fingerprint: connectionFingerprint(broker, statusTopic),
    statusTopic,
    commands: new Map(),
    subscriptions: new Set(),
    stopped: false,
    running: Promise.resolve(),
    queued: null,
  };
  current = connection;
  setPermanentConnection(connection);

  client.on("connect", () => {
    connection.connected = true;
    connection.error = null;
    void queueSync(connection);
    // They may have waited for this broker.
    if (listCleanups().length > 0) void queueChange(applyAndCleanUp);
  });
  client.on("close", () => {
    connection.connected = false;
  });
  client.on("error", (error) => {
    const message = describeMqttError(error);
    // It is tried again every few seconds.
    if (message !== connection.error && !connection.stopped) {
      logger.warn("MQTT connection failed", { error: message });
    }
    connection.error = message;
  });
  client.on("message", (topic, payload, packet) => {
    const systemId = connection.commands.get(topic);
    if (!started || systemId === undefined || connection.stopped || !isCurrentTopic(broker, topic, systemId)) return;
    // A stored command would run again after every reconnect, long after somebody wanted it.
    if (packet?.retain) {
      if (payload.length === 0) return;
      logger.warn("Ignoring an MQTT command that was stored on the broker, and removing it", { systemId });
      removeRetained(client, [topic], toQos(broker.qos)).catch((error) => {
        logger.warn("Could not remove a stored MQTT command", { systemId, error: describeMqttError(error) });
      });
      return;
    }
    void handleInstallCommand(systemId, payload.toString());
  });
  if (client.connected) void queueSync(connection);
}

async function closeConnection(connection: Connection): Promise<void> {
  const { broker, client, statusTopic } = connection;
  connection.stopped = true;
  if (current === connection) {
    current = undefined;
    setPermanentConnection(undefined);
  }
  if (connection.connected) {
    // Closing the connection properly keeps the broker from publishing this itself.
    await publishMqtt(
      client,
      [{ topic: statusTopic, payload: "offline", retain: true, qos: toQos(broker.qos) }],
      CLOSE_TIMEOUT_MS,
    ).catch(() => {});
  }
  await closeMqttClient(client);
}

/**
 * Whether a client is connected to the same broker as the permanent connection, which can have
 * several addresses. Both send a message, and the client waits for them: if only its own arrives,
 * the brokers are different. Null if not even that one does.
 */
async function isSameBroker(connection: Connection, client: MqttClient): Promise<boolean | null> {
  const topic = `${connection.statusTopic}/probe`;
  const token = randomUUID();
  let finish = (_result: boolean | null) => {};
  const result = new Promise<boolean | null>((resolve) => {
    finish = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onMessage = (received: string, payload: Buffer) => {
    if (received !== topic) return;
    if (payload.toString() === `${token}:theirs`) finish(true);
    if (payload.toString() === `${token}:own`) {
      // The other one was sent first, but does not have to arrive first.
      clearTimeout(timer);
      timer = setTimeout(() => finish(false), PROBE_GRACE_MS);
    }
  };
  client.on("message", onMessage);
  try {
    await subscribeMqtt(client, [topic], 1);
    await publishMqtt(connection.client, [{ topic, payload: `${token}:theirs`, qos: 1 }]);
    timer = setTimeout(() => finish(null), PROBE_TIMEOUT_MS);
    await publishMqtt(client, [{ topic, payload: `${token}:own`, qos: 1 }]);
    return await result;
  } finally {
    clearTimeout(timer);
    client.removeListener("message", onMessage);
    // The client may be the one of the permanent connection.
    await unsubscribeMqtt(client, [topic]).catch(() => {});
  }
}

/** Removes what was left on a broker. False if that has to wait. */
async function cleanUp(cleanup: MqttCleanupRow): Promise<boolean> {
  const owner = getActiveOwner(cleanup);
  const connection = owner && current;
  // Without it, nobody knows whether these are the topics that are used now.
  if (owner && !connection?.connected) return false;
  // One that already runs could still publish something from before the change.
  await (current?.queued ?? current?.running);

  const run = async (client: MqttClient): Promise<boolean> => {
    let topics = getCleanupTopics(cleanup);
    if (connection) {
      const same = connection.broker.url === cleanup.url || await isSameBroker(connection, client);
      if (same === null) {
        logger.warn("Could not tell whether old Home Assistant data on an MQTT broker is still used", {
          url: getLoggableAddress(cleanup.url),
        });
        return false;
      }
      if (same) {
        // Home Assistant would forget the entities if they were removed and added again.
        const device = getHomeAssistantDevice();
        const used = new Set(device ? getPublishedTopics(device) : []);
        topics = topics.filter((topic) => !used.has(topic));
      }
    }
    await removeRetained(client, topics, toQos(cleanup.qos));
    // In case it was the same broker after all, everything that is used comes back.
    if (connection) void queueSync(connection);
    return true;
  };

  // The broker may accept the login only with this client ID, which is in use then.
  if (
    current?.connected &&
    current.broker.url === cleanup.url &&
    current.broker.username === cleanup.username &&
    current.broker.clientId === cleanup.clientId &&
    // Another login may not be allowed to remove these topics, and the broker does not say so.
    isSamePassword(current.broker.encryptedPassword, cleanup.encryptedPassword)
  ) {
    return run(current.client);
  }
  let done = false;
  await withTemporaryClient(
    withFreeClientId({
      ...cleanup,
      connectTimeoutMs: Math.min(cleanup.connectTimeoutMs, CLEANUP_CONNECT_TIMEOUT_MS),
    }),
    async (client) => {
      done = await run(client);
    },
  );
  return done;
}

async function applyAndCleanUp(): Promise<void> {
  if (!started) return;
  clearTimeout(cleanupTimer);
  // Only what was there before the settings are applied: until then, a connection
  // that is not wanted any more is open and still publishes its status.
  const cleanups = listCleanups();
  await applySettings();
  const failed = new Set<string>();
  for (const cleanup of cleanups) {
    if (!started) return;
    if (isExpired(cleanup)) {
      logger.warn("Giving up on removing old Home Assistant data from an MQTT broker", { url: getLoggableAddress(cleanup.url) });
      deleteCleanup(cleanup.id);
      continue;
    }
    // Another login may work on the same broker.
    const login = JSON.stringify([cleanup.url, cleanup.username, cleanup.encryptedPassword, cleanup.clientId]);
    if (failed.has(login)) continue;
    try {
      if (await cleanUp(cleanup)) deleteCleanup(cleanup.id);
    } catch (error) {
      failed.add(login);
      logger.warn("Could not remove old Home Assistant data from an MQTT broker yet", {
        url: getLoggableAddress(cleanup.url),
        error: describeMqttError(error),
      });
    }
  }
  if (started && listCleanups().length > 0) {
    cleanupTimer = setTimeout(() => void queueChange(applyAndCleanUp), CLEANUP_RETRY_MS);
    cleanupTimer.unref();
  }
}

async function applySettings(): Promise<void> {
  if (!started) return;
  if (current) {
    const device = getEnabledDevice();
    const broker = getMqttBroker();
    if (!device || !broker || current.fingerprint !== connectionFingerprint(broker, getStatusTopic(device))) {
      await closeConnection(current);
      if (!started) return;
    }
  }
  // Read again, because more may have changed while the connection was closed.
  const device = getEnabledDevice();
  const broker = getMqttBroker();
  if (current) {
    void queueSync(current);
  } else if (device && broker) {
    try {
      openConnection(broker, device);
    } catch (error) {
      logger.warn("Could not open the MQTT connection", { error: describeMqttError(error) });
    }
  }
  // A restored backup may have turned off what is still on the broker.
  if (!device) rememberLeftovers();
}

function queueChange(change: () => Promise<void>): Promise<void> {
  changes = changes.then(change).catch((error) => {
    logger.error("Could not apply the MQTT settings", { error: String(error) });
  });
  return changes;
}

/** Applies changed settings. */
export function requestSync(): void {
  void queueChange(applyAndCleanUp);
}

// --- commands ---

/** Whether a command came to the topic, and the broker, that are used now. */
function isCurrentTopic(broker: MqttBrokerRow, topic: string, systemId: number): boolean {
  const device = getHomeAssistantDevice();
  return !!device && getMqttBroker()?.url === broker.url && getCommandTopic(device, systemId) === topic;
}

/** Why a command is not run, or null. `tell` when the reason is published. */
function refuseInstall(systemId: number): { reason: string; tell?: string } | null {
  const device = getEnabledDevice();
  if (!device) return { reason: "no systems are published" };
  if (device.commandsEnabled !== 1) return { reason: "installing updates is turned off" };
  const systemIds = getDeviceSystemIds(device);
  if (systemIds !== null && !systemIds.includes(systemId)) return { reason: "the system is not published" };
  const system = getDb().select({ readOnly: systems.readOnly }).from(systems).where(eq(systems.id, systemId)).get();
  if (!system || !systemService.isSystemVisible(systemId)) return { reason: "the system is hidden or gone" };
  if (system.readOnly === 1) return { reason: "the system is read-only" };
  const operation = getActiveOperation(systemId)?.type;
  if (isMutatingOperation(operation) || operation === "reboot") {
    return { reason: "the system is busy", tell: "Updates were not installed because the system was busy." };
  }
  return null;
}

async function handleInstallCommand(systemId: number, payload: string): Promise<void> {
  const startedIn = generation;
  const report = (status: InstallResult["status"], message: string | null = null) => {
    if (generation !== startedIn) return;
    installResults.set(systemId, { status, message, at: new Date().toISOString() });
    void syncSystemState();
  };
  try {
    if (payload !== getHomeAssistantDevice()?.payloadInstall) return;
    // The broker may deliver a command twice.
    if (installResults.get(systemId)?.status === "running") return;
    const refusal = refuseInstall(systemId);
    if (refusal) {
      logger.warn("Ignoring an MQTT install command", { systemId, reason: refusal.reason });
      if (refusal.tell) report("rejected", refusal.tell);
      return;
    }

    logger.info("Installing updates for an MQTT command", { systemId });
    report("running");
    const result = await commandExecutor(systemId);
    const status = !result.success ? "failed" : result.warning === true ? "warning" : "success";
    logger[status === "success" ? "info" : "warn"]("Finished an MQTT install command", {
      systemId,
      status,
    });
    report(status, status === "failed" ? "The last installation failed. See the dashboard for details." : null);
  } catch (error) {
    logger.error("An MQTT install command failed", { systemId, error: String(error) });
    report("failed", "The last installation failed. See the dashboard for details.");
  }
}

// --- lifecycle ---

export async function start(): Promise<void> {
  started = true;
  await queueChange(applySettings);
  // Not waited for: a broker that is gone must not hold up the start.
  requestSync();
}

export async function stop(): Promise<void> {
  started = false;
  generation += 1;
  installResults.clear();
  clearTimeout(cleanupTimer);
  await changes;
  if (current) await closeConnection(current);
}

export async function syncSystemState(): Promise<void> {
  if (started && current) await queueSync(current);
}

export const __testing = {
  isMutatingOperation,
  reset() {
    started = false;
    current = undefined;
    setPermanentConnection(undefined);
    installResults.clear();
    changes = Promise.resolve();
    commandExecutor = (systemId) => updateService.applyUpgradeAll(systemId);
  },
  setCommandExecutor(executor: typeof commandExecutor) {
    commandExecutor = executor;
  },
};
