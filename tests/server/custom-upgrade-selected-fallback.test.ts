import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { credentials, systems, updateCache, updateHistory } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { initSSHManager } from "../../server/ssh/connection";
import { applyUpgradeAll, getUpgradeAllCommandSnapshot } from "../../server/services/update-service";
import { importCustomPackageManagerBundle } from "../../server/services/script-service";
import { createSystem } from "../../server/services/system-service";

function importDockcheckBundle() {
  return importCustomPackageManagerBundle({
    format: "ludash.custom-package-manager.v1",
    exportedAt: "2026-12-21T00:00:00.000Z",
    packageManager: {
      name: "dockcheck",
      label: "Dockcheck",
      parserConfig: null,
      configEntries: [],
    },
    scripts: [
      {
        name: "Update selected Dockcheck containers",
        description: "Updates the selected containers by name.",
        type: "package_manager",
        operation: "upgrade_selected",
        pkgManager: "dockcheck",
        isDefault: true,
        steps: [{ label: "Update selected containers", command: "dockcheck upgrade {{packages}}" }],
        parserConfig: null,
        systemInfoConfig: null,
        sourceScriptId: null,
      },
    ],
  });
}

function createDockcheckSystem(): number {
  const db = getDb();
  const encryptor = getEncryptor();
  const credentialId = db.insert(credentials).values({
    name: "Test password",
    kind: "usernamePassword",
    payload: JSON.stringify({
      username: "testuser",
      password: encryptor.encrypt("testpass"),
    }),
  }).returning({ id: credentials.id }).get().id;

  const systemId = createSystem({
    name: "Dockcheck host",
    hostname: "127.0.0.1",
    port: 22,
    credentialId,
    sudoPassword: "testpass",
    hostKeyVerificationEnabled: false,
  });

  db.update(systems)
    .set({
      pkgManager: "dockcheck",
      detectedPkgManagers: JSON.stringify(["dockcheck"]),
    })
    .where(eq(systems.id, systemId))
    .run();

  return systemId;
}

function seedCachedUpdate(systemId: number, packageName: string) {
  getDb().insert(updateCache).values({
    systemId,
    pkgManager: "dockcheck",
    packageName,
    currentVersion: "1.0",
    newVersion: "1.1",
    architecture: null,
    repository: null,
    isSecurity: 0,
    isKeptBack: 0,
  }).run();
}

describe("custom package managers with only an upgrade-selected script", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-custom-upgrade-selected-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("upgrades all visible updates through upgrade_selected when upgrade_all is not assigned", async () => {
    importDockcheckBundle();
    const systemId = createDockcheckSystem();
    seedCachedUpdate(systemId, "radarr");
    seedCachedUpdate(systemId, "sonarr");

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const persistentCommands: string[] = [];

    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async (
      _conn: unknown,
      command: string,
      _timeout?: number,
      _sudoPassword?: string,
      onData?: (chunk: string, stream: "stdout" | "stderr") => void,
    ) => {
      persistentCommands.push(command);
      onData?.("radarr and sonarr updated\n", "stdout");
      return { stdout: "radarr and sonarr updated", stderr: "", exitCode: 0 };
    };
    (sshManager as any).runCommand = async () => ({ stdout: "", stderr: "", exitCode: 0 });

    const snapshotCommands = getUpgradeAllCommandSnapshot(systemId).commands;
    const result = await applyUpgradeAll(systemId);

    expect(result.success, result.output).toBe(true);
    expect(persistentCommands).toEqual(["dockcheck upgrade radarr sonarr"]);

    const historyRows = getDb()
      .select()
      .from(updateHistory)
      .where(eq(updateHistory.systemId, systemId))
      .all()
      .filter((entry) => entry.action === "upgrade_all");

    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]).toMatchObject({
      status: "success",
      command: "dockcheck upgrade radarr sonarr",
    });
    expect(snapshotCommands).toEqual([
      { pkgManager: "dockcheck", command: "dockcheck upgrade radarr sonarr" },
    ]);
  });
});