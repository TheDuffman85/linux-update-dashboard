import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import type { OutputRule } from "../../shared/output-rules";
import { asc, eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import {
  credentials, hiddenUpdates, systems, updateCache, updateHistory, upgradeBatches, upgradeBatchItems,
} from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { EXIT_FILES_GONE, EXIT_MONITORING_LOST, getSSHManager, initSSHManager } from "../../server/ssh/connection";
import { OperationCancelledError } from "../../server/services/active-operation-store";
import { importCustomPackageManagerBundle } from "../../server/services/script-service";
import { createSystem } from "../../server/services/system-service";
import { applyFullUpgradeAll, applyUpgradeAll, applyUpgradePackages, getUpgradeAllCommandSnapshot } from "../../server/services/update-service";
import { createUpgradeBatch, getUpgradeBatchResults, runUpgradeBatches, waitForUpgradeBatch } from "../../server/services/upgrade-batch-service";
import { SYSTEM_INFO_OUTPUT } from "../helpers/script-harness";

const COMMANDS = {
  check_updates: "dockcheck list",
  upgrade_all: "dockcheck upgrade-everything",
  upgrade_selected: "dockcheck upgrade {{packages}}",
};

function importDockcheck(...operations: Array<keyof typeof COMMANDS>) {
  importDockcheckScripts(operations.map((operation) => ({ operation, commands: [COMMANDS[operation]] })));
}

function importDockcheckScripts(scripts: Array<{ operation: string; commands: string[]; outputRules?: OutputRule[]; updateRegex?: string }>) {
  importCustomPackageManagerBundle({
    format: "ludash.custom-package-manager.v1",
    exportedAt: "2026-12-21T00:00:00.000Z",
    packageManager: { name: "dockcheck", label: "Dockcheck", parserConfig: null, configEntries: [] },
    scripts: scripts.map(({ operation, commands, outputRules, updateRegex }) => ({
      name: `Dockcheck ${operation}`,
      description: "",
      type: "package_manager",
      operation,
      pkgManager: "dockcheck",
      isDefault: true,
      steps: commands.map((command) => ({ label: operation, command })),
      ...(outputRules ? { outputRules } : {}),
      parserConfig: updateRegex ? { updateRegex } : null,
      systemInfoConfig: null,
      sourceScriptId: null,
    })),
  });
}

/** Its check for updates succeeds with `available`. The scan for services to restart fails if it is on. */
function importCheckableDockcheck(available: string) {
  importDockcheckScripts([
    {
      operation: "check_updates",
      commands: [COMMANDS.check_updates],
      updateRegex: "^(?<packageName>\\S+) (?<currentVersion>\\S+) (?<newVersion>\\S+)$",
    },
    { operation: "upgrade_selected", commands: ["dockcheck upgrade {{package}}"] },
  ]);
  (getSSHManager() as any).runCommand = async (_conn: unknown, command: string) => ({
    stdout: command.includes(COMMANDS.check_updates)
      ? available
      : command.includes("===RESTART_SERVICES===") ? "" : SYSTEM_INFO_OUTPUT,
    stderr: "",
    exitCode: 0,
  });
}

function addSystem(name: string, hostname: string, pkgManagers: string[]): number {
  const db = getDb();
  const credentialId = db.insert(credentials).values({
    name: `${name} login`,
    kind: "usernamePassword",
    payload: JSON.stringify({ username: "testuser", password: getEncryptor().encrypt("testpass") }),
  }).returning({ id: credentials.id }).get().id;
  const systemId = createSystem({ name, hostname, port: 22, credentialId, hostKeyVerificationEnabled: false });
  db.update(systems)
    .set({ pkgManager: pkgManagers[0], detectedPkgManagers: JSON.stringify(pkgManagers) })
    .where(eq(systems.id, systemId))
    .run();
  return systemId;
}

function updateRow(systemId: number, packageName: string, pkgManager: string) {
  return {
    systemId,
    pkgManager,
    packageName,
    currentVersion: "1.0",
    newVersion: "1.1",
    architecture: null,
    repository: null,
    isSecurity: 0,
    isKeptBack: 0,
  };
}

function addUpdates(systemId: number, packageNames: string[], pkgManager = "dockcheck") {
  getDb().insert(updateCache).values(packageNames.map((name) => updateRow(systemId, name, pkgManager))).run();
}

function getUpgradeHistory(systemId: number) {
  return getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId))
    .orderBy(asc(updateHistory.id)).all()
    .filter((entry) => entry.action === "upgrade_all" || entry.action === "full_upgrade_all");
}

type BatchItem = typeof upgradeBatchItems.$inferSelect;
type HistoryRow = typeof updateHistory.$inferSelect;

const PERSISTENT_INFO = { pid: 42, logFile: "/tmp/ludash_x.log", exitFile: "/tmp/ludash_x.exit", scriptFile: "/tmp/ludash_x.sh" };

/** The label and status of each package's step, without those of the check that followed. */
function getPackageSteps(entry: HistoryRow): Array<[string, string]> {
  return (JSON.parse(entry.steps ?? "[]") as Array<{ label: string; status: string; command: string }>)
    .filter((step) => step.command.includes("dockcheck"))
    .map((step) => [step.label, step.status]);
}

describe("upgrading everything with a custom package manager", () => {
  let tempDir: string;
  let commands: string[];
  let respond: (command: string) => { exitCode: number; persistentInfo?: typeof PERSISTENT_INFO };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-custom-upgrade-all-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    commands = [];
    respond = () => ({ exitCode: 0 });
    const sshManager = initSSHManager(1, 1, 1, getEncryptor()) as any;
    sshManager.connect = async () => ({});
    sshManager.disconnect = () => {};
    sshManager.runCommand = async () => ({ stdout: "", stderr: "", exitCode: 0 });
    sshManager.runPersistentCommand = async (
      _conn: unknown, command: string, _timeout: number, _sudoPassword: string, _onData: unknown,
      options?: { onPersistentInfo?: (info: typeof PERSISTENT_INFO) => void },
    ) => {
      commands.push(command);
      options?.onPersistentInfo?.(PERSISTENT_INFO);
      return { stdout: "updated", stderr: "", ...respond(command) };
    };
    sshManager.resumePersistentCommand = async () => ({ stdout: "updated", stderr: "", exitCode: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  // custom-upgrade-selected-fallback.test.ts covers the normal upgrade.
  test("a full upgrade also upgrades by name without an upgrade-all script", async () => {
    const operation = "full_upgrade_all";
    importDockcheck("upgrade_selected");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["radarr", "sonarr"]);

    const command = "dockcheck upgrade radarr sonarr";
    expect(getUpgradeAllCommandSnapshot(systemId, { operation }).commands).toEqual([{ pkgManager: "dockcheck", command }]);
    const result = await applyFullUpgradeAll(systemId);

    expect(result).toMatchObject({ success: true, warning: false });
    expect(commands).toEqual([command]);
    expect(getUpgradeHistory(systemId)).toMatchObject([{ action: operation, status: "success", command }]);
  });

  test("prefers the upgrade-all script", async () => {
    importDockcheck("upgrade_all", "upgrade_selected");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["radarr"]);

    await applyUpgradeAll(systemId);

    expect(commands).toEqual(["dockcheck upgrade-everything"]);
  });

  test("leaves out hidden updates", async () => {
    importDockcheck("upgrade_selected");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["radarr", "sonarr"]);
    getDb().insert(hiddenUpdates).values({ ...updateRow(systemId, "sonarr", "dockcheck"), active: 1 }).run();

    await applyUpgradeAll(systemId);

    expect(commands).toEqual(["dockcheck upgrade radarr"]);
  });

  test("an upgrade-all script still runs when only another manager has visible updates", async () => {
    importDockcheck("upgrade_all");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "apt"]);
    addUpdates(systemId, ["radarr"]);
    getDb().insert(hiddenUpdates).values({ ...updateRow(systemId, "radarr", "dockcheck"), active: 1 }).run();
    addUpdates(systemId, ["curl"], "apt");

    await applyUpgradeAll(systemId);

    expect(commands).toContain("dockcheck upgrade-everything");
  });

  test("fails when no script can install the updates", async () => {
    importDockcheck("check_updates");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["radarr"]);

    const result = await applyUpgradeAll(systemId);

    expect(result.success).toBe(false);
    expect(result.output).toContain("no upgrade script is assigned");
    expect(commands).toEqual([]);
    expect(getUpgradeHistory(systemId)).toMatchObject([
      { pkgManager: "dockcheck", status: "failed", error: expect.stringContaining("no upgrade script is assigned") },
    ]);
  });

  test("warns about a manager without a script when another one was upgraded", async () => {
    importDockcheck("check_updates");
    const systemId = addSystem("Docker host", "127.0.0.1", ["apt", "dockcheck"]);
    addUpdates(systemId, ["curl"], "apt");
    addUpdates(systemId, ["radarr"]);

    const result = await applyUpgradeAll(systemId);

    expect(result).toMatchObject({ success: true, warning: true });
    expect(commands).toHaveLength(1);
    expect(getUpgradeHistory(systemId)).toMatchObject([
      { pkgManager: "apt", status: "success" },
      { pkgManager: "dockcheck", status: "warning" },
    ]);
  });

  test("runs only the package manager that the upgrade is limited to", async () => {
    importDockcheck("upgrade_selected");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "apt"]);
    addUpdates(systemId, ["radarr"]);
    addUpdates(systemId, ["curl"], "apt");

    expect((await applyUpgradeAll(systemId, { onlyPkgManagers: ["dockcheck"] })).success).toBe(true);
    expect(commands).toEqual(["dockcheck upgrade radarr"]);
    expect(getUpgradeHistory(systemId)).toMatchObject([{ pkgManager: "dockcheck", status: "success" }]);

    commands = [];
    const result = await applyUpgradeAll(systemId, { onlyPkgManagers: ["snap"] });
    expect(result).toMatchObject({ success: false, output: "No snap updates are left to upgrade" });
    expect(commands).toEqual([]);
  });

  test("runs several package managers and leaves out the others", async () => {
    importDockcheck("upgrade_selected");
    const systemId = addSystem("Docker host", "127.0.0.1", ["apt", "dockcheck", "snap"]);
    addUpdates(systemId, ["radarr"]);
    addUpdates(systemId, ["curl"], "apt");
    addUpdates(systemId, ["lxd"], "snap");

    expect((await applyUpgradeAll(systemId, { onlyPkgManagers: ["apt", "snap"] })).success).toBe(true);
    expect(getUpgradeHistory(systemId).map((entry) => entry.pkgManager).toSorted()).toEqual(["apt", "snap"]);
    expect(commands.join()).not.toContain("dockcheck");

    commands = [];
    expect((await applyUpgradeAll(systemId, { onlyPkgManagers: [] })).success).toBe(false);
    expect(commands).toEqual([]);
  });

  test("upgrades a selected package only with the manager that the upgrade is limited to", async () => {
    importDockcheck("upgrade_selected");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "apt"]);
    addUpdates(systemId, ["nginx"]);
    addUpdates(systemId, ["nginx", "curl"], "apt");

    expect((await applyUpgradePackages(systemId, ["nginx"], { onlyPkgManager: "dockcheck" })).success).toBe(true);
    expect(commands).toEqual(["dockcheck upgrade nginx"]);

    commands = [];
    const result = await applyUpgradePackages(systemId, ["curl"], { onlyPkgManager: "dockcheck" });
    expect(result).toMatchObject({ success: false, output: expect.stringContaining("no longer available: curl") });
    expect(commands).toEqual([]);
  });

  test("an invalid package name does not stop the system's other managers", async () => {
    importDockcheck("upgrade_selected");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "apt"]);
    addUpdates(systemId, ["radarr", "ghcr.io/foo/bar"]);
    addUpdates(systemId, ["curl"], "apt");

    const result = await applyUpgradeAll(systemId);

    expect(result.success).toBe(false);
    expect(result.output).toContain("invalid: ghcr.io/foo/bar");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("apt");
    expect(getUpgradeHistory(systemId)).toMatchObject([
      { pkgManager: "apt", status: "success" },
      { pkgManager: "dockcheck", status: "failed", error: expect.stringContaining("ghcr.io/foo/bar") },
    ]);
  });

  test("an invalid package name does not stop a batch's other systems", async () => {
    importDockcheck("upgrade_selected");
    const affectedId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(affectedId, ["my app; reboot"]);
    const healthyId = addSystem("Web server", "127.0.0.2", ["apt"]);
    addUpdates(healthyId, ["curl"], "apt");

    const { batchId } = createUpgradeBatch([{ systemId: affectedId }, { systemId: healthyId }], { autoRun: false });
    await waitForUpgradeBatch(batchId);

    const statuses = new Map(getUpgradeBatchResults(batchId).map(({ systemId, status }) => [systemId, status]));
    expect(statuses.get(affectedId)).toBe("failed");
    expect(statuses.get(healthyId)).toBe("success");
    expect(commands).toHaveLength(1);
    expect(getUpgradeHistory(affectedId)).toMatchObject([
      { status: "failed", error: expect.stringContaining("my app; reboot") },
    ]);
  });

  test("an invalid package name does not stop a batch when another update is left out", async () => {
    importDockcheck("upgrade_selected");
    const affectedId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(affectedId, ["radarr", "sonarr", "ghcr.io/foo/bar"]);
    const healthyId = addSystem("Web server", "127.0.0.2", ["apt"]);
    addUpdates(healthyId, ["curl"], "apt");
    const leaveOut = (packageName: string) => [{ pkgManager: "dockcheck", packageName }];

    const { batchId } = createUpgradeBatch(
      [{ systemId: affectedId, excludedPackages: leaveOut("sonarr") }, { systemId: healthyId }],
      { autoRun: false },
    );
    await waitForUpgradeBatch(batchId);

    const statuses = new Map(getUpgradeBatchResults(batchId).map(({ systemId, status }) => [systemId, status]));
    expect(statuses.get(affectedId)).toBe("failed");
    expect(statuses.get(healthyId)).toBe("success");
    expect(getUpgradeHistory(affectedId)).toMatchObject([
      { status: "failed", error: expect.stringContaining("ghcr.io/foo/bar") },
    ]);

    // Leaving out the invalid name itself upgrades the rest.
    commands = [];
    await applyUpgradeAll(affectedId, { excludedPackages: leaveOut("ghcr.io/foo/bar") });
    expect(commands).toEqual(["dockcheck upgrade radarr sonarr"]);
  });

  test("still refuses to leave out updates of a manager that cannot upgrade by name", () => {
    importDockcheck("upgrade_all");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["radarr", "ghcr.io/foo/bar"]);

    expect(() => createUpgradeBatch(
      [{ systemId, excludedPackages: [{ pkgManager: "dockcheck", packageName: "radarr" }] }],
      { autoRun: false },
    )).toThrow("dockcheck cannot leave out single updates");
  });

  test.each([
    ["upgrading everything", (systemId: number) => applyUpgradeAll(systemId)],
    ["upgrading selected packages", (systemId: number) => applyUpgradePackages(systemId, ["radarr", "sonarr"])],
  ])("runs a single-package script once for each package when %s", async (_label, apply) => {
    importDockcheckScripts([
      { operation: "upgrade_selected", commands: ["dockcheck pull {{package}}", "dockcheck restart {{quotedPackage}}"] },
    ]);
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["radarr", "sonarr"]);

    expect((await apply(systemId)).success).toBe(true);

    expect(commands.map((command) => command.match(/^dockcheck .+$/gm))).toEqual([
      ["dockcheck pull radarr", "dockcheck restart 'radarr'"],
      ["dockcheck pull sonarr", "dockcheck restart 'sonarr'"],
    ]);
    const entries = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all()
      .filter((entry) => entry.action.startsWith("upgrade"));
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("success");
    expect(entries[0].command).toContain("# Runs once for each package: radarr, sonarr");
    expect(getPackageSteps(entries[0])).toEqual([["radarr", "success"], ["sonarr", "success"]]);
  });

  test("output rules judge each package of a single-package script", async () => {
    importDockcheckScripts([{
      operation: "upgrade_selected",
      commands: ["dockcheck upgrade {{package}}"],
      outputRules: [{ exitCodes: [3], outcome: "success" }],
    }]);
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["bazarr", "radarr", "sonarr"]);
    respond = (command) => ({ exitCode: command.includes("bazarr") ? 3 : command.includes("radarr") ? 1 : 0 });

    const result = await applyUpgradeAll(systemId);

    // Neither the accepted exit code nor the failure keeps the later packages from running.
    expect(commands).toEqual(["dockcheck upgrade bazarr", "dockcheck upgrade radarr", "dockcheck upgrade sonarr"]);
    expect(result.success).toBe(false);
    const [entry] = getUpgradeHistory(systemId);
    expect(entry).toMatchObject({ status: "failed", error: expect.stringContaining("radarr: ") });
    expect(getPackageSteps(entry)).toEqual([["bazarr", "success"], ["radarr", "failed"], ["sonarr", "success"]]);
  });

  test("many packages do not make the command of a single-package script longer", async () => {
    importDockcheckScripts([
      { operation: "upgrade_selected", commands: [`# ${"x".repeat(1500)}\ndockcheck upgrade {{package}}`] },
    ]);
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, Array.from({ length: 100 }, (_value, index) => `app-${index}`));

    expect((await applyUpgradeAll(systemId)).success).toBe(true);

    expect(commands).toHaveLength(100);
    expect(Math.max(...commands.map((command) => command.length))).toBeLessThan(1600);
    expect(getUpgradeHistory(systemId)[0].command!.length).toBeLessThan(4000);
  });

  describe("when the SSH connection drops", () => {
    const lost = { exitCode: EXIT_MONITORING_LOST, persistentInfo: PERSISTENT_INFO };
    const applyAll = (systemId: number) => applyUpgradeAll(systemId);
    const applySelected = (systemId: number) =>
      applyUpgradePackages(systemId, getDb().select().from(updateCache).all().map((update) => update.packageName));
    const getEntries = () => getDb().select().from(updateHistory).orderBy(asc(updateHistory.id)).all()
      .filter((entry) => entry.action.startsWith("upgrade"));

    async function runWithTimers<T>(operation: Promise<T>, ms: number): Promise<T> {
      await vi.advanceTimersByTimeAsync(ms);
      return operation;
    }

    /** The host cannot be reached again, so whether the command ended stays unknown. */
    function loseHostDuring(isCurrent: (command: string) => boolean) {
      respond = (command) => {
        if (!isCurrent(command)) return { exitCode: 0 };
        (getSSHManager() as any).connect = async () => { throw new Error("host down"); };
        return lost;
      };
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });

    test.each([
      ["everything", applyAll],
      ["selected packages", applySelected],
    ])("upgrading %s continues with the other managers after reconnecting", async (_label, apply) => {
      importDockcheck("upgrade_selected");
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "snap"]);
      addUpdates(systemId, ["radarr"]);
      addUpdates(systemId, ["yq"], "snap");
      respond = (command) => command.includes("dockcheck") ? lost : { exitCode: 0 };

      const result = await runWithTimers(apply(systemId), 60_000);

      expect(commands).toHaveLength(2);
      expect(commands[1]).toContain("snap refresh");
      expect(result).toMatchObject({ success: true, warning: true });
      expect(getEntries()).toMatchObject([
        { pkgManager: "dockcheck", status: "warning" },
        { pkgManager: "snap", status: "success" },
      ]);
    });

    test.each([
      ["everything", applyAll],
      ["selected packages", applySelected],
    ])("upgrading %s checks for updates when reconnecting did not", async (_label, apply) => {
      importCheckableDockcheck("");
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
      addUpdates(systemId, ["radarr", "sonarr"]);
      respond = (command) => command.includes("sonarr") ? lost : { exitCode: 0 };

      await runWithTimers(apply(systemId), 60_000);

      expect(commands).toHaveLength(2);
      expect(getDb().select().from(updateCache).all()).toEqual([]);
    });

    test("a failure of the interrupted command still fails the upgrade", async () => {
      importDockcheck("upgrade_selected");
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "snap"]);
      addUpdates(systemId, ["radarr"]);
      addUpdates(systemId, ["yq"], "snap");
      respond = (command) => command.includes("dockcheck") ? lost : { exitCode: 0 };
      (getSSHManager() as any).resumePersistentCommand = async () => ({ stdout: "", stderr: "broken", exitCode: 1 });

      const result = await runWithTimers(applyAll(systemId), 60_000);

      expect(result.success).toBe(false);
      expect(commands).toHaveLength(2);
      expect(getEntries()).toMatchObject([{ status: "failed" }, { pkgManager: "snap", status: "success" }]);
    });

    test("a single-package script continues with the other packages after reconnecting", async () => {
      importDockcheckScripts([{ operation: "upgrade_selected", commands: ["dockcheck upgrade {{package}}"] }]);
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
      addUpdates(systemId, ["radarr", "sonarr"]);
      respond = (command) => command.includes("radarr") ? lost : { exitCode: 0 };

      const result = await runWithTimers(applyAll(systemId), 60_000);

      expect(commands).toEqual(["dockcheck upgrade radarr", "dockcheck upgrade sonarr"]);
      expect(result).toMatchObject({ success: true, warning: true });
      expect(getPackageSteps(getEntries()[0])).toEqual([["radarr", "warning"], ["sonarr", "success"]]);
    });

    test.each([
      ["everything", applyAll],
      ["selected packages", applySelected],
    ])("upgrading %s starts nothing else while the interrupted command may be running", async (_label, apply) => {
      importDockcheckScripts([{ operation: "upgrade_selected", commands: ["dockcheck upgrade {{package}}"] }]);
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "snap"]);
      addUpdates(systemId, ["radarr", "sonarr"]);
      addUpdates(systemId, ["yq"], "snap");
      loseHostDuring((command) => command.includes("radarr"));

      const result = await runWithTimers(apply(systemId), 6 * 60_000);

      expect(commands).toEqual(["dockcheck upgrade radarr"]);
      expect(result).toMatchObject({ success: false, stateUnknown: true });
      expect(getEntries()).toMatchObject([
        { pkgManager: "dockcheck", status: "failed", error: expect.stringContaining("may still be running: sonarr") },
        { pkgManager: "snap", status: "failed", error: expect.stringContaining("may still be running") },
      ]);
    });
  });

  test("keeps the finished packages in the activity when a later one breaks off", async () => {
    importDockcheckScripts([{ operation: "upgrade_selected", commands: ["dockcheck upgrade {{package}}"] }]);
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["radarr", "sonarr"]);
    respond = (command) => {
      if (command.includes("sonarr")) throw new Error("channel closed");
      return { exitCode: 0 };
    };

    for (const apply of [() => applyUpgradeAll(systemId), () => applyUpgradePackages(systemId, ["radarr", "sonarr"])]) {
      getDb().delete(updateHistory).run();
      expect((await apply()).success).toBe(false);
      const entries = getDb().select().from(updateHistory).all().filter((entry) => entry.action.startsWith("upgrade"));
      expect(entries).toMatchObject([{ status: "failed", error: expect.stringContaining("channel closed") }]);
      expect(getPackageSteps(entries[0])).toEqual([["radarr", "success"]]);
    }
  });

  describe("after a dashboard restart", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });

    const takeSnapshot = () => ({
      items: getDb().select().from(upgradeBatchItems).all(),
      history: getDb().select().from(updateHistory).all(),
      updates: getDb().select().from(updateCache).all(),
    });

    /** Restarts the dashboard from how the database was, and runs the batch to its end. */
    async function restartFrom(batchId: number, state: ReturnType<typeof takeSnapshot>): Promise<void> {
      const db = getDb();
      db.delete(upgradeBatchItems).run();
      db.delete(updateHistory).run();
      db.delete(updateCache).run();
      if (state.updates.length) db.insert(updateCache).values(state.updates).run();
      db.insert(updateHistory).values(state.history).run();
      db.insert(upgradeBatchItems).values(state.items).run();
      db.update(upgradeBatches).set({ status: "running", completedAt: null }).where(eq(upgradeBatches.id, batchId)).run();
      closeDatabase();
      initDatabase(join(tempDir, "dashboard.db"));
      commands = [];

      const running = runUpgradeBatches();
      await vi.advanceTimersByTimeAsync(60_000);
      await running;
    }

    /** Runs a batch, then restarts from how the database was while the matching command ran. */
    async function restartDuring(
      systemId: number,
      isCurrent: (command: string) => boolean,
      edit?: (state: ReturnType<typeof takeSnapshot>) => void,
    ): Promise<number> {
      const { batchId } = createUpgradeBatch([{ systemId }], { autoRun: false });
      const respondBefore = respond;
      let state: ReturnType<typeof takeSnapshot> | undefined;
      respond = (command) => {
        const response = respondBefore(command);
        if (!state && isCurrent(command)) state = takeSnapshot();
        return response;
      };
      const running = waitForUpgradeBatch(batchId);
      await vi.advanceTimersByTimeAsync(60_000);
      await running;

      respond = respondBefore;
      edit?.(state!);
      await restartFrom(batchId, state!);
      return batchId;
    }

    test.each([
      ["upgrade_selected", "ghcr.io/foo/bar", "failed"],
      ["check_updates", "radarr", "warning"],
    ] as const)("a manager that was skipped with only %s still counts", async (operation, packageName, status) => {
      importDockcheck(operation);
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "snap"]);
      addUpdates(systemId, [packageName]);
      addUpdates(systemId, ["core22"], "snap");

      const batchId = await restartDuring(systemId, (command) => command.includes("snap refresh"));

      expect(commands).toEqual([]);
      expect(getUpgradeBatchResults(batchId)).toMatchObject([{ systemId, status }]);
      expect(getUpgradeHistory(systemId)).toMatchObject([
        { pkgManager: "dockcheck", status },
        { pkgManager: "snap", status: "success" },
      ]);
      expect(getDb().select().from(upgradeBatchItems).get()?.upgradeProgress).toBeNull();
    });

    test("a manager that failed while upgrading still counts", async () => {
      importDockcheck("upgrade_all");
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "snap"]);
      addUpdates(systemId, ["radarr"]);
      addUpdates(systemId, ["core22"], "snap");
      respond = (command) => ({ exitCode: command.includes("dockcheck") ? 1 : 0 });

      const batchId = await restartDuring(systemId, (command) => command.includes("snap refresh"));

      expect(getUpgradeBatchResults(batchId)).toMatchObject([{ systemId, status: "failed" }]);
    });

    test("a single-package script continues with the packages that are left", async () => {
      importDockcheckScripts([{ operation: "upgrade_selected", commands: ["dockcheck upgrade {{package}}"] }]);
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
      addUpdates(systemId, ["bazarr", "radarr", "sonarr"]);
      respond = (command) => ({ exitCode: command.includes("bazarr") ? 1 : 0 });

      const batchId = await restartDuring(systemId, (command) => command.includes("radarr"));

      expect(commands).toEqual(["dockcheck upgrade sonarr"]);
      expect(getUpgradeBatchResults(batchId)).toMatchObject([{ systemId, status: "failed" }]);
      const entries = getUpgradeHistory(systemId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ status: "failed", error: expect.stringContaining("bazarr: ") });
      expect(entries[0].command).toContain("bazarr, radarr, sonarr");
      expect(getPackageSteps(entries[0])).toEqual([["bazarr", "failed"], ["radarr", "success"], ["sonarr", "success"]]);
    });

    test("a second restart still follows the command that was running", async () => {
      importDockcheckScripts([{ operation: "upgrade_selected", commands: ["dockcheck upgrade {{package}}"] }]);
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
      addUpdates(systemId, ["bazarr", "radarr", "sonarr"]);
      const resumed: unknown[] = [];
      let state: ReturnType<typeof takeSnapshot> | undefined;
      (getSSHManager() as any).resumePersistentCommand = async (_conn: unknown, info: unknown) => {
        resumed.push(info);
        state ??= takeSnapshot();
        return { stdout: "updated", stderr: "", exitCode: 0 };
      };
      const batchId = await restartDuring(systemId, (command) => command.includes("radarr"));

      await restartFrom(batchId, state!);

      expect(resumed).toEqual([PERSISTENT_INFO, PERSISTENT_INFO]);
      expect(commands).toEqual(["dockcheck upgrade sonarr"]);
      const entries = getUpgradeHistory(systemId);
      expect(entries).toHaveLength(1);
      expect(getPackageSteps(entries[0])).toEqual([["bazarr", "success"], ["radarr", "success"], ["sonarr", "success"]]);
    });

    test("follows the interrupted manager and then only those after it, whatever the cache lists now", async () => {
      importDockcheck("upgrade_all");
      const systemId = addSystem("Docker host", "127.0.0.1", ["snap", "dockcheck", "flatpak"]);
      addUpdates(systemId, ["core22"], "snap");
      addUpdates(systemId, ["radarr"]);
      addUpdates(systemId, ["org.example.App"], "flatpak");
      const order: string[] = [];
      respond = (command) => {
        order.push(["snap", "dockcheck", "flatpak"].find((manager) => command.includes(manager))!);
        return { exitCode: 0 };
      };
      let resumes = 0;
      (getSSHManager() as any).resumePersistentCommand = async () => {
        resumes++;
        return { stdout: "updated", stderr: "", exitCode: 0 };
      };

      // A check after a reconnection found nothing left for the manager that runs.
      let finished: string[] = [];
      const batchId = await restartDuring(systemId, (command) => command.includes("dockcheck"), (state) => {
        finished = order.slice(0, order.indexOf("dockcheck"));
        order.length = 0;
        state.updates = state.updates.filter((update) => update.pkgManager !== "dockcheck");
      });

      expect(resumes).toBe(1);
      expect([...finished, "dockcheck", ...order].sort()).toEqual(["dockcheck", "flatpak", "snap"]);
      expect(getUpgradeHistory(systemId).map((entry) => [entry.pkgManager, entry.status]).sort()).toEqual([
        ["dockcheck", "success"], ["flatpak", "success"], ["snap", "success"],
      ]);
      expect(getUpgradeBatchResults(batchId)).toMatchObject([{ systemId, status: "success" }]);
    });

    test("a failed scan of the check after a reconnection does not count as a failed upgrade", async () => {
      importCheckableDockcheck("radarr 1.0 1.1\nsonarr 1.0 1.1\n");
      const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
      getDb().update(systems).set({ serviceRestartEnabled: 1 }).where(eq(systems.id, systemId)).run();
      addUpdates(systemId, ["bazarr", "radarr", "sonarr"]);
      const countsBefore: Array<number | null | undefined> = [];
      respond = (command) => {
        if (command.includes("bazarr")) return { exitCode: EXIT_MONITORING_LOST, persistentInfo: PERSISTENT_INFO };
        if (command.includes("sonarr")) countsBefore.push(getDb().select().from(upgradeBatchItems).get()?.preUpgradeUpdateCount);
        return { exitCode: 0 };
      };
      let resumes = 0;
      (getSSHManager() as any).resumePersistentCommand = async () => resumes++ === 0
        ? { stdout: "", stderr: "", exitCode: EXIT_FILES_GONE }
        : { stdout: "updated", stderr: "", exitCode: 0 };

      const batchId = await restartDuring(systemId, (command) => command.includes("radarr"));

      expect(commands).toEqual(["dockcheck upgrade sonarr"]);
      const [entry] = getUpgradeHistory(systemId);
      const steps = JSON.parse(entry.steps!) as Array<{ label: string | null; status: string }>;
      // The entry still shows the scan.
      expect(steps).toContainEqual(expect.objectContaining({ label: "Find services that need a restart", status: "failed" }));
      expect(entry.status).toBe("warning");
      expect(entry.error ?? "").not.toContain("RESTART_SERVICES");
      expect(getPackageSteps(entry)).toEqual([["bazarr", "warning"], ["radarr", "success"], ["sonarr", "success"]]);
      expect(getUpgradeBatchResults(batchId)).toMatchObject([{ systemId, status: "warning" }]);
      // Of the two updates the check left, only radarr was upgraded since. Without and with the restart.
      expect(countsBefore).toEqual([1, 1]);
    });
  });

  test("runs a script once when it also takes all packages", async () => {
    importDockcheckScripts([
      { operation: "upgrade_selected", commands: ["echo first is {{package}}", "dockcheck upgrade {{packages}}"] },
    ]);
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck"]);
    addUpdates(systemId, ["radarr", "sonarr"]);

    await applyUpgradeAll(systemId);

    expect(commands[0].match(/^(echo|dockcheck) .+$/gm)).toEqual(["echo first is radarr", "dockcheck upgrade radarr sonarr"]);
  });

  test.each([
    ["direct", "fails", "failed"],
    ["direct", "is cancelled", "cancelled"],
    ["queued", "fails", "failed"],
    ["queued", "is cancelled", "cancelled"],
  ])("a %s upgrade keeps the entry of a skipped manager when a later one %s", async (mode, _label, status) => {
    importDockcheck("check_updates");
    const systemId = addSystem("Docker host", "127.0.0.1", ["dockcheck", "snap"]);
    addUpdates(systemId, ["radarr"]);
    addUpdates(systemId, ["core22"], "snap");
    (getSSHManager() as any).runPersistentCommand = async () => {
      if (status === "cancelled") throw new OperationCancelledError();
      throw new Error("SSH connection lost");
    };

    if (mode === "queued") {
      const { batchId } = createUpgradeBatch([{ systemId }], { autoRun: false });
      await waitForUpgradeBatch(batchId);
    } else {
      await applyUpgradeAll(systemId);
    }

    expect(getUpgradeHistory(systemId)).toMatchObject([
      { pkgManager: "dockcheck", status: "warning", command: null, error: expect.stringContaining("no upgrade script") },
      { pkgManager: "snap", status, command: expect.stringContaining("snap refresh") },
    ]);
  });
});
