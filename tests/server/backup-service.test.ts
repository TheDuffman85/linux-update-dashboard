import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHash, randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase, openExistingDatabase } from "../../server/db";
import { apiTokens, credentials, dashboardGroups, homeAssistantDevices, mqttBrokers, mqttCleanups, notifications, schedules, telegramLinks, settings, systems, users } from "../../server/db/schema";
import { CredentialEncryptor, getEncryptor, initEncryptor } from "../../server/security";
import {
  BackupError,
  applyPendingRestore,
  backupFileName,
  cancelPendingRestore,
  choosePendingRestoreParts,
  createBackupArchive,
  decryptBackup,
  encryptBackup,
  getPendingRestore,
  openBackup,
  readTar,
  stagePendingRestore,
  writeTar,
} from "../../server/services/backup-service";
import { getMqttBroker } from "../../server/services/mqtt/brokers";
import { getHomeAssistantDevice } from "../../server/services/mqtt/home-assistant";
import { listTelegramLinks } from "../../server/services/telegram/links";
import { getTelegramBotSettings } from "../../server/services/telegram/settings";
import { RESTORE_PARTS } from "../../shared/backup";
import { parseCliArgs } from "../../server/cli/args";
import { backupCommand, restoreCommand } from "../../server/cli/backup-commands";

const PASSWORD = "correct horse battery";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) }, out, err };
}

function addSystem(name: string, extra: Partial<typeof systems.$inferInsert> = {}): number {
  return getDb().insert(systems).values({
    name,
    hostname: `${name}.invalid`,
    port: 22,
    authType: "password",
    username: "root",
    ...extra,
  } as typeof systems.$inferInsert).returning().get().id;
}

function addSchedule(name: string, systemIds: number[]): void {
  getDb().insert(schedules).values({
    name,
    type: "check",
    config: "{}",
    systemIds: JSON.stringify(systemIds),
  } as typeof schedules.$inferInsert).run();
}

function addUser(username: string): number {
  return getDb().insert(users).values({ username, passwordHash: "x", role: "admin" } as typeof users.$inferInsert)
    .returning().get().id;
}

function systemNames(): string[] {
  return getDb().select().from(systems).all().map((system) => system.name).sort();
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof BackupError) return error.code;
    throw error;
  }
  return undefined;
}

describe("backups", () => {
  let tempDir: string;
  let dbPath: string;
  let key: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-backup-"));
    dbPath = join(tempDir, "dashboard.db");
    key = randomBytes(32).toString("base64");
    initEncryptor(key);
    initDatabase(dbPath);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Stages `data`, chooses `parts`, and restarts as the dashboard would. */
  function restore(data: Buffer, parts: readonly string[] = RESTORE_PARTS) {
    stagePendingRestore(data, PASSWORD, dbPath);
    choosePendingRestoreParts(dbPath, [...parts]);
    closeDatabase();
    const outcome = applyPendingRestore(dbPath);
    openExistingDatabase(dbPath);
    return outcome;
  }

  test("writes and reads tar archives", () => {
    const entries = [
      { name: "a.json", data: Buffer.from("{}") },
      { name: "b.bin", data: randomBytes(1500) },
    ];
    const files = readTar(writeTar(entries));
    expect([...files.keys()]).toEqual(["a.json", "b.bin"]);
    expect(files.get("b.bin")!.equals(entries[1].data)).toBe(true);
  });

  test("names backups after the time they were taken", () => {
    expect(backupFileName(new Date("2026-03-04T05:06:07.890Z"))).toBe("ludash-backup-20260304T050607Z.ludashbackup");
  });

  test("encrypts backups with their password", () => {
    const encrypted = encryptBackup(Buffer.from("payload"), PASSWORD);
    expect(encrypted.includes(Buffer.from("payload"))).toBe(false);
    expect(decryptBackup(encrypted, PASSWORD).toString()).toBe("payload");
    expect(codeOf(() => decryptBackup(encrypted, "another password"))).toBe("wrong_password");

    const tampered = Buffer.from(encrypted);
    tampered[tampered.length - 1] ^= 1;
    expect(codeOf(() => decryptBackup(tampered, PASSWORD))).toBe("wrong_password");
    expect(codeOf(() => decryptBackup(Buffer.from("not a backup at all"), PASSWORD))).toBe("invalid_archive");
  });

  test("refuses short passwords", async () => {
    await expect(createBackupArchive("short")).rejects.toMatchObject({ code: "weak_password" });
  });

  test("restores everything over newer data", async () => {
    const groupId = getDb().insert(dashboardGroups).values({ name: "Production" } as never).returning().get().id;
    addSystem("web-01", { dashboardGroupId: groupId });
    addSystem("db-01", { dashboardGroupId: groupId });
    const backup = await createBackupArchive(PASSWORD);
    expect(backup.filename).toMatch(/^ludash-backup-\d{8}T\d{6}Z\.ludashbackup$/);
    expect(openBackup(backup.data, PASSWORD).manifest.format).toBe(1);

    addSystem("added-later");
    const outcome = restore(backup.data);

    expect(outcome.status).toBe("restored");
    expect(systemNames()).toEqual(["db-01", "web-01"]);
    if (outcome.status === "restored") expect(existsSync(join(outcome.keptDir, "dashboard.db"))).toBe(true);
    expect(getPendingRestore(dbPath)).toBeNull();
  });

  test("restores only the chosen parts", async () => {
    addSystem("web-01");
    addSchedule("Nightly", []);
    getDb().update(settings).set({ value: "de" }).where(eq(settings.key, "language")).run();
    const backup = await createBackupArchive(PASSWORD);

    addSystem("added-later");
    addSchedule("Added later", []);
    getDb().update(settings).set({ value: "fr" }).where(eq(settings.key, "language")).run();
    restore(backup.data, ["schedules", "settings"]);

    expect(systemNames()).toEqual(["added-later", "web-01"]);
    const scheduleNames = getDb().select().from(schedules).all().map((s) => s.name);
    expect(scheduleNames).toContain("Nightly");
    expect(scheduleNames).not.toContain("Added later");
    expect(getDb().select().from(settings).where(eq(settings.key, "language")).get()?.value).toBe("de");
  });

  test("links restored schedules to the current systems when the systems are kept", async () => {
    const webId = addSystem("web-01");
    const goneId = addSystem("gone");
    addSchedule("Nightly", [webId, goneId]);
    const backup = await createBackupArchive(PASSWORD);

    // The same machine, added again with another id; the other one is gone.
    getDb().delete(systems).run();
    addSystem("filler");
    const newWebId = addSystem("web-01");
    restore(backup.data, ["schedules"]);

    const nightly = getDb().select().from(schedules).where(eq(schedules.name, "Nightly")).get()!;
    expect(JSON.parse(nightly.systemIds!)).toEqual([newWebId]);
  });

  test("links kept schedules and Telegram connections to the restored systems", async () => {
    addSystem("other");
    const webInBackup = addSystem("web-01");
    const backup = await createBackupArchive(PASSWORD);
    getDb().delete(systems).run();
    getDb().run("DELETE FROM sqlite_sequence");
    const webId = addSystem("web-01");
    const goneId = addSystem("gone");
    // The backup has other machines with these IDs.
    expect([webId, goneId]).toEqual([webInBackup - 1, webInBackup]);
    addSchedule("Nightly", [webId, goneId]);
    getDb().insert(telegramLinks)
      .values({ userId: addUser("admin"), telegramUserId: "55", systemIds: JSON.stringify([goneId, webId]) }).run();

    restore(backup.data, ["systems"]);
    expect(getDb().select().from(schedules).where(eq(schedules.name, "Nightly")).get()!.systemIds).toBe(JSON.stringify([webInBackup]));
    expect(listTelegramLinks()[0].systemIds).toBe(JSON.stringify([webInBackup]));
  });

  test("does not guess which system is meant when several look the same", async () => {
    const same = { hostname: "host.invalid" };
    const root = addSystem("twin", { ...same, username: "root" });
    const ops = addSystem("twin", { ...same, username: "ops" });
    const jumpA = addSystem("jump", { ...same, port: 2222 });
    const jumpB = addSystem("jump", { ...same, port: 2222, proxyJumpSystemId: root });
    addSchedule("Root", [root, jumpA]);
    addSchedule("Ops", [ops, jumpB]);
    const backup = await createBackupArchive(PASSWORD);
    const listOf = (name: string) => getDb().select().from(schedules).where(eq(schedules.name, name)).get()!.systemIds;
    for (const part of ["schedules", "systems"]) {
      restore(backup.data, [part]);
      expect([listOf("Root"), listOf("Ops")]).toEqual([`[${root}]`, `[${ops}]`]);
    }
  });

  test("encrypts the secrets again with the key of the instance that restores", async () => {
    getDb().update(settings).set({ value: getEncryptor().encrypt("oidc-secret") })
      .where(eq(settings.key, "oidc_client_secret")).run();
    getDb().insert(credentials).values({
      name: "Deploy key",
      kind: "secret",
      payload: JSON.stringify({ value: getEncryptor().encrypt("credential-secret") }),
    } as typeof credentials.$inferInsert).run();
    const backup = await createBackupArchive(PASSWORD);

    // Another instance, with another key, restores it.
    closeDatabase();
    rmSync(dbPath, { force: true });
    const otherKey = "a passphrase for the other instance";
    initEncryptor(otherKey);
    initDatabase(dbPath);
    restore(backup.data);

    const other = new CredentialEncryptor(otherKey);
    const oidcSecret = getDb().select().from(settings).where(eq(settings.key, "oidc_client_secret")).get()!.value;
    expect(other.decrypt(oidcSecret)).toBe("oidc-secret");
    const payload = JSON.parse(getDb().select().from(credentials).get()!.payload);
    expect(other.decrypt(payload.value)).toBe("credential-secret");
    expect(() => new CredentialEncryptor(key).decrypt(oidcSecret)).toThrow();
  });

  test("signs everyone out when the accounts are restored", async () => {
    const adminId = addUser("admin");
    const backup = await createBackupArchive(PASSWORD);
    getDb().update(users).set({ sessionVersion: 7 }).where(eq(users.id, adminId)).run();

    restore(backup.data, ["users"]);

    expect(getDb().select().from(users).get()!.sessionVersion).toBeGreaterThan(7);
  });

  describe("Telegram", () => {
    const BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXyz_12345";
    const chatConfig = () => JSON.parse(getDb().select().from(notifications).get()!.config);

    /** Turns the setup into one of an earlier version: a bot per channel, with an API token for its commands. */
    function addOldTelegramSetup(userId: number, systemIds: number[]): void {
      const token = "ludash_command_token";
      getDb().run("DROP TABLE telegram_links");
      getDb().run("DROP TABLE telegram_bot");
      const commandApiTokenId = getDb().insert(apiTokens).values({
        userId,
        name: "Telegram bot: Ops",
        tokenHash: createHash("sha256").update(token).digest("hex"),
        permissions: '["updates:check"]',
      }).returning().get().id;
      getDb().insert(notifications).values({
        name: "Ops",
        type: "telegram",
        enabled: 1,
        notifyOn: '["updates"]',
        systemIds: JSON.stringify(systemIds),
        config: JSON.stringify({
          telegramBotToken: getEncryptor().encrypt(BOT_TOKEN),
          chatId: "55",
          chatBindingStatus: "bound",
          commandsEnabled: true,
          commandApiTokenEncrypted: getEncryptor().encrypt(token),
          commandApiTokenId,
        }),
      }).run();
    }

    test("moves the setup of an earlier version when its backup is restored", async () => {
      const systemId = addSystem("web-01");
      addOldTelegramSetup(addUser("admin"), [systemId]);
      const backup = await createBackupArchive(PASSWORD);

      expect(restore(backup.data).status).toBe("restored");
      expect(getTelegramBotSettings()).toMatchObject({ botToken: BOT_TOKEN, commandsEnabled: true });
      expect(chatConfig()).toEqual({ chatId: "55" });
      expect(listTelegramLinks()).toEqual([expect.objectContaining({ telegramUserId: "55", systemIds: `[${systemId}]` })]);
      expect(getDb().select().from(apiTokens).all()).toEqual([]);
    });

    test.each([["notifications", 0], ["users", 1]] as const)("restores only the %s of an earlier version", async (part, links) => {
      const systemId = addSystem("web-01");
      addOldTelegramSetup(addUser("admin"), [systemId]);
      const backup = await createBackupArchive(PASSWORD);
      closeDatabase();
      dbPath = join(tempDir, "other.db");
      initDatabase(dbPath);
      addUser("admin");
      addSystem("other");
      addSystem("web-01");

      expect(restore(backup.data, [part]).status).toBe("restored");
      expect(getTelegramBotSettings().botToken).toBe(part === "notifications" ? BOT_TOKEN : null);
      expect(listTelegramLinks()).toHaveLength(links);
      if (part === "notifications") expect(chatConfig()).toEqual({ chatId: "55" });
    });
  });

  test.each([[[...RESTORE_PARTS]], [["notifications"]]])("moves the MQTT setup of an earlier version when restoring %j", async (parts) => {
    const systemId = addSystem("web-01");
    getDb().run("DROP TABLE home_assistant_devices");
    getDb().run("DROP TABLE mqtt_brokers");
    getDb().insert(notifications).values({
      id: 7,
      name: "HA",
      type: "mqtt",
      notifyOn: '["updates"]',
      systemIds: `[${systemId}]`,
      config: JSON.stringify({
        brokerUrl: "mqtt://broker.example.com",
        password: getEncryptor().encrypt("broker-secret"),
        topic: "ludash/events",
        homeAssistantEnabled: true,
      }),
    }).run();
    const backup = await createBackupArchive(PASSWORD);
    expect(stagePendingRestore(backup.data, PASSWORD, dbPath).summary.counts)
      .toMatchObject({ notifications: 1, homeAssistant: true });
    closeDatabase();
    dbPath = join(tempDir, "other.db");
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(dbPath);
    addSystem("other");
    const currentId = addSystem("web-01");

    expect(restore(backup.data, parts).status).toBe("restored");
    const broker = getMqttBroker()!;
    expect(getEncryptor().decrypt(broker.encryptedPassword!)).toBe("broker-secret");
    expect(getHomeAssistantDevice()).toMatchObject({
      id: 7,
      brokerId: broker.id,
      systemIds: `[${parts.length === 1 ? currentId : systemId}]`,
    });
    expect(JSON.parse(getDb().select().from(notifications).get()!.config))
      .toEqual({ topic: "ludash/events", retainEvents: false });
  });

  test.each([["notifications", 1], ["systems", 0]] as const)(
    "restoring %s of an earlier version removes the Home Assistant setups that are left out",
    async (part, expected) => {
      const now = new Date().toISOString();
      const connection = { url: "mqtt://broker.example.com", keepaliveSeconds: 60, connectTimeoutMs: 10_000, qos: 1 };
      // Says what was on the broker when the backup was taken.
      getDb().insert(mqttCleanups).values({ ...connection, deviceId: 3, topics: '["ludash/old"]', createdAt: now }).run();
      for (const id of [7, 8]) {
        getDb().insert(notifications).values({
          id,
          name: `HA ${id}`,
          type: "mqtt",
          notifyOn: '["updates","appUpdates"]',
          config: JSON.stringify({
            brokerUrl: connection.url,
            password: getEncryptor().encrypt("broker-secret"),
            homeAssistantEnabled: true,
            publishEvents: false,
          }),
        }).run();
      }
      const backup = await createBackupArchive(PASSWORD);
      closeDatabase();
      dbPath = join(tempDir, "other.db");
      initEncryptor(randomBytes(32).toString("base64"));
      initDatabase(dbPath);
      getDb().insert(mqttCleanups).values({ ...connection, deviceId: 4, topics: '["ludash/current"]', createdAt: now }).run();

      expect(restore(backup.data, [part]).status).toBe("restored");
      expect(getHomeAssistantDevice()?.id).toBe(expected ? 7 : undefined);
      const [current, ...added] = getDb().select().from(mqttCleanups).all();
      expect(current).toMatchObject({ deviceId: 4, topics: '["ludash/current"]' });
      expect(added).toHaveLength(expected);
      if (expected) {
        expect(added[0]).toMatchObject({ ...connection, deviceId: 8 });
        expect(JSON.parse(added[0].topics)).toContain("homeassistant/update/ludash_8_app_update/config");
        expect(getEncryptor().decrypt(added[0].encryptedPassword!)).toBe("broker-secret");
      }
    },
  );

  test.each([
    ["notifications", '["ludash/a"]', 1],
    ["notifications", "[]", 0],
    ["notifications", null, 0],
    ["systems", '["ludash/a"]', 0],
  ] as const)(
    "restoring %s remembers what a replaced Home Assistant setup left on its broker: %j",
    async (part, publishedTopics, expected) => {
      const backup = await createBackupArchive(PASSWORD);
      const encryptedPassword = getEncryptor().encrypt("broker-secret");
      const broker = getDb().insert(mqttBrokers)
        .values({ url: "mqtt://broker.example.com", username: "ops", encryptedPassword }).returning().get();
      getDb().insert(homeAssistantDevices).values({
        brokerId: broker.id,
        name: "HA",
        discoveryPrefix: "homeassistant",
        baseTopic: "ludash",
        payloadInstall: "install",
        publishedTopics,
      }).run();

      expect(restore(backup.data, [part]).status).toBe("restored");
      const cleanups = getDb().select().from(mqttCleanups).all();
      expect(cleanups).toHaveLength(expected);
      expect(getHomeAssistantDevice() === undefined).toBe(part === "notifications");
      if (expected) {
        expect(cleanups[0]).toMatchObject({
          deviceId: 1, url: broker.url, username: "ops", encryptedPassword, qos: 1, topics: '["ludash/a"]',
        });
      }
    },
  );

  test("checks the backup when it is uploaded, and waits for the parts to be chosen", async () => {
    const backup = await createBackupArchive(PASSWORD);
    expect(codeOf(() => stagePendingRestore(backup.data, "wrong password", dbPath))).toBe("wrong_password");
    expect(codeOf(() => stagePendingRestore(Buffer.from("nope"), PASSWORD, dbPath))).toBe("invalid_archive");
    expect(getPendingRestore(dbPath)).toBeNull();

    const pending = stagePendingRestore(backup.data, PASSWORD, dbPath);
    expect(pending.parts).toBeNull();
    expect(codeOf(() => choosePendingRestoreParts(dbPath, []))).toBe("invalid_parts");
    expect(codeOf(() => choosePendingRestoreParts(dbPath, ["systems", "nope"]))).toBe("invalid_parts");
    expect(choosePendingRestoreParts(dbPath, ["settings", "systems"]).parts).toEqual(["systems", "settings"]);

    expect(cancelPendingRestore(dbPath)).toBe(true);
    expect(getPendingRestore(dbPath)).toBeNull();
    expect(codeOf(() => choosePendingRestoreParts(dbPath, ["systems"]))).toBe("no_pending_restore");
  });

  test("discards an upload whose parts were never chosen", async () => {
    addSystem("web-01");
    stagePendingRestore((await createBackupArchive(PASSWORD)).data, PASSWORD, dbPath);
    addSystem("added-later");
    closeDatabase();

    expect(applyPendingRestore(dbPath).status).toBe("discarded");
    openExistingDatabase(dbPath);
    expect(systemNames()).toEqual(["added-later", "web-01"]);
  });

  test("keeps the current data and sets the backup aside when the restore fails", async () => {
    addSystem("web-01");
    stagePendingRestore((await createBackupArchive(PASSWORD)).data, PASSWORD, dbPath);
    choosePendingRestoreParts(dbPath, ["systems"]);
    writeFileSync(join(tempDir, "restore-pending", "dashboard.db"), "damaged");
    addSystem("added-later");
    closeDatabase();

    expect(applyPendingRestore(dbPath).status).toBe("failed");
    expect(readdirSync(tempDir).some((name) => name.startsWith("restore-failed-"))).toBe(true);
    expect(existsSync(join(tempDir, "restore-pending"))).toBe(false);

    openExistingDatabase(dbPath);
    expect(systemNames()).toEqual(["added-later", "web-01"]);
  });

  describe("command line", () => {
    test("parses backup and restore", () => {
      expect(parseCliArgs(["backup"])).toEqual({ command: "backup", output: null, passwordFile: null });
      expect(parseCliArgs(["backup", "--output", "/tmp/x", "--password-file", "/run/pw"])).toEqual({
        command: "backup",
        output: "/tmp/x",
        passwordFile: "/run/pw",
      });
      expect(parseCliArgs(["restore", "x", "--force"])).toEqual({
        command: "restore",
        file: "x",
        force: true,
        parts: [...RESTORE_PARTS],
        passwordFile: null,
      });
      expect(parseCliArgs(["restore", "x", "--only", "settings, systems"])).toMatchObject({ parts: ["systems", "settings"] });
      expect(parseCliArgs(["restore", "x", "--only", "systems,nope"])).toMatchObject({ error: expect.stringContaining("unknown: nope") });
      expect(parseCliArgs(["restore"])).toEqual({ error: "restore needs exactly one backup file" });
      expect(parseCliArgs(["backup", "--force"])).toEqual({ error: "--force only applies to restore" });
      expect(parseCliArgs(["backup", "--only", "systems"])).toEqual({ error: "--only only applies to restore" });
      expect(parseCliArgs(["list-users", "--password-file", "x"])).toEqual({
        error: "--password-file only applies to backup and restore",
      });
    });

    test("writes a backup without overwriting one", async () => {
      const output = join(tempDir, "out.ludashbackup");
      expect(await backupCommand({ dbPath, output, password: PASSWORD }, capture().io)).toBe(0);
      expect(openBackup(readFileSync(output), PASSWORD).manifest.format).toBe(1);

      const second = capture();
      expect(await backupCommand({ dbPath, output, password: PASSWORD }, second.io)).toBe(1);
      expect(second.err.join("\n")).toContain("already exists");

      const weak = capture();
      expect(await backupCommand({ dbPath, output: join(tempDir, "weak"), password: "short" }, weak.io)).toBe(1);
    });

    test("restores only while the dashboard is stopped, unless forced", async () => {
      addSystem("web-01");
      const file = join(tempDir, "backup.ludashbackup");
      writeFileSync(file, (await createBackupArchive(PASSWORD)).data);
      addSystem("added-later");
      closeDatabase();

      const options = {
        dbPath,
        file,
        force: false,
        parts: [...RESTORE_PARTS],
        password: PASSWORD,
        port: 3001,
      };
      const running = capture();
      expect(await restoreCommand(options, running.io, async () => true)).toBe(1);
      expect(running.err.join("\n")).toContain("Stop it before restoring");

      expect(await restoreCommand({ ...options, force: true }, capture().io, async () => true)).toBe(0);
      openExistingDatabase(dbPath);
      expect(systemNames()).toEqual(["web-01"]);
    });

    test("explains why a backup cannot be restored", async () => {
      const file = join(tempDir, "backup.ludashbackup");
      writeFileSync(file, (await createBackupArchive(PASSWORD)).data);
      closeDatabase();

      const result = capture();
      const options = {
        dbPath,
        file,
        force: false,
        parts: [...RESTORE_PARTS],
        password: "not the password",
        port: 3001,
      };
      expect(await restoreCommand(options, result.io, async () => false)).toBe(1);
      expect(result.err.join("\n")).toContain("password is wrong");
      expect(existsSync(join(tempDir, "restore-pending"))).toBe(false);
    });
  });
});
