import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHash, randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase, openExistingDatabase } from "../../server/db";
import { apiTokens, credentials, dashboardGroups, notifications, schedules, telegramLinks, settings, systems, users } from "../../server/db/schema";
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
