/** MQTT and Home Assistant types and checks shared by the server and the client. */

/**
 * "idle" while it is turned off or no systems are published, as notifications connect when they are sent, and until a
 * changed connection is opened.
 */
export type MqttConnectionStatus = "connected" | "disconnected" | "idle";

export interface MqttConnection {
  /** Turned off, the broker is not used at all, but everything stays set up. */
  enabled: boolean;
  url: string;
  username: string;
  passwordStored: boolean;
  clientId: string;
  keepaliveSeconds: number;
  connectTimeoutMs: number;
  qos: 0 | 1;
  status: MqttConnectionStatus;
  /** Why the dashboard is not connected, if it is known. */
  error: string | null;
}

/** What the dashboard publishes about its systems, and what may be done with them through the broker. */
export interface MqttPublishing {
  enabled: boolean;
  /** What all topics start with. */
  baseTopic: string;
  /** The systems that are published; null for all. */
  systemIds: number[] | null;
  /** Whether updates of the dashboard itself are published as well. */
  publishApp: boolean;
  publishPackages: boolean;
  publishConnectionDetails: boolean;
  /** Whether updates of these systems can be installed. Read-only systems are left out. */
  commandsEnabled: boolean;
  /** The message that installs updates. */
  payloadInstall: string;
}

/** Makes Home Assistant add what is published by itself. */
export interface HomeAssistantSetup {
  enabled: boolean;
  /** What Home Assistant calls the device with all the entities. */
  name: string;
  discoveryPrefix: string;
}

export interface MqttSettings {
  /** The one connection of this dashboard. Null until it is set up. */
  connection: MqttConnection | null;
  /** Null until it is set up. `commandTopic` is where to send commands, with `<ID>` for the ID of the system. */
  publishing: (MqttPublishing & { commandTopic: string }) | null;
  /** Null until it is set up. */
  homeAssistant: HomeAssistantSetup | null;
}

export interface MqttConnectionInput {
  url: string;
  username: string;
  /** Left out to keep the stored password; empty for none. */
  password?: string;
  clientId: string;
  keepaliveSeconds: number;
  connectTimeoutMs: number;
  qos: 0 | 1;
}

export const MQTT_KEEPALIVE_RANGE = [1, 3600] as const;
export const MQTT_CONNECT_TIMEOUT_RANGE = [1000, 120_000] as const;
export const MAX_MQTT_NAME_LENGTH = 100;

export const DEFAULT_MQTT_CONNECTION: MqttConnectionInput = {
  url: "",
  username: "",
  clientId: "",
  keepaliveSeconds: 60,
  connectTimeoutMs: 10_000,
  qos: 1,
};

export const DEFAULT_MQTT_PUBLISHING: MqttPublishing = {
  enabled: false,
  baseTopic: "ludash",
  systemIds: null,
  publishApp: true,
  publishPackages: true,
  publishConnectionDetails: false,
  commandsEnabled: false,
  payloadInstall: "install",
};

export const DEFAULT_HOME_ASSISTANT_SETUP: Omit<HomeAssistantSetup, "name"> = {
  enabled: false,
  discoveryPrefix: "homeassistant",
};

const BROKER_PROTOCOLS = new Set(["mqtt:", "mqtts:", "ws:", "wss:"]);

export function checkMqttBrokerUrl(url: string): string | null {
  if (!url.trim()) return "MQTT broker URL is required";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "Invalid MQTT broker URL";
  }
  if (!BROKER_PROTOCOLS.has(parsed.protocol)) {
    return "MQTT broker URL must use mqtt://, mqtts://, ws://, or wss://";
  }
  if (!parsed.hostname) return "MQTT broker URL must include a hostname";
  // It is shown in Settings, and a login in it would replace the one entered there.
  if (parsed.username || parsed.password) return "MQTT broker URL must not contain a login";
  return null;
}

/** Checks a topic that the dashboard publishes to, or the start of one. */
export function checkMqttTopic(topic: string, label: string): string | null {
  if (!topic.trim()) return `${label} is required`;
  if (topic.includes("#") || topic.includes("+")) return `${label} must not contain MQTT wildcards`;
  if (topic.startsWith("/") || topic.endsWith("/")) return `${label} must not start or end with a slash`;
  if (topic.includes("//")) return `${label} must not contain empty topic levels`;
  return null;
}
