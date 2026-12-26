import { createRequire } from "node:module";
import net from "node:net";

// The packet format comes with the MQTT client, which only its own files can import.
const require = createRequire(import.meta.url);
const mqttPacket = createRequire(require.resolve("mqtt"))("mqtt-packet");

interface Packet {
  cmd: string;
  topic: string;
  payload: Buffer;
  retain: boolean;
  qos: number;
  messageId?: number;
  clientId?: string;
  username?: string;
  password?: Buffer;
  will?: Packet;
  subscriptions: Array<{ topic: string }>;
  unsubscriptions: string[];
}

interface Client {
  socket: net.Socket;
  id: string;
  topics: Set<string>;
  will: Packet | undefined;
}

/** A small MQTT 3.1.1 broker for tests: retained messages, last wills and one client per client ID. */
export async function startMqttBroker(options: { password?: string; clientId?: string } = {}) {
  const retained = new Map<string, string>();
  const published: Array<{ topic: string; payload: string; retain: boolean; clientId: string }> = [];
  const clients = new Set<Client>();
  /** Topics nobody may subscribe to. */
  const denied = new Set<string>();
  /** Topics whose messages get lost. */
  const muted = new Set<string>();
  let refusing = false;
  let connections = 0;
  let port = 0;

  const deliver = (message: { topic: string; payload: string; retain: boolean }) => {
    if (message.retain) {
      if (message.payload) retained.set(message.topic, message.payload);
      else retained.delete(message.topic);
    }
    for (const client of clients) {
      // Only a stored message is marked as retained when it is delivered.
      if (client.topics.has(message.topic) && !muted.has(message.topic)) send(client.socket, { cmd: "publish", ...message, retain: false, qos: 0 });
    }
  };

  const send = (socket: net.Socket, packet: Record<string, unknown>) => socket.write(mqttPacket.generate(packet));

  const server = net.createServer((socket) => {
    const client: Client = { socket, id: "", topics: new Set(), will: undefined };
    const parser = mqttPacket.parser();
    socket.on("data", (data) => parser.parse(data));
    socket.on("error", () => {});
    socket.on("close", () => {
      clients.delete(client);
      if (client.will) deliver({ topic: client.will.topic, payload: String(client.will.payload), retain: client.will.retain });
    });
    parser.on("packet", (packet: Packet) => {
      if (packet.cmd === "connect") {
        const accepted = (options.password === undefined || String(packet.password) === options.password) &&
          (options.clientId === undefined || packet.clientId === options.clientId);
        if (!accepted) return socket.end(mqttPacket.generate({ cmd: "connack", returnCode: 5, sessionPresent: false }));
        if (refusing) return socket.end(mqttPacket.generate({ cmd: "connack", returnCode: 3, sessionPresent: false }));
        connections += 1;
        client.id = packet.clientId ?? "";
        client.will = packet.will;
        for (const other of clients) if (other.id === client.id) other.socket.destroy();
        clients.add(client);
        send(socket, { cmd: "connack", returnCode: 0, sessionPresent: false });
      } else if (packet.cmd === "publish") {
        const message = { topic: packet.topic, payload: String(packet.payload), retain: packet.retain };
        published.push({ ...message, clientId: client.id });
        deliver(message);
        if (packet.qos === 1) send(socket, { cmd: "puback", messageId: packet.messageId });
      } else if (packet.cmd === "subscribe") {
        send(socket, { cmd: "suback", messageId: packet.messageId, granted: packet.subscriptions.map(({ topic }) => denied.has(topic) ? 128 : 0) });
        for (const { topic } of packet.subscriptions) {
          if (denied.has(topic)) continue;
          client.topics.add(topic);
          const payload = retained.get(topic);
          if (payload) send(socket, { cmd: "publish", topic, payload, retain: true, qos: 0 });
        }
      } else if (packet.cmd === "unsubscribe") {
        for (const topic of packet.unsubscriptions) client.topics.delete(topic);
        send(socket, { cmd: "unsuback", messageId: packet.messageId });
      } else if (packet.cmd === "pingreq") {
        send(socket, { cmd: "pingresp" });
      } else if (packet.cmd === "disconnect") {
        client.will = undefined;
      }
    });
  });

  const listen = () =>
    new Promise<void>((resolve) => {
      server.listen(port, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
  const dropClients = () => {
    for (const client of clients) client.socket.destroy();
  };
  const stop = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      dropClients();
    });
  await listen();

  return {
    url: `mqtt://127.0.0.1:${port}`,
    retained,
    published,
    denied,
    muted,
    /** Answers new connections with "server unavailable". */
    refuse: (value: boolean) => {
      refusing = value;
    },
    /** The topics somebody is subscribed to. */
    subscriptions: () => [...clients].flatMap((client) => [...client.topics]),
    connectionCount: () => connections,
    clientCount: () => clients.size,
    /** Publishes like another client, for example Home Assistant. */
    publish: (topic: string, payload: string, retain = false) => deliver({ topic, payload, retain }),
    /** Closes all connections, as if the network was gone for a moment. */
    dropClients,
    listen,
    stop,
  };
}

export type TestMqttBroker = Awaited<ReturnType<typeof startMqttBroker>>;
