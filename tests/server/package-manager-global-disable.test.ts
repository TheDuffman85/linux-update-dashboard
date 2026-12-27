import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { packageManagerIssues, systems, updateCache, updateHistory } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { initSSHManager } from "../../server/ssh/connection";
import dashboardRoutes from "../../server/routes/dashboard";
import scriptsRoutes from "../../server/routes/scripts";
import systemsRoutes from "../../server/routes/systems";
import { getPkgManagerCheckedAt } from "../../server/services/cache-service";
import { buildCommandReference } from "../../server/services/command-reference";
import {
  listVisiblePackageManagerIssues,
  upsertPackageManagerIssue,
} from "../../server/services/package-manager-issue-service";
import {
  createCustomPackageManager,
  createScript,
  detectPackageManagersWithScripts,
  exportCustomPackageManagerBundle,
  importCustomPackageManagerBundle,
  listPackageManagerDefinitions,
  listScriptUsages,
  setSystemOverrides,
  updateCustomPackageManager,
} from "../../server/services/script-service";
import {
  detectAndStorePkgManager,
  getActivePkgManagers,
  setPackageManagerEnabled,
  updateSystemPackageManagers,
} from "../../server/services/system-service";
import { checkUpdates, getUpgradeAllCommandSnapshot, solvePackageManagerIssue } from "../../server/services/update-service";
import { SYSTEM_INFO_OUTPUT } from "../helpers/script-harness";

function createSystem(name: string, detected: string[], disabled: string[] = []): number {
  return getDb().insert(systems).values({
    name,
    hostname: `${name}.local`,
    username: "root",
    pkgManager: detected[0] ?? null,
    detectedPkgManagers: JSON.stringify(detected),
    disabledPkgManagers: JSON.stringify(disabled),
  }).returning({ id: systems.id }).get().id;
}

const stored = (id: number) => getDb().select().from(systems).where(eq(systems.id, id)).get()!;

const addUpdate = (systemId: number, pkgManager: string, packageName: string) =>
  getDb().insert(updateCache).values({ systemId, pkgManager, packageName, newVersion: "2" }).run();

const cachedManagers = (systemId: number) =>
  getDb().select().from(updateCache).where(eq(updateCache.systemId, systemId)).all().map((row) => row.pkgManager);

/** A host where each of these managers answers its built-in detection. Keeps the commands it ran. */
function fakeHost(found: string[]) {
  const commands: string[] = [];
  const sshManager = initSSHManager(1, 1, 1, getEncryptor());
  (sshManager as any).connect = async () => ({});
  (sshManager as any).disconnect = () => {};
  (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
    commands.push(command);
    return found.some((name) => new RegExp(`\\b${name}\\b`).test(command))
      ? { stdout: "found\n", stderr: "", exitCode: 0 }
      : { stdout: "", stderr: "", exitCode: 1 };
  };
  return { sshManager, commands };
}

describe("turning a package manager off for all systems", () => {
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-global-disable-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    app = new Hono();
    app.route("/api/scripts", scriptsRoutes);
    app.route("/api/systems", systemsRoutes);
    app.route("/api/dashboard", dashboardRoutes);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const setEnabled = (name: string, body: unknown) =>
    app.request(`/api/scripts/package-managers/${name}/enabled`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const isEnabled = (name: string) =>
    listPackageManagerDefinitions().find((manager) => manager.name === name)?.enabled;

  test("saves the state of built-in and custom managers", async () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    expect(isEnabled("docker") && isEnabled("brewlinux")).toBe(true);

    for (const name of ["docker", "brewlinux"]) {
      const res = await setEnabled(name, { enabled: false });
      expect(res.status).toBe(200);
      expect((await res.json()).manager).toMatchObject({ name, enabled: false });
      expect(isEnabled(name)).toBe(false);
    }
    const list = await (await app.request("/api/scripts")).json();
    expect(list.packageManagers.filter((manager: { enabled: boolean }) => !manager.enabled)
      .map((manager: { name: string }) => manager.name)).toEqual(["docker", "brewlinux"]);

    expect((await setEnabled("docker", { enabled: true })).status).toBe(200);
    expect(isEnabled("docker")).toBe(true);
  });

  test("rejects unknown managers and invalid values", async () => {
    expect((await setEnabled("nope", { enabled: false })).status).toBe(404);
    expect((await setEnabled("docker", { enabled: "no" })).status).toBe(400);
    expect((await setEnabled("docker", null)).status).toBe(400);
    expect(isEnabled("docker")).toBe(true);
  });

  test("editing or importing a manager leaves it off", () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    const bundle = exportCustomPackageManagerBundle("brewlinux");
    setPackageManagerEnabled("brewlinux", false);
    setPackageManagerEnabled("docker", false);

    updateCustomPackageManager("docker", { configEntries: [] });
    importCustomPackageManagerBundle(bundle);

    expect(isEnabled("docker")).toBe(false);
    expect(isEnabled("brewlinux")).toBe(false);
  });

  test("no longer looks for the manager on a system", async () => {
    const id = createSystem("host", ["apt", "docker"]);
    setPackageManagerEnabled("docker", false);
    const { sshManager, commands } = fakeHost(["apt", "docker"]);

    // A manager found before is not kept either.
    const { detected } = await detectPackageManagersWithScripts(id, sshManager, {} as never, ["apt", "docker"]);

    expect(detected).toEqual(["apt"]);
    expect(commands.some((command) => command.includes("docker"))).toBe(false);
    const probes = buildCommandReference(stored(id)).exact.filter((entry) => entry.category === "detection");
    expect(probes.map((entry) => entry.pkgManager)).toContain("apt");
    expect(probes.map((entry) => entry.pkgManager)).not.toContain("docker");
  });

  test("does not bring a DNF system back as a YUM one", async () => {
    const id = createSystem("fedora", ["dnf"]);
    setPackageManagerEnabled("dnf", false);
    const { sshManager } = fakeHost(["dnf", "yum"]);

    expect(await detectAndStorePkgManager(id, sshManager, {} as never)).toEqual([]);
    expect(getActivePkgManagers(stored(id))).toEqual([]);
  });

  describe("with DNF off, YUM", () => {
    const BUILTIN_PROBE = "command -v dnf >/dev/null 2>&1 && echo 'found'";

    beforeEach(() => {
      setPackageManagerEnabled("dnf", false);
    });

    test("is told apart without the detection scripts assigned to DNF", async () => {
      const id = createSystem("rhel", ["yum"]);
      const script = (name: string, isDefault: boolean) => createScript({
        name, type: "package_manager", operation: "detect", pkgManager: "dnf", isDefault,
        steps: [{ label: "Detect", command: `/opt/${name} dnf` }],
      });
      script("default", true);
      setSystemOverrides(id, { "dnf/detect": script("override", false).id });
      const { sshManager, commands } = fakeHost(["dnf", "yum"]);

      const { detected } = await detectPackageManagersWithScripts(id, sshManager, {} as never, ["yum"]);

      expect(detected).toEqual([]);
      expect(commands.filter((command) => /\bdnf\b/.test(command))).toEqual([BUILTIN_PROBE]);
      const reference = buildCommandReference(stored(id)).exact.filter((entry) => entry.category === "detection");
      expect(reference.filter((entry) => /\bdnf\b/.test(entry.command)).map((entry) => entry.command)).toEqual([BUILTIN_PROBE]);
    });

    test("stays on a host without DNF", async () => {
      const { sshManager } = fakeHost(["yum"]);
      const { detected } = await detectPackageManagersWithScripts(createSystem("old", []), sshManager, {} as never);
      expect(detected).toEqual(["yum"]);
    });

    test("does not probe for DNF where YUM is missing or off too", async () => {
      const id = createSystem("debian", ["apt"]);
      const { sshManager, commands } = fakeHost(["apt"]);
      await detectPackageManagersWithScripts(id, sshManager, {} as never);
      setPackageManagerEnabled("yum", false);
      await detectPackageManagersWithScripts(id, fakeHost(["yum"]).sshManager, {} as never);
      expect(commands).not.toContain(BUILTIN_PROBE);
      expect(buildCommandReference(stored(id)).exact.map((entry) => entry.command)).not.toContain(BUILTIN_PROBE);
    });

    test.each([[["yum"], ["yum"]], [[], []]])("keeps its earlier answer %j if that cannot be told", async (previous, expected) => {
      const { sshManager } = fakeHost(["yum"]);
      const run = (sshManager as any).runCommand;
      (sshManager as any).runCommand = async (conn: unknown, command: string) =>
        command === BUILTIN_PROBE ? { stdout: "", stderr: "timed out", exitCode: -1 } : run(conn, command);
      const result = await detectPackageManagersWithScripts(createSystem("slow", previous), sshManager, {} as never, previous);
      expect(result).toMatchObject({ detected: expected, unanswered: ["yum"] });
    });
  });

  describe("problems of a manager that is off", () => {
    const issue = {
      pkgManager: "apt", issueKey: "apt_dpkg_interrupted" as const, title: "Broken", message: "Broken",
      repairCommand: "dpkg --configure -a",
    };

    test("are cleared where the system had it off already", () => {
      const id = createSystem("host", ["apt", "snap"], ["apt"]);
      const undetected = createSystem("undetected", ["snap"]);
      upsertPackageManagerIssue(id, issue);
      upsertPackageManagerIssue(undetected, issue);

      setPackageManagerEnabled("apt", false);
      setPackageManagerEnabled("apt", true);
      updateSystemPackageManagers(id, { disabledPkgManagers: [] });

      expect(listVisiblePackageManagerIssues(id)).toEqual([]);
      expect(listVisiblePackageManagerIssues(undetected)).toEqual([]);
    });

    test.each([
      ["for all systems", () => { setPackageManagerEnabled("apt", false); }],
      ["for the system", (id: number) => updateSystemPackageManagers(id, { disabledPkgManagers: ["apt"] })],
    ] as Array<[string, (id: number) => void]>)("are neither shown nor repaired: %s", async (_name, turnOff) => {
      const id = createSystem("host", ["apt", "snap"]);
      const { commands } = fakeHost([]);
      turnOff(id);
      // Reported late, by a check that was already running.
      const late = upsertPackageManagerIssue(id, issue);

      expect(listVisiblePackageManagerIssues(id)).toEqual([]);
      const result = await solvePackageManagerIssue(id, late.id);

      expect(result).toMatchObject({ success: false, output: "Not repaired, as apt is turned off" });
      expect(commands).toEqual([]);
    });

    test("a repair stops when the manager is turned off while it connects", async () => {
      const id = createSystem("host", ["apt"]);
      const { sshManager, commands } = fakeHost([]);
      (sshManager as any).connect = async () => {
        setPackageManagerEnabled("apt", false);
        return {};
      };

      const result = await solvePackageManagerIssue(id, upsertPackageManagerIssue(id, issue).id);

      expect(result).toMatchObject({ success: false, output: "Repair stopped, as apt was turned off" });
      expect(commands).toEqual([]);
    });
  });

  test("a running check leaves out a manager that is turned off meanwhile", async () => {
    const id = createSystem("host", ["apt", "snap"]);
    const { sshManager, commands } = fakeHost([]);
    const run = (sshManager as any).runCommand;
    (sshManager as any).runCommand = async (conn: unknown, command: string) => {
      if (command.includes("apt")) setPackageManagerEnabled("snap", false);
      await run(conn, command);
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    await checkUpdates(id).catch(() => {});

    expect(commands.some((command) => command.includes("apt list --upgradable"))).toBe(true);
    expect(commands.some((command) => /\bsnap (refresh|list)/.test(command))).toBe(false);
  });

  describe("turned off while a check runs its commands", () => {
    const APT_LIST = "Listing...\ncurl/stable 2.0 amd64 [upgradable from: 1.0]\n";

    /** Checks a system with APT, and calls `during` while the first command that matches runs. */
    async function checkAndTurnOff(isCurrent: (command: string) => boolean, during: (id: number) => void, stderr = "") {
      const id = createSystem("host", ["apt", "snap"]);
      const { sshManager, commands } = fakeHost([]);
      let done = false;
      (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
        commands.push(command);
        if (!done && isCurrent(command)) {
          done = true;
          during(id);
          return { stdout: "", stderr, exitCode: stderr ? 1 : 0 };
        }
        if (command.includes("===") && !command.includes("===RESTART_SERVICES===")) {
          return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
        }
        return { stdout: command.includes("apt list --upgradable") ? APT_LIST : "", stderr: "", exitCode: 0 };
      };
      await checkUpdates(id);
      const entry = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, id)).all().at(-1)!;
      const steps = JSON.parse(entry.steps ?? "[]") as Array<{ pkgManager: string; status: string; error: string | null }>;
      return { id, entry, aptSteps: steps.filter((step) => step.pkgManager === "apt"), commands };
    }

    const isApt = (command: string) => /\bapt\b|apt-get|dpkg/.test(command) && !command.includes("===");
    const turnOff: Array<[string, (id: number) => void]> = [
      ["for all systems", () => { setPackageManagerEnabled("apt", false); }],
      ["for the system", (id) => updateSystemPackageManagers(id, { disabledPkgManagers: ["apt"] })],
      ["for all systems, and on again", () => {
        setPackageManagerEnabled("apt", false);
        setPackageManagerEnabled("apt", true);
      }],
      ["for the system, and on again", (id) => {
        updateSystemPackageManagers(id, { disabledPkgManagers: ["apt"] });
        updateSystemPackageManagers(id, { disabledPkgManagers: [] });
      }],
    ];

    test.each(turnOff)("runs none of its further commands: %s", async (_name, during) => {
      const { id, entry, aptSteps, commands } = await checkAndTurnOff(
        (command) => command.includes("dpkg --audit"), during, "dpkg was interrupted, you must manually run 'dpkg --configure -a'",
      );

      const aptCommands = commands.filter(isApt);
      expect(aptCommands).toHaveLength(1);
      expect(aptCommands[0]).toContain("dpkg --audit");
      expect(commands.some((command) => /\bsnap (refresh|list)/.test(command))).toBe(true);
      expect(aptSteps).toMatchObject([{ status: "warning", error: expect.stringContaining("was turned off while this ran") }]);
      expect(entry).toMatchObject({ status: "success", error: null });
      expect(entry.command).not.toContain("apt list --upgradable");
      expect(getDb().select().from(packageManagerIssues).all().filter((row) => row.active)).toEqual([]);
    });

    test("does not read its installed packages", async () => {
      const { id, commands } = await checkAndTurnOff(
        (command) => command.includes("dpkg-query"), () => { setPackageManagerEnabled("apt", false); },
      );

      expect(commands.filter(isApt).at(-1)).toContain("dpkg-query");
      expect(cachedManagers(id)).not.toContain("apt");
    });

    test("off and on again once it was checked, its discarded updates do not come back", async () => {
      const { id } = await checkAndTurnOff((command) => /\bsnap (refresh|list)/.test(command), () => {
        setPackageManagerEnabled("apt", false);
        setPackageManagerEnabled("apt", true);
      });

      expect(cachedManagers(id)).not.toContain("apt");
      expect(getPkgManagerCheckedAt(id)).toMatchObject({ apt: null, snap: expect.any(String) });
    });

    test("counts as unchecked when it is on again before the check ends", async () => {
      const id = createSystem("host", ["apt", "snap"]);
      const { sshManager, commands } = fakeHost([]);
      (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
        commands.push(command);
        if (command.includes("dpkg-query")) setPackageManagerEnabled("apt", false);
        if (/\bsnap (refresh|list)/.test(command)) setPackageManagerEnabled("apt", true);
        return { stdout: command.includes("apt list --upgradable") ? APT_LIST : "", stderr: "", exitCode: 0 };
      };

      const updates = await checkUpdates(id);

      expect(getActivePkgManagers(stored(id))).toContain("apt");
      expect(updates).toEqual([]);
      expect(cachedManagers(id)).toEqual([]);
      expect(getPkgManagerCheckedAt(id)).toEqual({ apt: null, snap: expect.any(String) });
    });
  });

  describe("turned off while a detection runs", () => {
    /** Docker's probe times out. It is turned off while the matching command runs. */
    function slowDockerHost(turnOffDuring: string) {
      const { sshManager, commands } = fakeHost([]);
      (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
        commands.push(command);
        if (command.includes(turnOffDuring)) setPackageManagerEnabled("docker", false);
        if (command.includes("docker")) return { stdout: "", stderr: "timed out", exitCode: -1 };
        return command.includes("apt") ? { stdout: "found\n", stderr: "", exitCode: 0 } : { stdout: "", stderr: "", exitCode: 1 };
      };
      return commands;
    }

    test.each([["apt", false], ["docker", true]])("during the probe for %s, is not waited for", async (during, probed) => {
      const id = createSystem("host", ["apt", "docker"]);
      const commands = slowDockerHost(during);

      const res = await app.request(`/api/systems/${id}/detect-package-managers`, { method: "POST" });

      expect(res.status).toBe(200);
      expect((await res.json()).detected).toEqual(["apt"]);
      expect(commands.some((command) => command.includes("docker"))).toBe(probed);
    });
  });

  test("systems stop using it at once and discard only what it found", () => {
    const id = createSystem("host", ["apt", "docker"]);
    const other = createSystem("other", ["apt"]);
    addUpdate(id, "apt", "curl");
    addUpdate(id, "docker", "web");
    addUpdate(other, "apt", "curl");
    const issue = { issueKey: "custom_issue_detected" as const, title: "Broken", message: "Broken", repairCommand: null };
    upsertPackageManagerIssue(id, { ...issue, pkgManager: "docker" });
    upsertPackageManagerIssue(id, { ...issue, pkgManager: "apt" });

    setPackageManagerEnabled("docker", false);

    expect(getActivePkgManagers(stored(id))).toEqual(["apt"]);
    expect(cachedManagers(id)).toEqual(["apt"]);
    expect(cachedManagers(other)).toEqual(["apt"]);
    expect(listVisiblePackageManagerIssues(id).map((entry) => entry.pkgManager)).toEqual(["apt"]);
    expect(listScriptUsages("builtin:docker:check_updates")).toEqual([]);
  });

  test("is left out of what the clients see", async () => {
    const id = createSystem("host", ["docker", "apt"]);
    createSystem("containers", ["docker"]);
    setPackageManagerEnabled("docker", false);

    const { system } = await (await app.request(`/api/systems/${id}`)).json();
    expect(system).toMatchObject({ pkgManager: "apt", detectedPkgManagers: ["apt"] });

    const dashboard = await (await app.request("/api/dashboard/systems")).json();
    expect(dashboard.systems.map((entry: { name: string; pkgManager: string; detectedPkgManagers: string }) =>
      [entry.name, entry.pkgManager, entry.detectedPkgManagers])).toEqual(expect.arrayContaining([
      ["host", "apt", '["apt"]'],
      ["containers", null, "[]"],
    ]));
  });

  test("an upgrade does not fall back to a manager that is off", () => {
    const id = createSystem("host", ["apt"]);
    expect(getUpgradeAllCommandSnapshot(id).pkgManagers).toEqual(["apt"]);

    setPackageManagerEnabled("apt", false);

    expect(getUpgradeAllCommandSnapshot(id)).toMatchObject({ pkgManagers: [], command: null });
  });

  test("an upgrade falls back to the first manager that is still on", () => {
    const id = createSystem("global", ["apt", "snap"]);
    const local = createSystem("local", ["apt", "snap"], ["apt"]);
    expect(getUpgradeAllCommandSnapshot(local).pkgManagers).toEqual(["snap"]);

    setPackageManagerEnabled("apt", false);

    expect(getUpgradeAllCommandSnapshot(id)).toMatchObject({
      pkgManagers: ["snap"], command: expect.stringContaining("snap refresh"),
    });
  });

  test("turning it on again keeps the systems' own choices and detects again", async () => {
    const id = createSystem("host", ["apt"]);
    const optedOut = createSystem("opted-out", ["apt", "docker"], ["docker"]);
    setSystemOverrides(id, { "docker/check_updates": "builtin:docker:check_updates" });
    setPackageManagerEnabled("docker", false);
    expect(stored(id).pkgManagersDetectionStale).toBe(0);

    setPackageManagerEnabled("docker", true);

    expect(stored(id).pkgManagersDetectionStale).toBe(1);
    const { sshManager } = fakeHost(["apt", "docker"]);
    await detectAndStorePkgManager(id, sshManager, {} as never);
    expect(getActivePkgManagers(stored(id))).toEqual(["apt", "docker"]);
    expect(listScriptUsages("builtin:docker:check_updates").map((usage) => usage.systemId)).toEqual([id]);
    expect(getActivePkgManagers(stored(optedOut))).toEqual(["apt"]);
  });

  test("managers of databases from before the setting are on", () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    closeDatabase();
    const path = join(tempDir, "dashboard.db");
    const sqlite = new Database(path);
    sqlite.exec("ALTER TABLE custom_package_managers DROP COLUMN enabled");
    sqlite.close();

    initDatabase(path);

    expect(isEnabled("brewlinux")).toBe(true);
  });
});
