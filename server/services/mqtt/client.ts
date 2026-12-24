import { connect, type IClientOptions, type MqttClient } from "mqtt";
import { decryptBrokerPassword, toQos, type MqttBrokerConnection } from "./brokers";

type ConnectFn = (brokerUrl: string, options: IClientOptions) => MqttClient;

const RECONNECT_PERIOD_MS = 5_000;
// Without a limit, a message to a broker that went away would hold up everything after it.
const REQUEST_TIMEOUT_MS = 10_000;
export const CLOSE_TIMEOUT_MS = 2_000;

let connectFn: ConnectFn = connect;

export interface MqttMessage {
  topic: string;
  payload: string;
  retain?: boolean;
  qos: 0 | 1;
}

export function openMqttClient(broker: MqttBrokerConnection, options: IClientOptions = {}): MqttClient {
  return connectFn(broker.url, {
    username: broker.username || undefined,
    password: decryptBrokerPassword(broker.encryptedPassword),
    clientId: broker.clientId || undefined,
    keepalive: broker.keepaliveSeconds,
    connectTimeout: broker.connectTimeoutMs,
    reconnectPeriod: RECONNECT_PERIOD_MS,
    // Otherwise a broker that refuses once, for example while it starts, is never tried again.
    reconnectOnConnackError: options.reconnectPeriod !== 0,
    clean: true,
    ...options,
  });
}

/** What went wrong with a connection, in a form that helps to fix it. */
export function describeMqttError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // Node reports a host with several addresses as an AggregateError without a message.
  const code = (error as NodeJS.ErrnoException).code;
  return error.message || (typeof code === "string" ? code : "The connection failed");
}

function withTimeout(ms: number, message: string, run: (done: (error?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    run((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

export async function waitForMqttConnect(client: MqttClient, timeoutMs: number): Promise<void> {
  if (client.connected) return;
  let cleanup = () => {};
  try {
    await withTimeout(timeoutMs, "The MQTT broker did not answer in time", (done) => {
      const onConnect = () => done();
      const onError = (error: Error) => done(error);
      const onClose = () => done(new Error("The MQTT broker closed the connection or did not answer"));
      cleanup = () => {
        client.removeListener("connect", onConnect);
        client.removeListener("error", onError);
        client.removeListener("close", onClose);
      };
      client.once("connect", onConnect);
      client.once("error", onError);
      client.once("close", onClose);
    });
  } finally {
    cleanup();
  }
}

export async function publishMqtt(
  client: MqttClient,
  messages: MqttMessage[],
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<void> {
  for (const { topic, payload, retain = false, qos } of messages) {
    await withTimeout(timeoutMs, "The MQTT broker did not confirm a message in time", (done) =>
      client.publish(topic, payload, { retain, qos }, done),
    );
  }
}

export async function subscribeMqtt(client: MqttClient, topics: string[], qos: 0 | 1): Promise<void> {
  if (topics.length === 0) return;
  await withTimeout(REQUEST_TIMEOUT_MS, "The MQTT broker did not confirm a subscription in time", (done) =>
    client.subscribe(topics, { qos }, done),
  );
}

export async function unsubscribeMqtt(client: MqttClient, topics: string[]): Promise<void> {
  if (topics.length === 0) return;
  await withTimeout(REQUEST_TIMEOUT_MS, "The MQTT broker did not confirm unsubscribing in time", (done) =>
    client.unsubscribe(topics, done),
  );
}

/** Signs off, so that the broker does not publish the last will, unless that takes too long. */
export async function closeMqttClient(client: MqttClient): Promise<void> {
  // Something else may still fail while it closes, which must not stop the process.
  client.on("error", () => {});
  const end = (force: boolean) =>
    withTimeout(CLOSE_TIMEOUT_MS, "Closing the MQTT connection took too long", (done) => {
      client.end(force, {}, () => done());
    });
  await end(!client.connected).catch(() => client.stream?.destroy());
}

/** Connects only for `run`, without trying again when that fails. */
export async function withTemporaryClient(
  broker: MqttBrokerConnection,
  run: (client: MqttClient) => Promise<void> = async () => {},
): Promise<void> {
  const client = openMqttClient(broker, { reconnectPeriod: 0 });
  // What is waited for fails as well; without a listener, the error would stop the process.
  client.on("error", () => {});
  try {
    await waitForMqttConnect(client, broker.connectTimeoutMs);
    await run(client);
  } finally {
    await closeMqttClient(client);
  }
}

/** Publishes with a connection of its own. */
export function publishOnce(broker: MqttBrokerConnection, messages: Omit<MqttMessage, "qos">[]): Promise<void> {
  const qos = toQos(broker.qos);
  return withTemporaryClient(broker, (client) => publishMqtt(client, messages.map((message) => ({ ...message, qos }))));
}

export const __testing = {
  setConnectFactory(factory: ConnectFn) {
    connectFn = factory;
  },
  reset() {
    connectFn = connect;
  },
};
