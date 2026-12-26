import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { homeAssistantDevices, mqttBrokers, notifications, schedules, systems } from "../../server/db/schema";
import { logger } from "../../server/logger";
import { getEncryptor, initEncryptor } from "../../server/security";
import { decryptBrokerPassword, getMqttBroker } from "../../server/services/mqtt/brokers";
import { listCleanups, rememberLeftovers } from "../../server/services/mqtt/cleanup";
import { getEnabledDevice, getHomeAssistantDevice, summarizeHomeAssistant, summarizePublishing } from "../../server/services/mqtt/home-assistant";
import { migrateMqttSetups } from "../../server/services/mqtt/migration";
import { listNotifications, testNotification } from "../../server/services/notification-service";

const URL = "mqtt://broker.example.com:1883";

describe("moving MQTT setups of earlier versions", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-mqtt-migration-"));
    initDatabase(join(tempDir, "dashboard.db"));
    initEncryptor(randomBytes(32).toString("base64"));
    vi.spyOn(logger, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** A channel as the previous version stored it. */
  function addOldChannel(
    config: Record<string, unknown> = {},
    values: Partial<typeof notifications.$inferInsert> = {},
  ): number {
    return getDb().insert(notifications).values({
      name: "Ops",
      type: "mqtt",
      notifyOn: '["updates","appUpdates"]',
      ...values,
      config: JSON.stringify({
        brokerUrl: URL,
        username: "ops",
        password: getEncryptor().encrypt("broker-secret"),
        clientId: "",
        keepaliveSeconds: 60,
        connectTimeoutMs: 10000,
        qos: 1,
        publishEvents: true,
        topic: "ludash/events",
        retainEvents: false,
        homeAssistantEnabled: false,
        deviceName: "Servers",
        discoveryPrefix: "homeassistant",
        baseTopic: "ludash",
        publishAppEntity: true,
        commandsEnabled: false,
        payloadInstall: "install",
        ...config,
      }),
    }).returning().get().id;
  }

  const channel = (id: number) => getDb().select().from(notifications).where(eq(notifications.id, id)).get();
  const configOf = (id: number) => JSON.parse(channel(id)!.config);
  /** The setup, with the ID that is part of the topics and entity IDs. */
  const setup = () => {
    const device = getHomeAssistantDevice();
    return device && { id: device.id, ...summarizeHomeAssistant(device), publishing: summarizePublishing(device) };
  };

  test("splits a channel into connection, Home Assistant setup and notification", () => {
    addOldChannel({}, { name: "first" });
    const id = addOldChannel(
      { homeAssistantEnabled: true, commandsEnabled: true, retainEvents: true, payloadInstall: "go", baseTopic: "/lab/" },
      { systemIds: "[1,2]" },
    );
    migrateMqttSetups();

    const broker = getMqttBroker()!;
    expect(broker).toMatchObject({ url: URL, username: "ops", clientId: null, qos: 1, keepaliveSeconds: 60 });
    expect(broker.encryptedPassword).not.toContain("broker-secret");
    expect(decryptBrokerPassword(broker.encryptedPassword)).toBe("broker-secret");
    expect(configOf(id)).toEqual({ topic: "ludash/events", retainEvents: true });
    expect(channel(id)!.enabled).toBe(1);
    expect(setup()).toEqual({
      id,
      name: "Servers",
      enabled: true,
      discoveryPrefix: "homeassistant",
      publishing: {
        enabled: true,
        baseTopic: "lab",
        publishApp: true,
        systemIds: [1, 2],
        publishPackages: true,
        publishConnectionDetails: true,
        commandsEnabled: true,
        payloadInstall: "go",
      },
    });
    // Shown apart from the device name before.
    expect(getHomeAssistantDevice()!.channelName).toBe("Ops");

    const before = JSON.stringify([getMqttBroker(), getHomeAssistantDevice(), listNotifications()]);
    migrateMqttSetups();
    expect(JSON.stringify([getMqttBroker(), getHomeAssistantDevice(), listNotifications()])).toBe(before);
  });

  test("knows what the earlier version left on the broker", () => {
    for (const name of ["web", "db", "mail"]) {
      getDb().insert(systems).values({ name, hostname: name, port: 22, authType: "password", username: "root" }).run();
    }
    const id = addOldChannel({ homeAssistantEnabled: true }, { systemIds: "[2,9]" });
    migrateMqttSetups();
    const topics = JSON.parse(getHomeAssistantDevice()!.publishedTopics!) as string[];
    expect(topics).toHaveLength(9);
    expect(topics).toEqual(expect.arrayContaining([
      `homeassistant/device/ludash_${id}/config`,
      `homeassistant/update/ludash_${id}_app_update/config`,
      `homeassistant/update/ludash_${id}_system_2/config`,
      `ludash/channels/${id}/system_2/attributes`,
    ]));
  });

  test("keeps the first of several Home Assistant setups that is turned on", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    addOldChannel({ homeAssistantEnabled: true }, { name: "Off", enabled: 0 });
    const kept = addOldChannel({ homeAssistantEnabled: true, deviceName: "Kept" });
    const other = addOldChannel({ homeAssistantEnabled: true }, { name: "Other" });
    addOldChannel({ homeAssistantEnabled: true, publishEvents: false }, { enabled: 0 });
    migrateMqttSetups();
    expect(setup()).toMatchObject({ id: kept, name: "Kept", enabled: true });
    expect(getDb().select().from(homeAssistantDevices).all()).toHaveLength(1);
    // Its events continue, and its entities are removed.
    expect(channel(other)!.enabled).toBe(1);
    expect(listCleanups()).toMatchObject([{ deviceId: other, url: URL, username: "ops" }]);
    expect(listCleanups()[0].topics).toContain(`homeassistant/update/ludash_${other}_app_update/config`);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Only one"), { leftOut: "Other" });
  });

  test("keeps the broker of Home Assistant, and turns off what goes to another one", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const elsewhere = { brokerUrl: "mqtt://me:secret@other.example.com" };
    const first = addOldChannel(elsewhere, { name: "Elsewhere" });
    const home = addOldChannel({ homeAssistantEnabled: true });
    const second = addOldChannel({ ...elsewhere, homeAssistantEnabled: true, publishEvents: false });
    const off = addOldChannel({ brokerUrl: "" });
    migrateMqttSetups();
    expect(getMqttBroker()).toMatchObject({ url: URL });
    expect(getDb().select().from(mqttBrokers).all()).toHaveLength(1);
    expect(setup()).toMatchObject({ id: home });
    expect([first, home, off].map((id) => channel(id)!.enabled)).toEqual([0, 1, 0]);
    expect(configOf(first)).toEqual({ topic: "ludash/events", retainEvents: false });
    expect(channel(second)).toBeUndefined();
    // Removed from the broker it was on, with its login.
    expect(listCleanups()).toMatchObject([{ deviceId: second, url: "mqtt://other.example.com", username: "me" }]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("was turned off"),
      { notification: "Elsewhere", url: "mqtt://other.example.com" });
  });

  test("a connection that is already set up stays", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    getDb().insert(mqttBrokers).values({ url: "mqtt://current.example.com" }).run();
    const id = addOldChannel({ homeAssistantEnabled: true });
    migrateMqttSetups();
    expect(getDb().select().from(mqttBrokers).all()).toMatchObject([{ url: "mqtt://current.example.com" }]);
    expect(setup()).toBeUndefined();
    expect(channel(id)!.enabled).toBe(0);
  });

  test("keeps the first of several that are all turned off, with nothing to remove", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const first = addOldChannel({ homeAssistantEnabled: true }, { enabled: 0 });
    addOldChannel({ homeAssistantEnabled: true }, { enabled: 0 });
    migrateMqttSetups();
    expect(setup()).toMatchObject({ id: first, enabled: false, publishing: { enabled: false } });
    // The earlier version had removed them.
    expect(getHomeAssistantDevice()!.publishedTopics).toBeNull();
    expect(listCleanups()).toEqual([]);
  });

  test("removes channels that were only there for Home Assistant", () => {
    const id = addOldChannel({ homeAssistantEnabled: true, publishEvents: false }, { enabled: 0 });
    getDb().insert(schedules).values({
      name: "Digest",
      type: "notification_digest",
      config: JSON.stringify({ cron: "0 8 * * *", notificationIds: [id] }),
    }).run();
    migrateMqttSetups();
    expect(channel(id)).toBeUndefined();
    const digest = getDb().select().from(schedules).where(eq(schedules.name, "Digest")).get()!;
    expect(JSON.parse(digest.config).notificationIds).toEqual([]);
    expect(setup()).toMatchObject({ id, enabled: false });
  });

  test("a channel that published nothing does not start to", () => {
    const id = addOldChannel({ publishEvents: false, topic: "" });
    migrateMqttSetups();
    expect(channel(id)!.enabled).toBe(0);
    expect(setup()).toBeUndefined();
  });

  test.each([
    [["updates"], false, null],
    [["unreachable", "appUpdates"], true, null],
    [["appUpdates"], true, []],
    [["rebootRequired"], false, []],
  ])("the events %j chose what Home Assistant shows", (notifyOn, publishApp, systemIds) => {
    addOldChannel({ homeAssistantEnabled: true }, { notifyOn: JSON.stringify(notifyOn) });
    migrateMqttSetups();
    expect(setup()).toMatchObject({ publishing: { publishApp, systemIds } });
  });

  test("a setup without a name is called like its channel", () => {
    addOldChannel({ homeAssistantEnabled: true, deviceName: undefined }, { name: "Old channel" });
    migrateMqttSetups();
    expect(setup()!.name).toBe("Old channel");
  });

  test("channels with the same address and login share the connection", () => {
    const ids = [
      addOldChannel({ username: "other", clientId: "other" }, { enabled: 0 }),
      addOldChannel({ qos: 0 }),
      addOldChannel({ clientId: "one", brokerUrl: `${URL}/` }),
      addOldChannel({ clientId: "two" }),
    ];
    migrateMqttSetups();
    expect(getMqttBroker()).toMatchObject({ url: URL, username: "ops", clientId: "one", qos: 1 });
    expect(ids.map((id) => channel(id)!.enabled)).toEqual([0, 1, 1, 1]);
  });

  test("turns off channels with another login on the same broker", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const ids = [
      {}, { username: "other" }, { username: "" }, { password: getEncryptor().encrypt("another-secret") },
      { brokerUrl: "mqtt://ops:broker-secret@broker.example.com:1883" },
    ].map((config) => addOldChannel(config));
    const device = addOldChannel({ username: "other", homeAssistantEnabled: true }, { enabled: 0 });
    migrateMqttSetups();
    expect(getMqttBroker()).toMatchObject({ url: URL, username: "ops" });
    expect(ids.map((id) => channel(id)!.enabled)).toEqual([1, 0, 0, 0, 1]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("another broker or login"), { notification: "Ops", url: URL });
    expect(channel(device)!.enabled).toBe(0);
    expect(setup()).toBeUndefined();
  });

  test.each(["in the notifications", "in Settings"])("waits for the right key to compare passwords %s", (where) => {
    const [rightKey, wrongKey] = [0, 1].map(() => randomBytes(32).toString("base64"));
    initEncryptor(rightKey);
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const ids = [0, 1].map(() => {
      const id = addOldChannel();
      if (where === "in Settings") {
        const { username, password } = configOf(id);
        const broker = getDb().insert(mqttBrokers).values({ url: URL, username, encryptedPassword: password }).returning().get();
        getDb().update(notifications).set({ config: JSON.stringify({ brokerId: broker.id, topic: "a" }) })
          .where(eq(notifications.id, id)).run();
      }
      return id;
    });
    const state = () => JSON.stringify([getDb().select().from(notifications).all(), getDb().select().from(mqttBrokers).all()]);
    const before = state();

    initEncryptor(wrongKey);
    migrateMqttSetups();
    expect(state()).toBe(before);
    expect(error).toHaveBeenCalledWith(expect.anything(), { error: expect.stringContaining("Restore the key") });

    initEncryptor(rightKey);
    migrateMqttSetups();
    expect(ids.map((id) => channel(id)!.enabled)).toEqual([1, 1]);
    expect(getDb().select().from(mqttBrokers).all()).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("an outdated password of a channel that is turned off holds up nothing", () => {
    const outdated = getEncryptor().encrypt("broker-secret");
    initEncryptor(randomBytes(32).toString("base64"));
    const off = addOldChannel({ password: outdated }, { enabled: 0 });
    const on = addOldChannel();
    migrateMqttSetups();
    expect([off, on].map((id) => channel(id)!.enabled)).toEqual([0, 1]);
    expect(configOf(off)).toEqual({ topic: "ludash/events", retainEvents: false });
    expect(decryptBrokerPassword(getMqttBroker()!.encryptedPassword)).toBe("broker-secret");
  });

  test("does not log secrets in a broker URL", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    addOldChannel();
    addOldChannel({ brokerUrl: "wss://me:login-secret@other.example.com:8443/path-secret?token=query-secret" });
    addOldChannel({ brokerUrl: "not a url: secret" });
    migrateMqttSetups();
    expect(warn.mock.calls.map(([, details]) => details)).toEqual([
      { notification: "Ops", url: "wss://other.example.com:8443" },
      { notification: "Ops", url: null },
    ]);
  });

  test("takes a login out of the broker URL, where it was used first", () => {
    addOldChannel({ brokerUrl: "mqtt://me:p%40ss@broker.example.com:1883" });
    migrateMqttSetups();
    const broker = getMqttBroker()!;
    expect(broker).toMatchObject({ url: URL, username: "me" });
    expect(decryptBrokerPassword(broker.encryptedPassword)).toBe("p@ss");
  });

  test("keeps a password that cannot be opened now", () => {
    const password = getEncryptor().encrypt("broker-secret");
    addOldChannel({ password });
    initEncryptor(randomBytes(32).toString("base64"));
    migrateMqttSetups();
    expect(getMqttBroker()!.encryptedPassword).toBe(password);
  });

  test("a WebSocket broker with another path or query is another broker", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const ids = [
      "wss://sample.test/TeamA?key=A", "WSS://Sample.TEST:443/TeamA?key=A", "wss://sample.test/teama?key=A",
      "wss://sample.test/TeamA?key=a", "wss://sample.test:8443/TeamA?key=A",
    ].map((brokerUrl) => addOldChannel({ brokerUrl }));
    migrateMqttSetups();
    expect(ids.map((id) => channel(id)!.enabled)).toEqual([1, 1, 0, 0, 0]);
  });

  describe("when there were several brokers in Settings", () => {
    beforeEach(() => {
      vi.spyOn(logger, "warn").mockImplementation(() => {});
    });

    const addBroker = (url: string, values: Partial<typeof mqttBrokers.$inferInsert> = {}) =>
      getDb().insert(mqttBrokers).values({ url, ...values }).returning().get().id;
    const addDevice = (brokerId: number, values: Partial<typeof homeAssistantDevices.$inferInsert> = {}) =>
      getDb().insert(homeAssistantDevices).values({
        brokerId, name: "Servers", discoveryPrefix: "homeassistant", baseTopic: "ludash", payloadInstall: "install", ...values,
      }).returning().get().id;
    const addChannel = (config: object, enabled = 1) =>
      getDb().insert(notifications).values({
        name: "Ops", type: "mqtt", enabled, config: JSON.stringify({ topic: "ludash/events", retainEvents: true, ...config }),
      }).returning().get().id;
    const enabledOf = (ids: number[]) => ids.map((id) => channel(id)!.enabled);

    test("keeps the broker of Home Assistant, and turns off what goes to another one", () => {
      const other = addBroker("mqtt://other.example.com");
      const home = addBroker(URL, { username: "ops" });
      const device = addDevice(home, { commandsEnabled: 1, publishedTopics: '["ludash/a"]' });
      const ids = [other, home, null, 99, undefined].map((brokerId) => addChannel({ brokerId }));
      migrateMqttSetups();

      expect(getDb().select().from(mqttBrokers).all()).toMatchObject([{ id: home, url: URL, username: "ops" }]);
      expect(getHomeAssistantDevice()).toMatchObject({ id: device, brokerId: home, commandsEnabled: 1, publishedTopics: '["ludash/a"]' });
      expect(enabledOf(ids)).toEqual([0, 1, 0, 0, 0]);
      for (const id of ids) expect(configOf(id)).toEqual({ topic: "ludash/events", retainEvents: true });
      expect(listCleanups()).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("was turned off"),
        { notification: "Ops", url: "mqtt://other.example.com" });
    });

    test("keeps the first device that is turned on, and removes the others from their brokers", () => {
      const first = addBroker("mqtt://other.example.com", { username: "me", encryptedPassword: "secret" });
      const second = addBroker(URL);
      addDevice(first, { enabled: 0 });
      const kept = addDevice(second);
      const same = addDevice(second, { publishedTopics: '["ludash/same"]' });
      const elsewhere = addDevice(first, { publishedTopics: '["ludash/elsewhere"]' });
      migrateMqttSetups();
      expect(getDb().select().from(homeAssistantDevices).all()).toMatchObject([{ id: kept, brokerId: second }]);
      expect(listCleanups()).toMatchObject([
        { deviceId: same, url: URL, topics: '["ludash/same"]' },
        { deviceId: elsewhere, url: "mqtt://other.example.com", username: "me", encryptedPassword: "secret", topics: '["ludash/elsewhere"]' },
      ]);
    });

    test("without Home Assistant, keeps the broker of the first notification that is turned on", () => {
      const first = addBroker("mqtt://other.example.com");
      const second = addBroker(URL, { username: "ops", qos: 0 });
      const same = addBroker(`${URL}/`, { username: "ops", clientId: "one", qos: 1 });
      const ids = [addChannel({ brokerId: first }, 0), addChannel({ brokerId: second }), addChannel({ brokerId: same })];
      migrateMqttSetups();
      expect(getDb().select().from(mqttBrokers).all()).toMatchObject([{ id: second, url: URL, clientId: "one", qos: 1 }]);
      expect(enabledOf(ids)).toEqual([0, 1, 1]);
    });

    test("turns off notifications with another login on the same broker", () => {
      const secret = (value: string) => ({ username: "ops", encryptedPassword: getEncryptor().encrypt(value) });
      const kept = addBroker(URL, secret("one"));
      const brokers = [kept, addBroker(URL, secret("one")), addBroker(URL, secret("two")), addBroker(URL, { username: "other" })];
      const ids = brokers.map((brokerId) => addChannel({ brokerId }));
      migrateMqttSetups();
      expect(getDb().select().from(mqttBrokers).all()).toMatchObject([{ id: kept }]);
      expect(enabledOf(ids)).toEqual([1, 1, 0, 0]);
      expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    test("changes nothing but the config when there was only one of each", () => {
      const broker = addBroker(URL);
      addDevice(broker);
      const id = addChannel({ brokerId: broker });
      const setups = () => JSON.stringify([getMqttBroker(), getHomeAssistantDevice()]);
      const before = setups();
      migrateMqttSetups();
      expect(setups()).toBe(before);
      expect(channel(id)!.enabled).toBe(1);
      expect(configOf(id)).toEqual({ topic: "ludash/events", retainEvents: true });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    test("publishes and forgets nothing while it fails", async () => {
      const other = addBroker("mqtt://other.example.com");
      const home = addBroker(URL);
      const device = addDevice(home, { publishedTopics: '["ludash/a"]' });
      const id = addChannel({ brokerId: other });
      const stored = channel(id)!.config;
      vi.spyOn(logger, "error").mockImplementation(() => {});
      getDb().run("CREATE TRIGGER broken BEFORE DELETE ON mqtt_brokers BEGIN SELECT RAISE(ABORT, 'broken'); END");
      migrateMqttSetups();
      expect(logger.error).toHaveBeenCalled();

      listNotifications();
      expect(channel(id)!.config).toBe(stored);
      expect(await testNotification(id)).toMatchObject({ success: false, error: expect.stringContaining("Settings") });
      // The first broker is not the one of the device.
      expect(getEnabledDevice()).toBeUndefined();
      rememberLeftovers();
      expect(listCleanups()).toEqual([]);

      getDb().run("DROP TRIGGER broken");
      migrateMqttSetups();
      expect(getMqttBroker()).toMatchObject({ id: home });
      expect(getEnabledDevice()).toMatchObject({ id: device, publishedTopics: '["ludash/a"]' });
      expect(channel(id)!.enabled).toBe(0);
    });
  });

  test("loses nothing when it fails", () => {
    const id = addOldChannel({ homeAssistantEnabled: true });
    const stored = channel(id)!.config;
    vi.spyOn(logger, "error").mockImplementation(() => {});
    getDb().run("ALTER TABLE home_assistant_devices RENAME TO broken");
    migrateMqttSetups();
    expect(logger.error).toHaveBeenCalled();
    expect(getMqttBroker()).toBeUndefined();

    // Listing cleans up the configs of other channels, and never shows the password.
    expect(JSON.stringify(listNotifications())).not.toContain("password");
    expect(channel(id)!.config).toBe(stored);

    getDb().run("ALTER TABLE broken RENAME TO home_assistant_devices");
    migrateMqttSetups();
    expect(setup()).toMatchObject({ id });
  });
});
