import { Hono, type Context } from "hono";
import type { SessionData } from "../auth/session";
import { getDb } from "../db";
import { logger } from "../logger";
import type { MqttConnection, MqttSettings } from "../../shared/mqtt";
import {
  deleteMqttBroker,
  getMqttBroker,
  MqttInputError,
  readBrokerInput,
  saveMqttBroker,
  setMqttBrokerEnabled,
  toQos,
  type MqttBrokerRow,
} from "../services/mqtt/brokers";
import { describeMqttError, withTemporaryClient } from "../services/mqtt/client";
import { rememberLeftovers } from "../services/mqtt/cleanup";
import {
  findWorkingConnection,
  getPermanentConnection,
  withFreeClientId,
  type BrokerConnection,
} from "../services/mqtt/connections";
import {
  deleteHomeAssistantDevice,
  getEnabledDevice,
  getHomeAssistantDevice,
  readHomeAssistantInput,
  readPublishingInput,
  saveHomeAssistantDevice,
  summarizeHomeAssistant,
  summarizePublishing,
  type DeviceValues,
} from "../services/mqtt/home-assistant";
import { getCommandTopic } from "../services/mqtt/entities";
import { requestSync } from "../services/mqtt/runtime";
import { asObject } from "../utils/request-input";

type AuthEnv = {
  Variables: {
    user: SessionData;
  };
};

// Only administrators get here: the auth middleware keeps read-only users and API tokens out.
const mqttRouter = new Hono<AuthEnv>();

/** The permanent connection, unless it is about to be closed because the settings were changed. */
function getCurrentConnection(broker: MqttBrokerRow): BrokerConnection | undefined {
  const connection = getPermanentConnection();
  return getEnabledDevice() && JSON.stringify(connection?.broker) === JSON.stringify(broker) ? connection : undefined;
}

function summarizeBroker(broker: MqttBrokerRow): MqttConnection {
  const connection = getCurrentConnection(broker);
  return {
    enabled: broker.enabled === 1,
    url: broker.url,
    username: broker.username ?? "",
    passwordStored: !!broker.encryptedPassword,
    clientId: broker.clientId ?? "",
    keepaliveSeconds: broker.keepaliveSeconds,
    connectTimeoutMs: broker.connectTimeoutMs,
    qos: toQos(broker.qos),
    status: !connection ? "idle" : connection.connected ? "connected" : "disconnected",
    error: connection && !connection.connected ? connection.error : null,
  };
}

function describeSettings(): MqttSettings {
  const broker = getMqttBroker();
  const device = getHomeAssistantDevice();
  return {
    connection: broker ? summarizeBroker(broker) : null,
    publishing: device ? { ...summarizePublishing(device), commandTopic: getCommandTopic(device, "<ID>") } : null,
    homeAssistant: device ? summarizeHomeAssistant(device) : null,
  };
}

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) throw new MqttInputError("Invalid request body");
  return body;
}

mqttRouter.onError((error, c) => {
  if (error instanceof MqttInputError) return c.json({ error: error.message }, 400);
  throw error;
});

mqttRouter.get("/", (c) => c.json(describeSettings()));

// Tries a connection before it is saved. Without a password, it uses the stored one.
mqttRouter.post("/test", async (c) => {
  const broker = readBrokerInput(await readBody(c), getMqttBroker());
  try {
    if (!findWorkingConnection(broker)) await withTemporaryClient(withFreeClientId(broker));
    return c.json({ success: true });
  } catch (error) {
    return c.json({ success: false, error: describeMqttError(error) });
  }
});

// A password that is left out stays as it is; an empty one removes it. Without `publishing` or
// `homeAssistant`, those settings stay as they are.
mqttRouter.put("/", async (c) => {
  const body = await readBody(c);
  const connection = asObject(body.connection);
  if (!connection) throw new MqttInputError("connection is required");
  const readPart = <T>(key: "publishing" | "homeAssistant", read: (part: Record<string, unknown>) => T) => {
    if (body[key] === undefined) return undefined;
    const part = asObject(body[key]);
    if (!part) throw new MqttInputError(`${key} must be an object`);
    return read(part);
  };

  const broker = readBrokerInput(connection, getMqttBroker());
  const changes: Partial<DeviceValues> = {
    ...readPart("publishing", readPublishingInput),
    ...readPart("homeAssistant", readHomeAssistantInput),
  };
  const after = { ...getHomeAssistantDevice(), ...changes };
  if (after.discoveryEnabled === 1 && after.enabled !== 1) {
    throw new MqttInputError("Home Assistant needs publishing to be turned on");
  }
  getDb().transaction(() => {
    if (getMqttBroker()?.url !== broker.url || after.enabled !== 1) rememberLeftovers();
    const { id } = saveMqttBroker(broker);
    if (Object.keys(changes).length > 0) saveHomeAssistantDevice(id, changes);
  });
  requestSync();
  logger.info("MQTT settings changed", {
    actor: c.get("user").username,
    publishing: after.enabled === 1,
    commandsEnabled: after.enabled === 1 && after.commandsEnabled === 1,
    homeAssistant: after.discoveryEnabled === 1,
  });
  return c.json(describeSettings());
});

// Turns MQTT off without losing its settings, and on again.
mqttRouter.patch("/", async (c) => {
  const { enabled } = await readBody(c);
  if (typeof enabled !== "boolean") throw new MqttInputError("enabled must be a boolean");
  if (!getMqttBroker()) throw new MqttInputError("MQTT is not set up");
  getDb().transaction(() => {
    if (!enabled) rememberLeftovers();
    setMqttBrokerEnabled(enabled);
  });
  requestSync();
  logger.info("MQTT settings changed", { actor: c.get("user").username, enabled });
  return c.json(describeSettings());
});

mqttRouter.delete("/", (c) => {
  getDb().transaction(() => {
    rememberLeftovers();
    deleteHomeAssistantDevice();
    deleteMqttBroker();
  });
  requestSync();
  logger.info("MQTT connection removed", { actor: c.get("user").username });
  return c.json(describeSettings());
});

export default mqttRouter;
