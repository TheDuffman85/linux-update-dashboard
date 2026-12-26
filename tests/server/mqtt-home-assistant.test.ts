import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import net from "node:net";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import mqtt from "mqtt";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { homeAssistantDevices, mqttBrokers, mqttCleanups, notifications, systems, updateCache, updateHistory } from "../../server/db/schema";
import { logger } from "../../server/logger";
import mqttRoutes from "../../server/routes/mqtt";
import { getEncryptor, initEncryptor } from "../../server/security";
import * as activeOperations from "../../server/services/active-operation-store";
import { __testing as clientTesting } from "../../server/services/mqtt/client";
import { publishToBroker } from "../../server/services/mqtt/connections";
import * as runtime from "../../server/services/mqtt/runtime";
import { testNotification } from "../../server/services/notification-service";
import {
  DEFAULT_HOME_ASSISTANT_SETUP,
  DEFAULT_MQTT_CONNECTION,
  DEFAULT_MQTT_PUBLISHING,
  type MqttPublishing,
  type MqttSettings,
} from "../../shared/mqtt";
import { startMqttBroker, type TestMqttBroker } from "../helpers/mqtt";

const until = (check: () => void) => vi.waitFor(check, { timeout: 3_000, interval: 10 });
/** Long enough for a message that must not have an effect to arrive. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe("MQTT brokers and Home Assistant", () => {
  let tempDir: string;
  let app: Hono;
  let broker: TestMqttBroker;
  let installs: number[];
  let install: () => Promise<{ success: boolean; output: string }>;
  const brokers: TestMqttBroker[] = [];

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-home-assistant-"));
    initDatabase(join(tempDir, "dashboard.db"));
    initEncryptor(randomBytes(32).toString("base64"));
    for (const level of ["info", "warn", "error"] as const) vi.spyOn(logger, level).mockImplementation(() => {});
    clientTesting.setConnectFactory((url, options) =>
      mqtt.connect(url, { ...options, reconnectPeriod: options.reconnectPeriod === 0 ? 0 : 20 }),
    );
    installs = [];
    install = async () => ({ success: true, output: "" });
    runtime.__testing.setCommandExecutor(async (systemId) => {
      installs.push(systemId);
      return install();
    });
    app = new Hono();
    app.use(async (c, next) => {
      c.set("user" as never, { username: "admin" } as never);
      await next();
    });
    app.route("/api/mqtt", mqttRoutes);
    broker = await addTestBroker();
  });

  afterEach(async () => {
    await runtime.stop();
    runtime.__testing.reset();
    clientTesting.reset();
    await Promise.all(brokers.splice(0).map((entry) => entry.stop()));
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function addTestBroker(options?: { password?: string; clientId?: string }): Promise<TestMqttBroker> {
    const added = await startMqttBroker(options);
    brokers.push(added);
    return added;
  }

  function addBroker(values: Partial<typeof mqttBrokers.$inferInsert> = {}): number {
    return getDb().insert(mqttBrokers).values({ url: broker.url, ...values }).returning().get().id;
  }

  function addDevice(brokerId: number, values: Partial<typeof homeAssistantDevices.$inferInsert> = {}): number {
    return getDb().insert(homeAssistantDevices).values({
      brokerId,
      name: "Servers",
      discoveryPrefix: "homeassistant",
      baseTopic: "ludash",
      publishApp: 0,
      commandsEnabled: 1,
      payloadInstall: "install",
      ...values,
    }).returning().get().id;
  }

  function addSystem(name = "web", values: Partial<typeof systems.$inferInsert> = {}): number {
    const id = getDb().insert(systems).values({
      name,
      hostname: `${name}.internal`,
      port: 2222,
      authType: "password",
      username: "deploy",
      isReachable: 1,
      ...values,
    }).returning().get().id;
    getDb().insert(updateCache).values({ systemId: id, pkgManager: "apt", packageName: "bash", newVersion: "2" }).run();
    return id;
  }

  const topic = (deviceId: number, systemId: number, name: string) =>
    `ludash/channels/${deviceId}/system_${systemId}/${name}`;
  const read = (name: string) => JSON.parse(broker.retained.get(name) ?? "null");
  const request = async (path: string, method = "GET", body?: object) => {
    const res = await app.request(`/api/mqtt${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as MqttSettings & { error?: string; success?: boolean } };
  };
  const connectionInput = (changes = {}) => ({ ...DEFAULT_MQTT_CONNECTION, url: broker.url, ...changes });
  /** Saves the settings. Systems are published to Home Assistant, unless told otherwise. */
  const setUp = (publishing: Partial<MqttPublishing> = {}, connection = {}, homeAssistant = {}) =>
    request("", "PUT", {
      connection: connectionInput(connection),
      publishing: { ...DEFAULT_MQTT_PUBLISHING, enabled: true, publishApp: false, ...publishing },
      homeAssistant: {
        ...DEFAULT_HOME_ASSISTANT_SETUP,
        enabled: publishing.enabled !== false,
        name: "Servers",
        ...homeAssistant,
      },
    });

  /** Starts with Home Assistant and one system, and waits until the broker has everything. */
  async function startWithOneSystem() {
    const systemId = addSystem();
    const deviceId = addDevice(addBroker());
    const command = topic(deviceId, systemId, "command");
    await runtime.start();
    await until(() => expect(broker.subscriptions()).toContain(command));
    return { systemId, deviceId, command };
  }

  describe("commands", () => {
    test("a command stored on the broker is removed and never run", async () => {
      const systemId = addSystem();
      const deviceId = addDevice(addBroker());
      const command = topic(deviceId, systemId, "command");
      broker.publish(command, "install", true);
      await runtime.start();
      await until(() => expect(broker.retained.has(command)).toBe(false));
      await settle();
      expect(installs).toEqual([]);

      // Before, it ran again after every reconnect.
      broker.dropClients();
      broker.publish(command, "install", true);
      await until(() => expect(broker.retained.has(command)).toBe(false));
      expect(broker.connectionCount()).toBe(2);
      await settle();
      expect(installs).toEqual([]);

      broker.publish(command, "install");
      await until(() => expect(installs).toEqual([systemId]));
    });

    test("only the right payload installs updates, once at a time", async () => {
      const { systemId, deviceId, command } = await startWithOneSystem();
      let finish = () => {};
      install = () => new Promise((resolve) => {
        finish = () => resolve({ success: true, output: "" });
      });
      broker.publish(command, "nope");
      broker.publish(command, "install");
      broker.publish(command, "install");
      await until(() => expect(read(topic(deviceId, systemId, "attributes")).last_install?.status).toBe("running"));
      expect(installs).toEqual([systemId]);
      finish();
      await until(() => expect(read(topic(deviceId, systemId, "attributes")).last_install.status).toBe("success"));
      broker.publish(command, "install");
      await until(() => expect(installs).toHaveLength(2));
      finish();
    });

    test.each([
      ["a failure", async () => ({ success: false, output: "secret output" })],
      ["an exception", async () => { throw new Error("secret output"); }],
    ])("Home Assistant learns about %s, without its output", async (_name, run) => {
      const { systemId, deviceId, command } = await startWithOneSystem();
      install = run;
      broker.publish(command, "install");
      await until(() => {
        expect(read(topic(deviceId, systemId, "attributes")).last_install.status).toBe("failed");
        expect(read(topic(deviceId, systemId, "state")).release_summary)
          .toBe("The last installation failed. See the dashboard for details. 1 update: bash");
      });
      expect([...broker.retained.values()].join()).not.toContain("secret output");

      getDb().delete(updateCache).run();
      await runtime.syncSystemState();
      expect(read(topic(deviceId, systemId, "state")).release_summary).toBe("System up to date");
    });

    test("a system is not called up to date before all its package managers were checked", async () => {
      const { systemId, deviceId } = await startWithOneSystem();
      getDb().delete(updateCache).run();
      const summaryAfter = async (checked: string[], disabled: string[] = []) => {
        getDb().update(systems).set({
          detectedPkgManagers: '["apt","docker","snap"]',
          disabledPkgManagers: JSON.stringify(disabled),
          pkgManagerChecks: JSON.stringify(Object.fromEntries(checked.map((name) => [name, { checkedAt: "2026-01-01 10:00:00" }]))),
        }).where(eq(systems.id, systemId)).run();
        await runtime.syncSystemState();
        return read(topic(deviceId, systemId, "state")).release_summary;
      };
      expect(await summaryAfter([])).toBe("Not checked for updates yet");
      expect(await summaryAfter(["apt"])).toBe("No known updates. Not checked yet: docker, snap");
      expect(read(topic(deviceId, systemId, "attributes"))).toMatchObject({
        unchecked_pkg_managers: ["docker", "snap"], last_check_status: null,
      });
      expect(await summaryAfter(["apt", "docker"], ["snap"])).toBe("System up to date");
      expect(await summaryAfter(["apt", "docker", "snap"])).toBe("System up to date");

      getDb().insert(updateCache).values({ systemId, pkgManager: "apt", packageName: "bash", newVersion: "2" }).run();
      expect(await summaryAfter(["apt"])).toBe("1 update: bash");
    });

    test("a failed check is mentioned, without its error", async () => {
      const { systemId, deviceId } = await startWithOneSystem();
      const checkedAt = "2026-01-01 10:00:00";
      const summaryAfter = async (status: string, checks: object) => {
        getDb().delete(updateHistory).run();
        getDb().insert(updateHistory).values({
          systemId, action: "check", pkgManager: "apt", status, error: status === "success" ? null : "secret output",
          startedAt: "2026-01-01 09:59:00", completedAt: checkedAt,
        }).run();
        getDb().update(systems).set({ detectedPkgManagers: '["apt","snap"]', pkgManagerChecks: JSON.stringify(checks) })
          .where(eq(systems.id, systemId)).run();
        await runtime.syncSystemState();
        return read(topic(deviceId, systemId, "state")).release_summary;
      };
      const failed = "The last check failed, see the dashboard for details.";
      const warned = "The last check had problems, see the dashboard for details.";
      const all = { apt: { checkedAt }, snap: { checkedAt } };
      expect(await summaryAfter("success", all)).toBe("1 update: bash");
      expect(await summaryAfter("warning", all)).toBe(`1 update: bash. ${warned}`);

      getDb().delete(updateCache).run();
      expect(await summaryAfter("failed", all)).toBe(`No known updates. ${failed}`);
      expect(await summaryAfter("warning", all)).toBe(`No known updates. ${warned}`);
      expect(read(topic(deviceId, systemId, "attributes"))).toMatchObject({
        unchecked_pkg_managers: [], last_check_status: "warning",
      });
      expect(await summaryAfter("failed", { apt: { checkedAt } })).toBe(`No known updates. ${failed} Not checked yet: snap`);
      expect(await summaryAfter("failed", {})).toBe(`No known updates. ${failed}`);
      expect(await summaryAfter("success", all)).toBe("System up to date");
      // Snap failed earlier, and the last check did not cover it.
      expect(await summaryAfter("success", { apt: { checkedAt }, snap: { checkedAt: "2026-01-01 08:00:00", error: "secret output" } }))
        .toBe(`No known updates. ${warned}`);
      expect([...broker.retained.values()].join()).not.toContain("secret output");
    });

    test("commands that were just turned off run nothing", async () => {
      const { deviceId, command } = await startWithOneSystem();
      getDb().update(homeAssistantDevices).set({ commandsEnabled: 0 }).where(eq(homeAssistantDevices.id, deviceId)).run();
      broker.publish(command, "install");
      await settle();
      expect(installs).toEqual([]);
      await runtime.syncSystemState();
      expect(broker.subscriptions()).toEqual([]);
    });
  });

  describe("without Home Assistant", () => {
    test("publishes the systems, installs updates, and says how that went", async () => {
      const systemId = addSystem();
      const lockedId = addSystem("locked", { readOnly: 1 });
      const otherId = addSystem("other");
      await runtime.start();
      const { body } = await request("", "PUT", {
        connection: connectionInput(),
        publishing: {
          ...DEFAULT_MQTT_PUBLISHING,
          enabled: true,
          systemIds: [systemId, lockedId],
          commandsEnabled: true,
          payloadInstall: "go",
        },
      });
      expect(body.homeAssistant).toMatchObject({ enabled: false });
      const command = body.publishing!.commandTopic.replace("<ID>", String(systemId));
      await until(() => expect(broker.subscriptions()).toEqual([command]));
      expect((await request("")).body.connection?.status).toBe("connected");
      expect([...broker.retained.keys()].filter((key) => key.startsWith("homeassistant/"))).toEqual([]);
      expect(read(command.replace("/command", "/attributes")).update_count).toBe(1);
      expect([...broker.retained.keys()].some((key) => key.includes(`system_${otherId}/`))).toBe(false);

      broker.publish(command, "go");
      await until(() => expect(read(command.replace("/command", "/attributes")).last_install?.status).toBe("success"));
      expect(installs).toEqual([systemId]);

      await request("", "PUT", { connection: connectionInput(), publishing: DEFAULT_MQTT_PUBLISHING });
      await until(() => {
        expect([...broker.retained.keys()]).toEqual([]);
        expect(broker.clientCount()).toBe(0);
      });
    });

    test("turning it off and on changes only whether the systems are announced", async () => {
      const { systemId, deviceId, command } = await startWithOneSystem();
      const config = `homeassistant/update/ludash_${deviceId}_system_${systemId}/config`;
      const before = [...broker.retained.keys()].sort();
      const setHomeAssistant = (enabled: boolean) => request("", "PUT", {
        connection: connectionInput(),
        homeAssistant: { ...DEFAULT_HOME_ASSISTANT_SETUP, enabled, name: "Servers" },
      });
      expect((await setHomeAssistant(false)).body.publishing).toMatchObject({ enabled: true, commandsEnabled: true });
      await until(() => expect([...broker.retained.keys()].sort()).toEqual(before.filter((key) => key !== config)));
      expect(broker.subscriptions()).toEqual([command]);

      await setHomeAssistant(true);
      await until(() => expect(read(config)).toMatchObject({ command_topic: command }));
      expect(broker.connectionCount()).toBe(1);
    });

    test("it cannot be on while nothing is published", async () => {
      const refused = await setUp({ enabled: false }, {}, { enabled: true });
      expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining("publishing")]);
      await setUp();
      const { status } = await request("", "PUT", {
        connection: connectionInput(),
        publishing: { ...DEFAULT_MQTT_PUBLISHING, enabled: false },
      });
      expect(status).toBe(400);
      expect((await request("")).body.publishing).toMatchObject({ enabled: true });
    });
  });

  test.each([1, 0])("a database from before systems could be published without Home Assistant keeps enabled = %i", (enabled) => {
    addDevice(addBroker(), { enabled });
    getDb().run("ALTER TABLE home_assistant_devices DROP COLUMN discovery_enabled");
    closeDatabase();
    initDatabase(join(tempDir, "dashboard.db"));
    expect(getDb().select().from(homeAssistantDevices).all()).toMatchObject([{ enabled, discoveryEnabled: enabled }]);
  });

  test("a command that is stored while the dashboard is connected runs only once", async () => {
    const { systemId, command } = await startWithOneSystem();
    broker.publish(command, "install", true);
    await until(() => expect(installs).toEqual([systemId]));
    broker.dropClients();
    await until(() => expect(broker.retained.has(command)).toBe(false));
    await settle();
    expect(installs).toEqual([systemId]);
  });

  test.each([
    ["another broker", (url: string) => getDb().update(mqttBrokers).set({ url }).run()],
    ["another topic", () => getDb().update(homeAssistantDevices).set({ baseTopic: "lab" }).run()],
  ])("after moving to %s, no commands from before are taken", async (_name, change) => {
    const { command } = await startWithOneSystem();
    // Written directly: nothing has unsubscribed the old topic yet.
    change((await addTestBroker()).url);
    broker.publish(command, "install");
    await settle();
    expect(installs).toEqual([]);
  });

  describe("status", () => {
    test("everything is unavailable while the dashboard is gone", async () => {
      const { systemId, deviceId } = await startWithOneSystem();
      const status = `ludash/channels/${deviceId}/status`;
      expect(read(`homeassistant/update/ludash_${deviceId}_system_${systemId}/config`)).toMatchObject({
        availability: [{ topic: topic(deviceId, systemId, "availability") }, { topic: status }],
        availability_mode: "all",
      });
      expect(broker.retained.get(status)).toBe("online");

      const seen: string[] = [];
      const set = broker.retained.set.bind(broker.retained);
      broker.retained.set = (key, value) => {
        if (key === status) seen.push(value);
        return set(key, value);
      };
      broker.dropClients();
      await until(() => expect(seen).toEqual(["offline", "online"]));

      await runtime.stop();
      expect(broker.retained.get(status)).toBe("offline");
      // What Home Assistant knows stays, for the next start.
      expect(broker.retained.has(topic(deviceId, systemId, "state"))).toBe(true);
    });

    test("Settings say why the broker is not connected", async () => {
      broker = await addTestBroker({ password: "right" });
      await runtime.start();
      const { body } = await setUp({ enabled: false }, { username: "ops", password: "wrong" });
      expect(body.connection).toMatchObject({ status: "idle", passwordStored: true });
      expect(JSON.stringify(body)).not.toContain("wrong");
      await setUp({}, { username: "ops" });
      await vi.waitFor(async () => {
        expect((await request("")).body.connection)
          .toMatchObject({ status: "disconnected", error: expect.stringContaining("Not authorized") });
      }, 3_000);

      const input = connectionInput({ username: "ops" });
      expect((await request("/test", "POST", input)).body.success).toBe(false);
      expect((await request("/test", "POST", { ...input, password: "right" })).body.success).toBe(true);
      // Without `homeAssistant`, its settings stay.
      expect((await request("", "PUT", { connection: { ...input, password: "right" } })).body.homeAssistant?.enabled).toBe(true);
      await vi.waitFor(async () =>
        expect((await request("")).body.connection).toMatchObject({ status: "connected", error: null }), 3_000);
      // Without a new password, the stored one is used.
      expect((await request("/test", "POST", input)).body.success).toBe(true);
    });
  });

  test("shows connection details and packages only if they are turned on", async () => {
    const { systemId, deviceId } = await startWithOneSystem();
    const attributes = () => read(topic(deviceId, systemId, "attributes"));
    expect(attributes().packages).toHaveLength(1);
    expect([...broker.retained.values()].join()).not.toMatch(/web\.internal|2222|deploy/);

    await setUp({ publishConnectionDetails: true, publishPackages: false });
    await until(() => expect(attributes().system).toMatchObject({ hostname: "web.internal", port: 2222, username: "deploy" }));
    expect(attributes().packages).toBeUndefined();
    await until(() => expect([...broker.retained.values()].join()).not.toContain("bash"));
  });

  test("does not name the package of a running upgrade when packages are turned off", async () => {
    const { systemId, deviceId } = await startWithOneSystem();
    const operation = () => read(topic(deviceId, systemId, "attributes")).active_operation;
    vi.spyOn(activeOperations, "getActiveOperation").mockReturnValue(
      { type: "upgrade_package", packageName: "openssl", startedAt: "2026-01-01" } as never,
    );
    await runtime.syncSystemState();
    expect(operation()).toMatchObject({ package_name: "openssl" });
    await setUp({ publishPackages: false });
    await until(() => expect(operation()).toEqual({ type: "upgrade_package", started_at: "2026-01-01" }));
  });

  test("keeps the channel name of a setup that was a notification", async () => {
    const systemId = addSystem();
    const deviceId = addDevice(addBroker(), { channelName: "Ops" });
    await runtime.start();
    await until(() => expect(read(topic(deviceId, systemId, "attributes")))
      .toMatchObject({ channel_name: "Ops", device_name: "Servers" }));
  });

  test("connects again after the broker refused for a while", async () => {
    await startWithOneSystem();
    broker.refuse(true);
    broker.dropClients();
    await vi.waitFor(async () =>
      expect((await request("")).body.connection?.error).toContain("Server unavailable"), 3_000);
    broker.refuse(false);
    await until(() => expect(broker.subscriptions()).toHaveLength(1));
    await publishToBroker({ topic: "ludash/events", payload: "x" });
  });

  test("the answer to a change does not show the connection that it replaces", async () => {
    addSystem();
    await runtime.start();
    await setUp();
    const connected = () => vi.waitFor(async () =>
      expect((await request("")).body.connection?.status).toBe("connected"), 3_000);
    await connected();
    // Nothing that concerns the connection.
    expect((await setUp({}, {}, { name: "Lab" })).body.connection?.status).toBe("connected");

    const next = await addTestBroker();
    expect((await setUp({}, { url: next.url })).body.connection).toMatchObject({ status: "idle", error: null });
    await connected();
    // The client does not ask again after this.
    expect((await setUp({ enabled: false }, { url: next.url })).body.connection).toMatchObject({ status: "idle", error: null });
  });

  test("testing a broker does not interrupt its connection", async () => {
    const systemId = addSystem();
    addDevice(addBroker({ clientId: "ludash" }));
    await runtime.start();
    await until(() => expect(broker.subscriptions()).toHaveLength(1));
    const input = connectionInput({ clientId: "ludash" });
    expect((await request("/test", "POST", input)).body.success).toBe(true);
    expect(broker.connectionCount()).toBe(1);
    // Changed settings are really tried, with another client ID.
    expect((await request("/test", "POST", { ...input, username: "ops" })).body.success).toBe(true);
    expect(broker.connectionCount()).toBe(2);
    await settle();
    expect(broker.connectionCount()).toBe(2);
    expect(broker.subscriptions()).toHaveLength(1);
    expect(systemId).toBeGreaterThan(0);
  });

  test("sends notifications to a changed broker right away", async () => {
    await startWithOneSystem();
    const next = await addTestBroker();
    // Written directly: the old connection is still open.
    getDb().update(mqttBrokers).set({ url: next.url }).run();
    await publishToBroker({ topic: "ludash/events", payload: "x" });
    expect(next.published).toHaveLength(1);
    expect(broker.published.filter((entry) => entry.topic === "ludash/events")).toEqual([]);
  });

  test("forgets installations when it stops, as the systems may be others after a restore", async () => {
    const { systemId, deviceId, command } = await startWithOneSystem();
    const lastInstall = () => read(topic(deviceId, systemId, "attributes")).last_install;
    let finish = () => {};
    install = () => new Promise((resolve) => {
      finish = () => resolve({ success: false, output: "" });
    });
    broker.publish(command, "install");
    await until(() => expect(lastInstall()?.status).toBe("running"));
    await runtime.stop();
    await runtime.start();
    await until(() => expect(lastInstall()).toBeNull());
    finish();
    await settle();
    await runtime.syncSystemState();
    expect(lastInstall()).toBeNull();
    broker.publish(command, "install");
    await until(() => expect(installs).toHaveLength(2));
    finish();
  });

  test("runs no command while it stops", async () => {
    const { command } = await startWithOneSystem();
    // A server that never answers holds up what happens before the connections are closed.
    const silent = net.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    addCleanup({ url: `mqtt://127.0.0.1:${(silent.address() as net.AddressInfo).port}`, connectTimeoutMs: 1000 });
    runtime.requestSync();
    await settle();
    const stopped = runtime.stop();
    broker.publish(command, "install");
    await settle();
    expect(broker.clientCount()).toBe(1);
    expect(installs).toEqual([]);
    await stopped;
    silent.close();
  });

  function addCleanup(values: Partial<typeof mqttCleanups.$inferInsert>) {
    getDb().insert(mqttCleanups).values({
      deviceId: 99,
      url: broker.url,
      keepaliveSeconds: 60,
      connectTimeoutMs: 5000,
      qos: 1,
      topics: '["ludash/old"]',
      createdAt: new Date().toISOString(),
      ...values,
    }).run();
  }

  describe("cleaning up", () => {
    const cleanups = () => getDb().select().from(mqttCleanups).all();

    test.each(["removed", "moved", "turned off"])("what is %s while the broker is gone is removed later", async (how) => {
      await startWithOneSystem();
      const first = broker;
      broker = await addTestBroker();
      await first.stop();
      if (how === "removed") await request("", "DELETE");
      else if (how === "moved") await setUp();
      else await setUp({ enabled: false }, { url: first.url });
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
        "Could not remove old Home Assistant data from an MQTT broker yet", expect.anything()), 6_000);
      expect(first.retained.size).toBeGreaterThan(0);
      await runtime.stop();
      await first.listen();
      await runtime.start();
      await until(() => {
        expect([...first.retained.keys()]).toEqual([]);
        expect(cleanups()).toEqual([]);
      });
    }, 15_000);

    test.each([0, 5, 20, 60])("changes that are %i ms apart leave nothing", async (delay) => {
      await startWithOneSystem();
      const other = await addTestBroker();
      for (const change of [
        () => setUp({}, { url: other.url }),
        () => setUp({ enabled: false }, { url: other.url }),
        () => setUp(),
        () => setUp({ baseTopic: "lab" }),
        () => request("", "DELETE"),
        () => setUp({}, { url: other.url }),
        () => request("", "DELETE"),
      ]) {
        expect((await change()).status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      await until(() => {
        expect(cleanups()).toEqual([]);
        expect(broker.clientCount() + other.clientCount()).toBe(0);
      });
      await settle();
      expect([...broker.retained.keys(), ...other.retained.keys()]).toEqual([]);
    });

    test("the previous broker keeps nothing", async () => {
      const { systemId, deviceId } = await startWithOneSystem();
      const first = broker;
      broker = await addTestBroker();
      await request("", "PUT", { connection: connectionInput() });
      await until(() => {
        expect(broker.retained.has(topic(deviceId, systemId, "state"))).toBe(true);
        expect([...first.retained.keys()]).toEqual([]);
        expect(cleanups()).toEqual([]);
      });
    }, 10_000);

    test("another address of the same broker does not remove the entities", async () => {
      const { systemId, deviceId } = await startWithOneSystem();
      const before = [...broker.retained.keys()].sort();
      broker.published.length = 0;
      await request("", "PUT", { connection: connectionInput({ url: `${broker.url}/other` }) });
      await until(() => expect(cleanups()).toEqual([]));
      expect(broker.connectionCount()).toBe(3);
      expect([...broker.retained.keys()].sort()).toEqual(before);
      expect(broker.published.filter((entry) => entry.topic.startsWith("homeassistant/update/") && !entry.payload)).toEqual([]);
      expect(broker.retained.get(`ludash/channels/${deviceId}/status`)).toBe("online");
      expect(broker.subscriptions()).toEqual([topic(deviceId, systemId, "command")]);
    });

    test("removes nothing that may be in use when it cannot tell whether two brokers are the same", async () => {
      const { deviceId } = await startWithOneSystem();
      const before = [...broker.retained.keys()].sort();
      broker.muted.add(`ludash/channels/${deviceId}/status/probe`);
      broker.published.length = 0;
      await request("", "PUT", { connection: connectionInput({ url: `${broker.url}/other` }) });
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
        "Could not tell whether old Home Assistant data on an MQTT broker is still used", expect.anything()), 8_000);
      expect(cleanups()).toHaveLength(1);
      expect([...broker.retained.keys()].sort()).toEqual(before);
      expect(broker.published.filter((entry) => !entry.payload)).toEqual([]);
    }, 15_000);

    test("uses the open connection when the broker allows only its client ID", async () => {
      broker = await addTestBroker({ clientId: "ludash", password: "right" });
      broker.publish("ludash/old", "x", true);
      // The same password, encrypted on its own.
      const login = () => ({ clientId: "ludash", username: "ops", encryptedPassword: getEncryptor().encrypt("right") });
      addCleanup(login());
      const systemId = addSystem();
      const deviceId = addDevice(addBroker(login()));
      await runtime.start();
      await until(() => {
        expect(broker.retained.has("ludash/old")).toBe(false);
        expect(cleanups()).toEqual([]);
        expect(broker.subscriptions()).toEqual([topic(deviceId, systemId, "command")]);
      });
      expect(broker.connectionCount()).toBe(1);
    });

    test("a login that does not work any more does not hold up another one", async () => {
      broker = await addTestBroker({ password: "right" });
      broker.publish("ludash/old", "x", true);
      broker.publish("ludash/other", "x", true);
      addCleanup({ username: "gone", encryptedPassword: getEncryptor().encrypt("wrong") });
      addCleanup({ username: "ops", encryptedPassword: getEncryptor().encrypt("right"), topics: '["ludash/other"]' });
      await runtime.start();
      await until(() => expect([...broker.retained.keys()]).toEqual(["ludash/old"]));
      await until(() => expect(cleanups()).toMatchObject([{ username: "gone" }]));
    });

    test("does not use the open connection for a cleanup with another password", async () => {
      broker = await addTestBroker({ password: "right" });
      broker.publish("ludash/old", "x", true);
      addSystem();
      addDevice(addBroker({ username: "ops", encryptedPassword: getEncryptor().encrypt("right") }));
      await runtime.start();
      await until(() => expect(broker.subscriptions()).toHaveLength(1));
      // Only now, so that there is an open connection that could be used.
      addCleanup({ username: "ops", encryptedPassword: getEncryptor().encrypt("another") });
      runtime.requestSync();
      await until(() => expect(logger.warn).toHaveBeenCalledWith(
        "Could not remove old Home Assistant data from an MQTT broker yet", expect.anything()));
      expect(broker.subscriptions()).toHaveLength(1);
      expect(broker.retained.has("ludash/old")).toBe(true);
      expect(cleanups()).toHaveLength(1);
    });

    test("gives up on a broker that is gone for good", async () => {
      await startWithOneSystem();
      await broker.stop();
      await setUp({ enabled: false });
      await until(() => expect(cleanups()).toHaveLength(1));
      await runtime.stop();
      getDb().update(mqttCleanups).set({ createdAt: "2026-01-01T00:00:00.000Z" }).run();
      vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-02-01T00:00:00.000Z"));
      await runtime.start();
      await until(() => expect(cleanups()).toEqual([]));
    });

    test("removes everything of a system, of old topics, and when it is turned off", async () => {
      const { systemId, deviceId } = await startWithOneSystem();
      const otherId = addSystem("db");
      await runtime.syncSystemState();
      expect([...broker.retained.keys()].filter((key) => key.includes(`system_${otherId}`))).toHaveLength(4);

      getDb().delete(systems).where(eq(systems.id, otherId)).run();
      await runtime.syncSystemState();
      expect([...broker.retained.keys()].filter((key) => key.includes(`system_${otherId}`))).toEqual([]);

      await setUp({ baseTopic: "lab" });
      await until(() => {
        expect(broker.retained.has(`lab/channels/${deviceId}/system_${systemId}/state`)).toBe(true);
        expect([...broker.retained.keys()].filter((key) => key.startsWith("ludash/"))).toEqual([]);
      });

      await setUp({ enabled: false });
      await until(() => {
        expect([...broker.retained.keys()]).toEqual([]);
        expect(broker.clientCount()).toBe(0);
      });
      await settle();
      expect([...broker.retained.keys()]).toEqual([]);
    });

    test("removes everything when it is turned off, even if the broker was gone then", async () => {
      const { command } = await startWithOneSystem();
      await runtime.stop();
      getDb().update(homeAssistantDevices).set({ enabled: 0 }).run();
      expect(broker.retained.size).toBeGreaterThan(0);
      await runtime.start();
      await until(() => expect([...broker.retained.keys()]).toEqual([]));

      await setUp({ commandsEnabled: true });
      await until(() => expect(broker.subscriptions()).toEqual([command]));
      await setUp({ enabled: false });
      await until(() => expect([...broker.retained.keys()]).toEqual([]));
    });
  });

  test("Home Assistant and notifications share one connection", async () => {
    addSystem();
    addDevice(addBroker({ clientId: "ludash" }));
    const notificationId = getDb().insert(notifications).values({
      name: "Events",
      type: "mqtt",
      notifyOn: '["updates"]',
      config: JSON.stringify({ topic: "ludash/events" }),
    }).returning().get().id;

    // Without the runtime, a notification connects on its own.
    expect(await testNotification(notificationId)).toMatchObject({ success: true });
    expect(broker.clientCount()).toBe(0);

    await runtime.start();
    expect(await testNotification(notificationId)).toMatchObject({ success: true });
    await until(() => expect(broker.subscriptions()).toHaveLength(1));
    expect(broker.published.filter((entry) => entry.topic === "ludash/events")).toHaveLength(2);
    expect(broker.connectionCount()).toBe(2);
  });

  test("a notification says why it could not be sent", async () => {
    addBroker({ url: "mqtt://127.0.0.1:1", connectTimeoutMs: 1000 });
    const id = getDb().insert(notifications).values({
      name: "Events",
      type: "mqtt",
      config: JSON.stringify({ topic: "ludash/events" }),
    }).returning().get().id;
    expect(await testNotification(id)).toEqual({ success: false, error: expect.stringContaining("ECONNREFUSED") });
  });

  test("a notification without a connection says where to set it up", async () => {
    const id = getDb().insert(notifications).values({
      name: "Events",
      type: "mqtt",
      config: JSON.stringify({ topic: "ludash/events" }),
    }).returning().get().id;
    expect(await testNotification(id)).toEqual({ success: false, error: expect.stringContaining("Integrations") });
  });

  test("turning MQTT off stops everything and keeps the settings", async () => {
    const { command, deviceId, systemId } = await startWithOneSystem();
    const before = (await request("")).body;
    expect(before.connection?.enabled).toBe(true);
    const topics = [...broker.retained.keys()].sort();

    const off = await request("", "PATCH", { enabled: false });
    expect(off.body).toEqual({ ...before, connection: { ...before.connection, enabled: false, status: "idle" } });
    await until(() => expect(broker.retained.size).toBe(0));
    await until(() => expect(broker.subscriptions()).toEqual([]));
    broker.publish(command, "install");
    await settle();
    expect(installs).toEqual([]);
    await expect(publishToBroker({ topic: "events", payload: "x", retain: false })).rejects.toThrow("turned off");

    // Saving other settings does not turn it on.
    expect((await setUp()).body.connection?.enabled).toBe(false);
    await settle();
    expect(broker.retained.size).toBe(0);

    expect((await request("", "PATCH", { enabled: true })).body.connection?.enabled).toBe(true);
    await until(() => expect([...broker.retained.keys()].sort()).toEqual(topics));
    expect(read(topic(deviceId, systemId, "state"))).not.toBeNull();
  });

  describe("turning MQTT off while something is on its way", () => {
    const turnOff = () => getDb().update(mqttBrokers).set({ enabled: 0 }).run();

    test("a notification that still connects is not sent", async () => {
      addBroker();
      const sending = publishToBroker({ topic: "events", payload: "x" });
      turnOff();
      await expect(sending).rejects.toThrow("turned off");
      expect(broker.connectionCount()).toBe(1);
      expect(broker.published).toEqual([]);
    });

    test("a notification that waits for the permanent connection is not sent", async () => {
      addSystem();
      addDevice(addBroker());
      await runtime.start();
      const sending = publishToBroker({ topic: "events", payload: "x" });
      turnOff();
      await expect(sending).rejects.toThrow("turned off");
      expect(broker.published.filter((entry) => entry.topic === "events")).toEqual([]);
    });

    test("an update of the systems that already runs publishes nothing more", async () => {
      const { deviceId, systemId } = await startWithOneSystem();
      await runtime.syncSystemState();
      const count = () => broker.published.filter((entry) => entry.topic === topic(deviceId, systemId, "state")).length;
      const before = count();
      const read = vi.spyOn(activeOperations, "getActiveOperation").mockImplementation(() => {
        turnOff();
        return null;
      });
      await runtime.syncSystemState();
      expect(read).toHaveBeenCalled();
      expect(count()).toBe(before);
    });
  });

  test("turning MQTT off stops an update of the systems between two messages", async () => {
    const { command } = await startWithOneSystem();
    addSystem("db");
    await runtime.syncSystemState();
    await settle();
    const about: string[] = [];
    const push = broker.published.push.bind(broker.published);
    broker.published.push = (...entries) => {
      for (const entry of entries) {
        if (!entry.payload || !entry.topic.includes("system_")) continue;
        about.push(entry.topic);
        if (about.length === 1) void request("", "PATCH", { enabled: false });
      }
      return push(...entries);
    };
    await runtime.syncSystemState();
    await until(() => expect(broker.retained.size).toBe(0));
    expect(about).toHaveLength(1);
    expect(broker.subscriptions()).not.toContain(command);
  });

  test("only MQTT that is set up can be turned on or off", async () => {
    expect((await request("", "PATCH", { enabled: false })).status).toBe(400);
    addBroker();
    expect((await request("", "PATCH", { enabled: "no" })).status).toBe(400);
    expect((await request("", "PATCH", { enabled: false })).status).toBe(200);
  });

  describe("API", () => {
    test("checks the connection and never returns the password", async () => {
      expect((await request("")).body).toEqual({ connection: null, publishing: null, homeAssistant: null });
      const valid = { ...DEFAULT_MQTT_CONNECTION, url: "mqtt://broker.example.com", password: "broker-secret" };
      for (const [changes, error] of [
        [{ url: "http://broker.example.com" }, "mqtt://"],
        [{ url: "mqtt://a:b@broker.example.com" }, "must not contain a login"],
        [{ qos: 2 }, "qos"],
        [{ keepaliveSeconds: 0 }, "keepaliveSeconds"],
        [{ password: 1 }, "password"],
      ] as const) {
        const { status, body } = await request("", "PUT", { connection: { ...valid, ...changes } });
        expect([status, body.error]).toEqual([400, expect.stringContaining(error)]);
      }
      expect((await request("", "PUT", { homeAssistant: {} })).body.error).toContain("connection");
      expect((await request("", "PUT", { connection: valid, homeAssistant: 1 })).body.error).toContain("homeAssistant");
      expect((await request("", "PUT", { connection: valid, publishing: true })).body.error).toContain("publishing");

      const { status, body } = await request("", "PUT", { connection: valid });
      expect(status).toBe(200);
      expect(body.homeAssistant).toBeNull();
      expect(JSON.stringify(body)).not.toContain("broker-secret");
      expect(getDb().select().from(mqttBrokers).get()!.encryptedPassword).not.toContain("broker-secret");

      const { password: _password, ...unchanged } = valid;
      expect((await request("", "PUT", { connection: unchanged })).body.connection?.passwordStored).toBe(true);
      expect((await request("", "PUT", { connection: { ...valid, password: "" } })).body.connection?.passwordStored).toBe(false);
      expect(getDb().select().from(mqttBrokers).all()).toHaveLength(1);
    });

    test("checks the other settings, and removes them with the connection", async () => {
      for (const [publishing, homeAssistant, error] of [
        [{}, { name: " " }, "homeAssistant.name"],
        [{}, { discoveryPrefix: "a/#" }, "wildcards"],
        [{ baseTopic: "a/#" }, {}, "wildcards"],
        [{ systemIds: ["1"] }, {}, "publishing.systemIds"],
        [{ commandsEnabled: "yes" }, {}, "publishing.commandsEnabled"],
        [{ payloadInstall: " " }, {}, "publishing.payloadInstall"],
      ] as const) {
        const { status, body } = await setUp(publishing as never, {}, homeAssistant);
        expect([status, body.error]).toEqual([400, expect.stringContaining(error)]);
      }
      // Nothing is saved by half.
      expect((await request("")).body.connection).toBeNull();
      expect((await setUp()).body).toMatchObject({
        publishing: { commandsEnabled: false, publishConnectionDetails: false, commandTopic: "ludash/channels/1/system_<ID>/command" },
        homeAssistant: { enabled: true, name: "Servers" },
      });

      // Saving again changes the same one, with the same entity IDs.
      const [{ id }] = getDb().select().from(homeAssistantDevices).all();
      expect((await setUp({}, {}, { name: "Lab" })).body.homeAssistant).toMatchObject({ name: "Lab" });
      expect(getDb().select().from(homeAssistantDevices).all()).toMatchObject([{ id, name: "Lab" }]);
      expect(await request("", "DELETE")).toMatchObject({ status: 200, body: { connection: null, publishing: null, homeAssistant: null } });
    });
  });
});
