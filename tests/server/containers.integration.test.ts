import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { updateHistory } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { createCredential } from "../../server/services/credential-service";
import { getInstalledPackages } from "../../server/services/installed-package-service";
import { createSystem, getSystem, updateSystemPackageManagers } from "../../server/services/system-service";
import { applyUpgradeAll, applyUpgradePackages, checkUpdates } from "../../server/services/update-service";
import { getSSHManager, initSSHManager } from "../../server/ssh/connection";

async function fixture(systemId: number, action: "reset" | "require-auth") {
  const ssh = getSSHManager();
  const conn = await ssh.connect(getSystem(systemId) as Record<string, unknown>, { systemId });
  try {
    const result = await ssh.runCommand(conn, `/opt/containers/fixture.py ${action}`, 10);
    expect(result.exitCode, result.stderr).toBe(0);
  } finally {
    ssh.disconnect(conn);
  }
}

describe.skipIf(process.env.LUDASH_RUN_DOCKER_INTEGRATION !== "1")("container engine SSH fixtures", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-containers-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    initSSHManager(2, 10, 300, getEncryptor());
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  for (const [engine, port] of [
    ["docker", Number(process.env.LUDASH_DOCKER_TEST_PORT ?? 2020)],
    ["podman", Number(process.env.LUDASH_PODMAN_TEST_PORT ?? 2021)],
  ] as const) {
    test(`${engine} inventories, checks and upgrades with Watchtower enabled`, async () => {
      const credentialId = createCredential({
        name: "Fixture SSH", kind: "usernamePassword", payload: { username: "testuser", password: "testpass" },
      });
      const id = createSystem({
        name: engine,
        hostname: "127.0.0.1",
        port,
        credentialId,
        hostKeyVerificationEnabled: false,
        disabledPkgManagers: ["apt"],
      });
      await fixture(id, "reset");
      try {
        expect(await checkUpdates(id)).toEqual([]);
        expect(JSON.parse(getSystem(id)!.detectedPkgManagers!)).toEqual(["apt", engine]);
        const inventory = getInstalledPackages(id);
        expect(inventory.map(pkg => pkg.packageName)).toEqual(["archived", "cache", "web-1", "web.1"]);
        expect(inventory[0]).toMatchObject({ pkgManager: engine, summary: "Exited (0)", repository: "fixture/archived:latest" });
        expect(inventory.map(pkg => pkg.currentVersion)).toEqual([
          "sha256:aaaaaaaaaaaa", "sha256:bbbbbbbbbbbb", "sha256:aaaaaaaaaaaa", "1.0.0",
        ]);
        expect(JSON.stringify(getDb().select().from(updateHistory).all())).not.toContain("watchtower");

        const registryId = createCredential({
          name: "Fixture registry", kind: "usernamePassword", payload: { username: "robot", password: "fixture-token" },
        });
        await fixture(id, "require-auth");
        updateSystemPackageManagers(id, {
          pkgManagerConfigs: { [engine]: { watchtowerEnabled: true } },
          pkgManagerSecretRefs: { [engine]: { "registry:registry.example.com:5000": registryId } },
        });
        const updates = await checkUpdates(id);
        expect(updates.map(update => update.packageName).sort()).toEqual(["web-1", "web.1"]);
        expect(updates[0].newVersion).toMatch(/^[ab0-9]{12}$/);
        expect(updates.find(update => update.packageName === "web.1"))
          .toMatchObject({ currentVersionLabel: "1.0.0", newVersionLabel: "1.1.0" });
        expect(updates.find(update => update.packageName === "web-1"))
          .toMatchObject({ currentVersionLabel: "sha256:aaaaaaaaaaaa", newVersionLabel: "sha256:bbbbbbbbbbbb" });
        const selected = await applyUpgradePackages(id, ["web.1"]);
        expect(selected.success, selected.output).toBe(true);
        expect((await checkUpdates(id)).map(update => update.packageName)).toEqual(["web-1"]);
        expect(getInstalledPackages(id).find(pkg => pkg.packageName === "web.1")?.currentVersion).toBe("1.1.0");
        const all = await applyUpgradeAll(id);
        expect(all.success, all.output).toBe(true);
        expect(await checkUpdates(id)).toEqual([]);
        updateSystemPackageManagers(id, {
          pkgManagerConfigs: { [engine]: { watchtowerEnabled: true, watchtowerIncludeStopped: true } },
        });
        expect((await checkUpdates(id)).map(update => update.packageName)).toEqual(["archived"]);
        const watchtower = { watchtowerEnabled: true, watchtowerIncludeStopped: true };
        updateSystemPackageManagers(id, {
          pkgManagerConfigs: { [engine]: { ...watchtower, watchtowerArgs: "--disable-containers 'cache,archived'" } },
        });
        expect(await checkUpdates(id)).toEqual([]);
        updateSystemPackageManagers(id, { pkgManagerConfigs: { [engine]: watchtower } });
        expect((await checkUpdates(id)).map(update => update.packageName)).toEqual(["archived"]);
        const stopped = await applyUpgradePackages(id, ["archived"]);
        expect(stopped.success, stopped.output).toBe(true);
        expect(await checkUpdates(id)).toEqual([]);
        const history = JSON.stringify(getDb().select().from(updateHistory).all());
        expect(history).toContain("--run-once");
        expect(history).not.toContain("fixture-token");
        expect(history).not.toContain(Buffer.from("robot:fixture-token").toString("base64"));
      } finally {
        await fixture(id, "reset");
      }
    }, 180_000);
  }
});
