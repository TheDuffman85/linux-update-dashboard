import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { installedPackageCache, systems, updateCache, updateHistory } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { updateSystemPackageManagers } from "../../server/services/system-service";
import { EXIT_CANCELLED, initSSHManager } from "../../server/ssh/connection";
import { applyAutoremove, applyFullUpgradeAll, applyUpgradeAll, applyUpgradePackages, checkUpdates, getAutoremoveSupport, validateSelectedPackageUpgradeRequest } from "../../server/services/update-service";
import { SYSTEM_INFO_CMD } from "../../server/ssh/system-info";

const SYSTEM_INFO_OUTPUT = `===OS===
NAME="Debian GNU/Linux"
PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
VERSION_ID="12"
===KERNEL===
6.1.0
===HOSTNAME===
config-test
===UPTIME===
up 1 day
===ARCH===
x86_64
===CPU===
2
===MEM===
Mem:           1.9Gi       512Mi       1.0Gi
===DISK===
/dev/root        20G    5G   14G  27% /
===BOOT_ID===
boot-id
===REBOOT_FILE===
ABSENT
===NEEDS_RESTARTING===
0
===INSTALLED_KERNELS===
6.1.0
`;

describe("update service package manager configs", () => {
  let tempDir: string;
  let systemCounter = 0;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-pm-configs-"));
    systemCounter = 0;
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function insertSystem(data: {
    pkgManager: string;
    pkgManagerConfigs?: Record<string, unknown>;
  }): number {
    systemCounter += 1;
    return getDb().insert(systems).values({
      name: `${data.pkgManager}-system-${systemCounter}`,
      hostname: `${data.pkgManager}-${systemCounter}.local`,
      port: 22,
      authType: "password",
      username: "root",
      pkgManager: data.pkgManager,
      detectedPkgManagers: JSON.stringify([data.pkgManager]),
      pkgManagerConfigs: data.pkgManagerConfigs ? JSON.stringify(data.pkgManagerConfigs) : null,
    }).returning({ id: systems.id }).get().id;
  }

  test.each(["docker", "podman"])("%s inventories stopped containers without invoking Watchtower", async engine => {
    const systemId = insertSystem({ pkgManager: engine });
    const ssh = initSSHManager(1, 1, 1, getEncryptor());
    const commands: string[] = [];
    (ssh as any).connect = async () => ({});
    (ssh as any).disconnect = () => {};
    (ssh as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      const stdout = command === SYSTEM_INFO_CMD ? SYSTEM_INFO_OUTPUT
        : command.includes(`${engine} ps -a`) ? "web.1\tnginx:stable\t\t\tExited (0)\n"
        : command.includes(`command -v ${engine} `) ? "found" : "";
      return { stdout, stderr: "", exitCode: 0 };
    };
    expect(await checkUpdates(systemId)).toEqual([]);
    expect(commands.join("\n")).not.toMatch(/watchtower|\/v1\/(update|check)/i);
    expect(getDb().select().from(installedPackageCache).all()).toMatchObject([{
      packageName: "web.1", currentVersion: "nginx:stable", pkgManager: engine, summary: "Exited (0)",
    }]);
  });

  function dockerSystem() {
    const systemId = insertSystem({ pkgManager: "docker", pkgManagerConfigs: { docker: { watchtowerEnabled: true } } });
    getDb().insert(updateCache).values({ systemId, pkgManager: "docker", packageName: "web", newVersion: "new" }).run();
    const ssh = initSSHManager(1, 1, 1, getEncryptor());
    (ssh as any).connect = async () => ({});
    (ssh as any).disconnect = () => {};
    return { systemId, ssh };
  }

  test("disabling Watchtower only evicts that engine's cached updates", () => {
    const { systemId } = dockerSystem();
    getDb().insert(updateCache).values({ systemId, pkgManager: "apt", packageName: "curl", newVersion: "2" }).run();
    updateSystemPackageManagers(systemId, { pkgManagerConfigs: null });
    expect(getDb().select().from(updateCache).all()).toMatchObject([{ pkgManager: "apt" }]);
  });

  test("an in-flight check cannot restore disabled updates", async () => {
    const { systemId, ssh } = dockerSystem();
    let disabled = false;
    (ssh as any).runCommand = async (_conn: unknown, command: string) => {
      let stdout = command === SYSTEM_INFO_CMD ? SYSTEM_INFO_OUTPUT : "";
      if (command.includes("--monitor-only")) {
        updateSystemPackageManagers(systemId, { pkgManagerConfigs: null });
        disabled = true;
        stdout = JSON.stringify({ containers: [{ name: "web", state: "Stale", update_available: true }] });
      }
      return { stdout, stderr: "", exitCode: 0 };
    };
    expect(await checkUpdates(systemId)).toEqual([]);
    expect(disabled).toBe(true);
    expect(getDb().select().from(updateCache).all()).toEqual([]);
  });

  test("uses a long check timeout and cleans up the same helper after timeout", async () => {
    const { systemId, ssh } = dockerSystem();
    const commands: [string, number][] = [];
    (ssh as any).runCommand = async (_conn: unknown, command: string, timeout: number) => {
      commands.push([command, timeout]);
      if (command.includes("--monitor-only")) return { stdout: "", stderr: "Command timed out after 3600s", exitCode: -1 };
      const stdout = command === SYSTEM_INFO_CMD ? SYSTEM_INFO_OUTPUT : command.includes("command -v docker ") ? "found" : "";
      return { stdout, stderr: "", exitCode: 0 };
    };
    await expect(checkUpdates(systemId)).rejects.toThrow(/Watchtower check/);
    const [check, timeout] = commands.find(([command]) => command.includes("--monitor-only"))!;
    expect(timeout).toBe(3600);
    const name = check.match(/--name (\S+)/)![1];
    expect(commands.some(([command]) => command.includes(`docker wait ${name}`))).toBe(true);
  });

  test.each(["all", "selected"])("stops and waits before confirming cancellation of %s", async mode => {
    const { systemId, ssh } = dockerSystem();
    let helper = "";
    let cleanup = "";
    (ssh as any).runPersistentCommand = async (_conn: unknown, command: string) => {
      helper = command.match(/--name (\S+)/)![1];
      return { stdout: "", stderr: "cancelled", exitCode: EXIT_CANCELLED };
    };
    (ssh as any).runCommand = async (_conn: unknown, command: string) => {
      cleanup = command;
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const result = await (mode === "all" ? applyUpgradeAll(systemId) : applyUpgradePackages(systemId, ["web"]));
    expect(result.cancelled).toBe(true);
    expect(cleanup).toContain(`docker stop -t 10 ${helper}`);
    expect(cleanup).toContain(`docker wait ${helper}`);
  });

  test("reports an unknown upgrade state if the engine cannot confirm cancellation", async () => {
    const { systemId, ssh } = dockerSystem();
    (ssh as any).runPersistentCommand = async () => ({ stdout: "", stderr: "cancelled", exitCode: EXIT_CANCELLED });
    (ssh as any).runCommand = async () => ({ stdout: "", stderr: "unreachable", exitCode: 1 });
    expect(await applyUpgradeAll(systemId)).toMatchObject({
      success: false, cancelled: false, stateUnknown: true, output: expect.stringContaining("Could not confirm"),
    });
    expect(getDb().select().from(updateHistory).all()).toMatchObject([{ status: "failed" }]);
  });

  test("records skipped containers as an upgrade warning", async () => {
    const { systemId, ssh } = dockerSystem();
    (ssh as any).runPersistentCommand = async () => ({ stdout: "Watchtower skipped web: pull refused\n", stderr: "", exitCode: 0 });
    (ssh as any).runCommand = async (_conn: unknown, command: string) => ({
      stdout: command === SYSTEM_INFO_CMD ? SYSTEM_INFO_OUTPUT : command.includes("--monitor-only") ? '{"containers":[]}' : "",
      stderr: "", exitCode: 0,
    });
    expect(await applyUpgradeAll(systemId)).toMatchObject({ success: true, warning: true });
    expect(getDb().select().from(updateHistory).all()).toContainEqual(expect.objectContaining({ status: "warning" }));
  });

  test("refuses stale and ambiguous container selections", () => {
    const systemId = insertSystem({ pkgManager: "docker" });
    const row = { systemId, packageName: "nginx", newVersion: "new" };
    const db = getDb();
    db.insert(updateCache).values({ ...row, pkgManager: "docker" }).run();
    const select = () => validateSelectedPackageUpgradeRequest(systemId, ["nginx"]);
    expect(select).toThrow(/Watchtower is disabled/);
    db.update(systems).set({
      pkgManagerConfigs: JSON.stringify({ docker: { watchtowerEnabled: true } }),
    }).where(eq(systems.id, systemId)).run();
    expect(select()).toEqual({ packageNames: ["nginx"] });
    db.insert(updateCache).values({ ...row, pkgManager: "apt" }).run();
    expect(select).toThrow(/Multiple managers/);
  });

  describe("applyUpgradeAll with excluded packages", () => {
    function setup(pkgManagerConfigs?: Record<string, unknown>, held = "") {
      const systemId = insertSystem({ pkgManager: "apt", pkgManagerConfigs });
      getDb().insert(updateCache).values([
        { systemId, pkgManager: "apt", packageName: "curl", newVersion: "2" },
        { systemId, pkgManager: "apt", packageName: "openssl", newVersion: "2" },
        { systemId, pkgManager: "apt", packageName: "linux-image", newVersion: "2", isKeptBack: 1 },
        { systemId, pkgManager: "snap", packageName: "core22", newVersion: "2" },
        { systemId, pkgManager: "snap", packageName: "lxd", newVersion: "2", isKeptBack: 1 },
      ]).run();
      const ssh = initSSHManager(1, 1, 1, getEncryptor());
      const commands: string[] = [];
      (ssh as any).connect = async () => ({});
      (ssh as any).disconnect = () => {};
      (ssh as any).runPersistentCommand = async (_conn: unknown, command: string) => {
        commands.push(command);
        return { stdout: "ok", stderr: "", exitCode: 0 };
      };
      (ssh as any).runCommand = async (_conn: unknown, command: string) => ({
        stdout: command === SYSTEM_INFO_CMD ? SYSTEM_INFO_OUTPUT : command.includes("apt-mark showhold") ? held : "",
        stderr: "", exitCode: 0,
      });
      return { systemId, commands };
    }
    const aptInstall = "install --only-upgrade -y";

    test("upgrades the rest of that manager by name and the other managers as usual", async () => {
      const { systemId, commands } = setup();
      await applyUpgradeAll(systemId, { excludedPackages: [{ pkgManager: "apt", packageName: "curl" }] });
      expect(commands).toHaveLength(2);
      const apt = commands.find((command) => command.includes("apt-get"))!;
      // A normal upgrade leaves kept-back packages alone, so they are not named either.
      expect(apt).toContain(`${aptInstall} openssl;`);
      expect(apt).not.toContain("linux-image");
      expect(commands.find((command) => command.includes("snap"))).toContain("snap refresh;");
    });

    test("skips a manager without packages left", async () => {
      const { systemId, commands } = setup();
      // lxd is held on the host, so nothing of snap is left.
      await applyUpgradeAll(systemId, { excludedPackages: [{ pkgManager: "snap", packageName: "core22" }] });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toContain("upgrade -y");
    });

    test("a full upgrade includes kept-back packages, except those on hold", async () => {
      const options = {
        defaultUpgradeModeOverride: "aggressive" as const,
        excludedPackages: [{ pkgManager: "apt", packageName: "curl" }],
      };
      const free = setup();
      await applyUpgradeAll(free.systemId, options);
      expect(free.commands.some((command) => command.includes(`${aptInstall} linux-image openssl;`))).toBe(true);

      const onHold = setup(undefined, "linux-image\n");
      await applyUpgradeAll(onHold.systemId, options);
      expect(onHold.commands.some((command) => command.includes(`${aptInstall} openssl;`))).toBe(true);
    });

    test("never falls back to upgrading everything when nothing is left", async () => {
      const { systemId, commands } = setup();
      const result = await applyUpgradeAll(systemId, {
        excludedPackages: [
          { pkgManager: "apt", packageName: "curl" },
          { pkgManager: "apt", packageName: "openssl" },
          { pkgManager: "snap", packageName: "core22" },
        ],
      });
      expect(result).toMatchObject({ success: false, output: expect.stringContaining("left out") });
      expect(commands).toEqual([]);
    });
  });

  test("applyUpgradeAll uses configured apt and dnf upgrade defaults", async () => {
    const db = getDb();
    const aptSystemId = insertSystem({
      pkgManager: "apt",
      pkgManagerConfigs: {
        apt: { defaultUpgradeMode: "full-upgrade" },
      },
    });
    const dnfSystemId = insertSystem({
      pkgManager: "dnf",
      pkgManagerConfigs: {
        dnf: { defaultUpgradeMode: "distro-sync" },
      },
    });

    db.insert(updateCache).values([
      { systemId: aptSystemId, pkgManager: "apt", packageName: "curl", newVersion: "2.0" },
      { systemId: dnfSystemId, pkgManager: "dnf", packageName: "curl", newVersion: "2.0" },
    ]).run();

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const commands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      return { stdout: "ok", stderr: "", exitCode: 0 };
    };
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === SYSTEM_INFO_CMD) {
        return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
      }
      if (command.includes("dpkg --audit")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("apt-get -o DPkg::Lock::Timeout=60 update -qq")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("apt list --upgradable")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("apt-get -s -o Debug::NoLocking=1 upgrade")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("dnf check-update --quiet")) {
        return { stdout: "EXIT:0\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${command}`);
    };

    await applyUpgradeAll(aptSystemId);
    await applyUpgradeAll(dnfSystemId);

    expect(commands.some((command) => command.includes("apt-get -o DPkg::Lock::Timeout=60 full-upgrade -y"))).toBe(true);
    expect(commands.some((command) => command.includes("dnf distro-sync -y"))).toBe(true);

    commands.length = 0;
    await applyUpgradeAll(aptSystemId, { defaultUpgradeModeOverride: "standard" });
    await applyUpgradeAll(dnfSystemId, { defaultUpgradeModeOverride: "standard" });

    expect(commands.some((command) => command.includes("apt-get -o DPkg::Lock::Timeout=60 upgrade -y"))).toBe(true);
    expect(commands.some((command) => command.includes("dnf upgrade -y"))).toBe(true);
  });

  test("applyAutoremove uses active managers even when no updates are cached", async () => {
    const systemId = insertSystem({ pkgManager: "apt" });
    expect(getAutoremoveSupport(systemId)).toEqual({
      supportedManagers: ["apt"],
      skippedManagers: [],
    });

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const persistentCommands: string[] = [];
    const checkCommands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async (_conn: unknown, command: string) => {
      persistentCommands.push(command);
      return { stdout: "removed", stderr: "", exitCode: 0 };
    };
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      checkCommands.push(command);
      if (command === SYSTEM_INFO_CMD) {
        return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const result = await applyAutoremove(systemId);

    expect(result.success).toBe(true);
    expect(persistentCommands).toHaveLength(1);
    expect(persistentCommands[0]).toContain("apt-get -o DPkg::Lock::Timeout=60 autoremove -y");
    expect(checkCommands.some((command) => command.includes("apt-get -o DPkg::Lock::Timeout=60 update -qq"))).toBe(true);
    expect(getDb().select().from(updateHistory).all().some((row) =>
      row.systemId === systemId && row.action === "autoremove" && row.status === "success"
    )).toBe(true);
  });

  test("applyAutoremove can be limited to some package managers", async () => {
    const systemId = insertSystem({ pkgManager: "apt" });
    getDb().update(systems)
      .set({ detectedPkgManagers: JSON.stringify(["apt", "flatpak"]) })
      .where(eq(systems.id, systemId))
      .run();
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const persistentCommands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async (_conn: unknown, command: string) => {
      persistentCommands.push(command);
      return { stdout: "removed", stderr: "", exitCode: 0 };
    };
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => ({
      stdout: command === SYSTEM_INFO_CMD ? SYSTEM_INFO_OUTPUT : "", stderr: "", exitCode: 0,
    });

    expect((await applyAutoremove(systemId, { onlyPkgManagers: ["flatpak", "docker"] })).success).toBe(true);
    expect(persistentCommands).toHaveLength(1);
    expect(persistentCommands[0]).toContain("flatpak uninstall --unused -y");

    expect(await applyAutoremove(systemId, { onlyPkgManagers: ["docker"] })).toMatchObject({
      success: false, output: "Autoremove is not supported for docker on this system",
    });
    expect(persistentCommands).toHaveLength(1);
  });

  test("applyAutoremove continues after one manager command fails", async () => {
    const systemId = insertSystem({ pkgManager: "apt" });
    getDb().update(systems)
      .set({ detectedPkgManagers: JSON.stringify(["apt", "flatpak"]) })
      .where(eq(systems.id, systemId))
      .run();

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const persistentCommands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async (_conn: unknown, command: string) => {
      persistentCommands.push(command);
      if (command.includes("apt-get")) throw new Error("apt failed");
      return { stdout: "removed", stderr: "", exitCode: 0 };
    };
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === SYSTEM_INFO_CMD) {
        return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const result = await applyAutoremove(systemId);
    const autoremoveRows = getDb().select().from(updateHistory).all()
      .filter((row) => row.systemId === systemId && row.action === "autoremove");

    expect(result.success).toBe(false);
    expect(persistentCommands.some((command) => command.includes("apt-get"))).toBe(true);
    expect(persistentCommands.some((command) => command.includes("flatpak uninstall --unused -y"))).toBe(true);
    expect(autoremoveRows.map((row) => row.status)).toEqual(["failed", "success"]);
  });

  test("threads DNF and YUM EULA config into upgrade commands", async () => {
    const db = getDb();
    const dnfSystemId = insertSystem({
      pkgManager: "dnf",
      pkgManagerConfigs: {
        dnf: { defaultUpgradeMode: "distro-sync", autoAcceptEulaOnUpgrade: true },
      },
    });
    const yumSystemId = insertSystem({
      pkgManager: "yum",
      pkgManagerConfigs: {
        yum: { autoAcceptEulaOnUpgrade: true },
      },
    });

    db.insert(updateCache).values([
      { systemId: dnfSystemId, pkgManager: "dnf", packageName: "msodbcsql18", newVersion: "18.6.2.1-1" },
      { systemId: yumSystemId, pkgManager: "yum", packageName: "msodbcsql18", newVersion: "18.6.2.1-1" },
    ]).run();

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const commands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      return { stdout: "ok", stderr: "", exitCode: 0 };
    };
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === SYSTEM_INFO_CMD) {
        return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
      }
      if (command.includes("dnf check-update --quiet")) {
        return { stdout: "EXIT:0\n", stderr: "", exitCode: 0 };
      }
      if (command.includes("yum check-update --quiet")) {
        return { stdout: "EXIT:0\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${command}`);
    };

    await applyUpgradeAll(dnfSystemId);
    await applyUpgradeAll(yumSystemId);

    expect(commands.some((command) => command.includes("env ACCEPT_EULA=Y dnf"))).toBe(true);
    expect(commands.some((command) => command.includes("env ACCEPT_EULA=Y yum update -y"))).toBe(true);
  });

  test("applyFullUpgradeAll still forces full-upgrade semantics", async () => {
    const db = getDb();
    const systemId = insertSystem({
      pkgManager: "apt",
      pkgManagerConfigs: {
        apt: { defaultUpgradeMode: "upgrade" },
      },
    });
    db.insert(updateCache).values({
      systemId,
      pkgManager: "apt",
      packageName: "curl",
      newVersion: "2.0",
    }).run();

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const commands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      return { stdout: "ok", stderr: "", exitCode: 0 };
    };
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === SYSTEM_INFO_CMD) {
        return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
      }
      if (command.includes("dpkg --audit")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("apt-get -o DPkg::Lock::Timeout=60 update -qq")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("apt list --upgradable")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("apt-get -s -o Debug::NoLocking=1 upgrade")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${command}`);
    };

    await applyFullUpgradeAll(systemId);

    expect(commands.some((command) => command.includes("apt-get -o DPkg::Lock::Timeout=60 full-upgrade -y"))).toBe(true);
  });

  test("checkUpdates threads package-manager refresh config into commands", async () => {
    const dnfSystemId = insertSystem({
      pkgManager: "dnf",
      pkgManagerConfigs: {
        dnf: { refreshMetadataOnCheck: true },
      },
    });
    const dnfAutoAcceptSystemId = insertSystem({
      pkgManager: "dnf",
      pkgManagerConfigs: {
        dnf: { autoAcceptNewSigningKeysOnCheck: true },
      },
    });
    const yumSystemId = insertSystem({
      pkgManager: "yum",
      pkgManagerConfigs: {
        yum: { autoAcceptNewSigningKeysOnCheck: true },
      },
    });
    const pacmanSystemId = insertSystem({
      pkgManager: "pacman",
      pkgManagerConfigs: {
        pacman: { refreshDatabasesOnCheck: false },
      },
    });
    const apkSystemId = insertSystem({
      pkgManager: "apk",
      pkgManagerConfigs: {
        apk: { refreshIndexesOnCheck: false },
      },
    });
    const flatpakSystemId = insertSystem({
      pkgManager: "flatpak",
      pkgManagerConfigs: {
        flatpak: { refreshAppstreamOnCheck: false },
      },
    });

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const commands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runCommand = async (
      _conn: unknown,
      command: string,
      _timeout?: number,
      _sudoPassword?: string,
      _onData?: (chunk: string, stream: "stdout" | "stderr") => void,
    ) => {
      commands.push(command);
      if (command === SYSTEM_INFO_CMD) {
        return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
      }
      if (command.includes("dnf") && command.includes("check-update")) {
        return { stdout: "EXIT:0\n", stderr: "", exitCode: 0 };
      }
      if (command.includes("yum") && command.includes("check-update")) {
        return { stdout: "EXIT:0\n", stderr: "", exitCode: 0 };
      }
      if (command.includes("pacman -Qu")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("pacman -Sy")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("apk list -u")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("apk update")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command.includes("cat /etc/apk/world")) {
        return { stdout: "===LUDASH_APK_WORLD_STATUS:0===\n", stderr: "", exitCode: 0 };
      }
      if (command.includes("apk upgrade --simulate")) {
        return { stdout: "OK: 8 MiB in 14 packages\n===LUDASH_APK_SIMULATION_STATUS:0===\n", stderr: "", exitCode: 0 };
      }
      if (command.includes("flatpak remote-ls --updates")) {
        return { stdout: "===INSTALLED===\n===UPDATES===\n", stderr: "", exitCode: 0 };
      }
      if (command.includes("flatpak update --appstream")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${command}`);
    };

    await checkUpdates(dnfSystemId);
    expect(commands.some((command) => command.includes("dnf check-update --refresh --quiet"))).toBe(true);

    commands.length = 0;
    await checkUpdates(dnfAutoAcceptSystemId);
    expect(commands.some((command) => command.includes("sudo -S -p '' dnf -y check-update --quiet"))).toBe(true);

    commands.length = 0;
    await checkUpdates(yumSystemId);
    expect(commands.some((command) => command.includes("sudo -S -p '' yum -y check-update --quiet"))).toBe(true);

    commands.length = 0;
    await checkUpdates(pacmanSystemId);
    expect(commands.some((command) => command.includes('if [ "false" != "false" ]; then') && command.includes("pacman -Sy"))).toBe(true);

    commands.length = 0;
    await checkUpdates(apkSystemId);
    expect(commands.some((command) => command.includes('if [ "false" != "false" ]; then') && command.includes("apk update"))).toBe(true);

    commands.length = 0;
    await checkUpdates(flatpakSystemId);
    expect(commands.some((command) => command.includes('if [ "false" != "false" ]; then') && command.includes("flatpak update --appstream"))).toBe(true);
  });

  test("threads DNF EULA config into full-upgrade and selected-package commands", async () => {
    const db = getDb();
    const systemId = insertSystem({
      pkgManager: "dnf",
      pkgManagerConfigs: {
        dnf: {
          defaultUpgradeMode: "distro-sync",
          autoAcceptEulaOnUpgrade: true,
        },
      },
    });
    db.insert(updateCache).values({
      systemId,
      pkgManager: "dnf",
      packageName: "msodbcsql18",
      newVersion: "18.6.2.1-1",
    }).run();

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const commands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      return { stdout: "ok", stderr: "", exitCode: 0 };
    };
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === SYSTEM_INFO_CMD) {
        return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
      }
      if (command.includes("dnf check-update --quiet")) {
        return { stdout: "EXIT:0\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${command}`);
    };

    await applyFullUpgradeAll(systemId);
    // The full-upgrade path rechecks and refreshes cached updates; reseed the selected package path.
    db.delete(updateCache).run();
    db.insert(updateCache).values({
      systemId,
      pkgManager: "dnf",
      packageName: "msodbcsql18",
      newVersion: "18.6.2.1-1",
    }).run();
    await applyUpgradePackages(systemId, ["msodbcsql18"]);

    expect(commands.some((command) => command.includes("ACCEPT_EULA=Y dnf distro-sync -y"))).toBe(true);
    expect(commands.some((command) => command.includes("ACCEPT_EULA=Y dnf upgrade -y msodbcsql18"))).toBe(true);
  });

  test("adds a license-acceptance hint for DNF upgrade failures that require a tty", async () => {
    const db = getDb();
    const systemId = insertSystem({
      pkgManager: "dnf",
    });
    db.insert(updateCache).values({
      systemId,
      pkgManager: "dnf",
      packageName: "msodbcsql18",
      newVersion: "18.6.2.1-1",
    }).run();

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runPersistentCommand = async () => ({
      stdout: [
        "Running transaction",
        "  Running scriptlet: msodbcsql18-18.6.2.1-1.x86_64",
        "/var/tmp/rpm-tmp.0iTrPf: line 17: /dev/tty: No such device or address",
        "error: %prein(msodbcsql18-18.6.2.1-1.x86_64) scriptlet failed, exit status 1",
      ].join("\n"),
      stderr: "Error in PREIN scriptlet in rpm package msodbcsql18",
      exitCode: 1,
    });
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === SYSTEM_INFO_CMD) {
        return { stdout: SYSTEM_INFO_OUTPUT, stderr: "", exitCode: 0 };
      }
      if (command.includes("dnf check-update --quiet")) {
        return { stdout: "EXIT:0\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${command}`);
    };

    const result = await applyUpgradeAll(systemId);

    expect(result.success).toBe(false);
    expect(result.output).toContain("interactive license acceptance");
    expect(result.output).toContain("automatic EULA acceptance");
  });
});
