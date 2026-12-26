import { checkMqttTopic } from "../../../shared/mqtt";
import { getMqttBroker } from "../mqtt/brokers";
import { describeMqttError } from "../mqtt/client";
import { publishToBroker } from "../mqtt/connections";
import type { NotificationConfig, NotificationProvider } from "./types";

const SETUP_MOVED_MESSAGE = "The MQTT connection and Home Assistant are set up under Settings → Integrations";
const NOT_MIGRATED_MESSAGE =
  "The MQTT setup of an earlier version could not be moved to Settings yet. Restart the dashboard to try again; its log says why.";
const CONFIG_KEYS = new Set(["topic", "retainEvents"]);

interface MqttConfig {
  topic: string;
  retainEvents: boolean;
}

function readMqttConfig(config: NotificationConfig): MqttConfig {
  return {
    topic: typeof config.topic === "string" ? config.topic.trim() : "",
    retainEvents: config.retainEvents === true,
  };
}

/**
 * Whether a channel still has its broker and Home Assistant setup of an earlier version, or names
 * one of several brokers. The migration changes that on every start, so this is only the case when
 * it failed: nothing may be lost, or go to another broker, until it works.
 */
function isUnmigrated(config: NotificationConfig): boolean {
  return "brokerUrl" in config || "brokerId" in config;
}

/**
 * Why a config sent to the API is refused: it only names a topic. Ignoring a setting would
 * look as if it had worked, for example turning off commands.
 */
export function checkIncomingMqttConfig(config: NotificationConfig): string | null {
  const unsupported = Object.keys(config).find((key) => !CONFIG_KEYS.has(key));
  return unsupported === undefined ? null : `Unsupported mqtt config key: ${unsupported}. ${SETUP_MOVED_MESSAGE}`;
}

export const mqttProvider: NotificationProvider = {
  name: "mqtt",

  sanitizeConfig(config) {
    return isUnmigrated(config) ? config : { ...readMqttConfig(config) };
  },

  maskConfig(config) {
    return { ...readMqttConfig(config) };
  },

  mergeConfig(storedConfig, incomingConfig) {
    // Refused by `validateConfig` then: without its broker, it would go to another one.
    if (isUnmigrated(storedConfig)) return storedConfig;
    return { ...readMqttConfig({ ...readMqttConfig(storedConfig), ...incomingConfig }) };
  },

  prepareConfigForStorage(config) {
    return isUnmigrated(config) ? config : { ...readMqttConfig(config) };
  },

  validateConfig(config) {
    if (isUnmigrated(config)) return NOT_MIGRATED_MESSAGE;
    for (const key of Object.keys(config)) {
      if (!CONFIG_KEYS.has(key)) return `Unsupported mqtt config key: ${key}`;
    }
    return checkMqttTopic(readMqttConfig(config).topic, "MQTT topic");
  },

  isTurnedOff() {
    return getMqttBroker()?.enabled === 0;
  },

  async send(payload, config) {
    const { topic, retainEvents } = readMqttConfig(config);
    try {
      await publishToBroker({
        topic,
        payload: JSON.stringify({
          title: payload.title,
          body: payload.body,
          priority: payload.priority ?? "default",
          tags: payload.tags ?? [],
          event: payload.event,
          channelId: payload.channelId ?? null,
          channelName: payload.channelName ?? null,
          systemIds: payload.systemIds ?? null,
          schedule: payload.schedule ?? null,
        }),
        retain: retainEvents,
      });
      return { success: true };
    } catch (error) {
      return { success: false, error: describeMqttError(error) };
    }
  },
};
