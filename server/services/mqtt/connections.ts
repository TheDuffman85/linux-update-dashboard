import type { MqttClient } from "mqtt";
import { getMqttBroker, toQos, type MqttBrokerConnection, type MqttBrokerRow } from "./brokers";
import { publishMqtt, waitForMqttConnect, withTemporaryClient, type MqttMessage } from "./client";

/** The permanent connection, which is open while systems are published. */
export interface BrokerConnection {
  broker: MqttBrokerRow;
  client: MqttClient;
  connected: boolean;
  /** Why it is not connected, if it is known. */
  error: string | null;
}

// Kept apart from the runtime that opens it, because notifications use it too, and the runtime
// depends on what sends notifications.
let permanent: BrokerConnection | undefined;

export function setPermanentConnection(connection: BrokerConnection | undefined): void {
  permanent = connection;
}

export function getPermanentConnection(): BrokerConnection | undefined {
  return permanent;
}

/**
 * For a second connection next to the permanent one: a broker would disconnect the one that
 * already uses the client ID.
 */
export function withFreeClientId<T extends MqttBrokerConnection>(broker: T): T {
  const taken = !!broker.clientId && permanent?.broker.clientId === broker.clientId;
  return taken ? { ...broker, clientId: `${broker.clientId}-2` } : broker;
}

/** The permanent connection that already uses exactly these settings, if it works. */
export function findWorkingConnection(broker: MqttBrokerConnection): BrokerConnection | undefined {
  const connection = permanent;
  if (!connection?.connected) return undefined;
  const same = (Object.keys(broker) as Array<keyof MqttBrokerConnection>)
    .every((key) => broker[key] === connection.broker[key]);
  return same ? connection : undefined;
}

/** The broker to publish to. Throws if there is none, or MQTT is turned off. */
function requireBroker(): MqttBrokerRow {
  const broker = getMqttBroker();
  if (!broker) throw new Error("MQTT is not set up. Do that under Settings → Integrations.");
  if (broker.enabled !== 1) throw new Error("MQTT is turned off. Turn it on under Settings → Integrations.");
  return broker;
}

/**
 * Publishes through the permanent connection when there is one: a broker disconnects the first
 * of two clients with the same client ID.
 */
export async function publishToBroker(message: Omit<MqttMessage, "qos">): Promise<void> {
  const broker = requireBroker();
  const connection = permanent;
  // Until a changed address is applied, the connection still leads to the previous broker.
  if (!connection || connection.broker.url !== broker.url) {
    return withTemporaryClient(broker, async (client) => {
      // It may have been turned off or removed while this connected.
      requireBroker();
      await publishMqtt(client, [{ ...message, qos: toQos(broker.qos) }]);
    });
  }
  if (!connection.connected) {
    const isReplaced = () => permanent !== connection || getMqttBroker()?.url !== broker.url;
    try {
      await waitForMqttConnect(connection.client, connection.broker.connectTimeoutMs);
    } catch (error) {
      if (!isReplaced()) throw error;
    }
    if (isReplaced()) return publishToBroker(message);
    requireBroker();
  }
  await publishMqtt(connection.client, [{ ...message, qos: toQos(connection.broker.qos) }]);
}
