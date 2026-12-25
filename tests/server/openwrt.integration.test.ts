import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "child_process";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { credentials, systems, updateCache, updateHistory } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { EXIT_CANCELLED, getSSHManager, initSSHManager } from "../../server/ssh/connection";
import { detectPackageManagers } from "../../server/ssh/detector";
import { getInstalledPackages } from "../../server/services/installed-package-service";
import { fetchRepositorySources, saveRepositorySource } from "../../server/services/repository-source-service";
import * as systemService from "../../server/services/system-service";
import { applyUpgradePackage, checkUpdates, restartServices } from "../../server/services/update-service";

// Runs against docker/test-systems (service "openwrt"):
//   docker compose -f docker/test-systems/docker-compose.yml up -d --build openwrt
const runIntegration = process.env.LUDASH_RUN_DOCKER_INTEGRATION === "1";
const integrationTest = runIntegration ? test : test.skip;
const host = process.env.LUDASH_OPENWRT_TEST_HOST ?? "127.0.0.1";
const port = Number(process.env.LUDASH_OPENWRT_TEST_PORT ?? "2022");
const container = process.env.LUDASH_OPENWRT_TEST_CONTAINER ?? "ludash-test-openwrt";

describe("OpenWrt integration", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-openwrt-integration-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    initSSHManager(1, 10, 120, getEncryptor());
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function addSystem(): number {
    const credentialId = getDb().insert(credentials).values({
      name: "root",
      kind: "usernamePassword",
      payload: JSON.stringify({ username: "root", password: getEncryptor().encrypt("testpass") }),
    }).returning({ id: credentials.id }).get().id;
    return systemService.createSystem({
      name: "OpenWrt",
      hostname: host,
      port,
      credentialId,
      hostKeyVerificationEnabled: false,
      serviceRestartEnabled: true,
    });
  }

  async function connected<T>(systemId: number, run: (conn: Awaited<ReturnType<ReturnType<typeof getSSHManager>["connect"]>>) => Promise<T>) {
    const sshManager = getSSHManager();
    const conn = await sshManager.connect(systemService.getSystem(systemId)! as Record<string, unknown>);
    try {
      return await run(conn);
    } finally {
      sshManager.disconnect(conn);
    }
  }

  async function scan(systemId: number) {
    await connected(systemId, (conn) => systemService.updateSystemInfo(systemId, getSSHManager(), conn));
    const system = systemService.getSystem(systemId)!;
    return { system, info: systemService.parseServiceRestartInfo(system.serviceRestartInfo)! };
  }

  integrationTest("detects apk and reads system information", async () => {
    const systemId = addSystem();
    expect(await connected(systemId, (conn) => detectPackageManagers(getSSHManager(), conn))).toEqual(["apk"]);

    const { system } = await scan(systemId);
    expect(system.osId).toBe("openwrt");
    expect(system.osName).toContain("OpenWrt 25.12");
    expect(system.kernel).toBeTruthy();
    expect(system.memory).toBeTruthy();
    expect(system.disk).toBeTruthy();
    expect(system.hostnameRemote).toBe("openwrt-test");
    expect(Number(system.cpuCores)).toBeGreaterThan(0);
  });

  integrationTest("maps processes to procd services and restarts them", async () => {
    execFileSync("docker", ["exec", container, "ludash-simulate-upgrade"]);
    const systemId = addSystem();
    const { system, info } = await scan(systemId);

    expect(info).toMatchObject({ status: "ok", init: "procd" });
    expect(info.services.map((service) => service.unit)).toEqual(["ludash-demo", "network", "uhttpd"]);
    // The demo service's instance is a shell; its child runs the replaced file.
    expect(info.services[0].processes).toEqual([{ pid: expect.any(Number), comm: "sleep" }]);
    expect(info.otherProcesses.map((process) => process.comm)).toEqual(["sleep"]);
    // "network" is on the default skip list; the orphan counts by its name.
    expect(system.serviceRestartCount).toBe(3);

    const result = await restartServices(systemId, ["ludash-demo", "uhttpd"]);
    expect(result).toMatchObject({ status: "success", restarted: ["ludash-demo", "uhttpd"], failed: [] });

    const after = systemService.getSystem(systemId)!;
    const remaining = systemService.parseServiceRestartInfo(after.serviceRestartInfo)!;
    expect(remaining.stale).toBeUndefined();
    expect(remaining.services.map((service) => service.unit)).toEqual(["network"]);
    // Restarting services leaves the orphan running.
    expect(after.serviceRestartCount).toBe(1);
  });

  integrationTest("keeps a stopped service stopped", async () => {
    execFileSync("docker", ["exec", container, "ludash-simulate-upgrade"]);
    const systemId = addSystem();
    await scan(systemId);
    execFileSync("docker", ["exec", container, "/etc/init.d/ludash-demo", "stop"]);
    try {
      await restartServices(systemId, ["ludash-demo"]);
      expect(() => execFileSync("docker", ["exec", container, "/etc/init.d/ludash-demo", "running"])).toThrow();
    } finally {
      execFileSync("docker", ["exec", container, "/etc/init.d/ludash-demo", "start"]);
    }
  });

  integrationTest("restarts the SSH server it is connected through", async () => {
    execFileSync("docker", ["exec", container, "sh", "-c",
      "cp -p /usr/sbin/dropbear /usr/sbin/dropbear.new && mv -f /usr/sbin/dropbear.new /usr/sbin/dropbear"]);
    const systemId = addSystem();
    const { info } = await scan(systemId);
    const result = await restartServices(systemId, ["dropbear"]);
    expect(result.status).toBe("success");
    expect((await scan(systemId)).info.services.map((service) => service.unit)).not.toContain("dropbear");
  });

  integrationTest("lists updates and installed packages and upgrades one package", async () => {
    const systemId = addSystem();
    await checkUpdates(systemId);
    const pending = () => getDb().select().from(updateCache).where(eq(updateCache.systemId, systemId)).all();
    const packages = getInstalledPackages(systemId).map((entry) => entry.packageName);
    expect(packages).toEqual(expect.arrayContaining(["busybox", "dropbear", "procd"]));
    // An earlier run may have upgraded it; the image starts with an update for it.
    const name = "jsonfilter";
    if (!pending().some((entry) => entry.packageName === name)) return;

    const result = await applyUpgradePackage(systemId, name);

    expect(result).toMatchObject({ success: true });
    expect(pending().map((entry) => entry.packageName)).not.toContain(name);
    const history = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all();
    expect(history.find((entry) => entry.action === "upgrade_package")).toMatchObject({ pkgManager: "apk", status: "success" });
  });

  integrationTest("runs and cancels a detached command without nohup, base64, or ps -o", async () => {
    const systemId = addSystem();
    await connected(systemId, async (conn) => {
      const sshManager = getSSHManager();
      expect(await sshManager.runPersistentCommand(conn, "echo \"it's done\"\nexit 7", 20))
        .toMatchObject({ stdout: "it's done\n", exitCode: 7 });

      const abort = new AbortController();
      const result = await sshManager.runPersistentCommand(conn, "echo started\nsleep 98765", 30, undefined, () => abort.abort(), {
        signal: abort.signal,
      });
      expect(result.exitCode).toBe(EXIT_CANCELLED);
      const left = await sshManager.runCommand(conn, "ps w | grep '[s]leep 98765'", 10);
      expect(left.stdout).toBe("");
    });
  });

  integrationTest("reads and edits apk repository files", async () => {
    const systemId = addSystem();
    await checkUpdates(systemId);
    getDb().update(systems).set({ repositorySourceEditingEnabled: 1 }).where(eq(systems.id, systemId)).run();
    const fetch = async () => {
      const system = systemService.getSystem(systemId)!;
      return (await fetchRepositorySources(system as never, getSSHManager(), { systemId })).files;
    };
    const path = "/etc/apk/repositories.d/customfeeds.list";
    const files = await fetch();
    expect(files.map((file) => file.path)).toEqual([path, "/etc/apk/repositories.d/distfeeds.list"]);
    expect(files[1].content).toContain("https://downloads.openwrt.org/");

    const original = files[0].content!;
    const edit = (content: string, sha256: string) => saveRepositorySource(
      systemService.getSystem(systemId)! as never,
      { path, content, baseSha256: sha256 },
      getSSHManager(),
      { systemId },
    );
    const content = `${original}# it's a test: 100% \\n ünï\n`;
    const saved = await edit(content, files[0].sha256!);
    expect((await fetch())[0].content).toBe(content);
    await edit(original, saved.file.sha256!);
    expect((await fetch())[0].content).toBe(original);
  });
});
