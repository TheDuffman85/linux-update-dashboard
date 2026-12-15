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

async function reset(systemId: number) {
  const ssh = getSSHManager();
  const conn = await ssh.connect(getSystem(systemId) as Record<string, unknown>, { systemId });
  try {
    const result = await ssh.runCommand(conn, "/opt/containers/fixture.py reset", 10);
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
      await reset(id);
      try {
        expect(await checkUpdates(id)).toEqual([]);
        expect(JSON.parse(getSystem(id)!.detectedPkgManagers!)).toEqual(["apt", engine]);
        const inventory = getInstalledPackages(id);
        expect(inventory.map(pkg => pkg.packageName)).toEqual(["archived", "cache", "web-1", "web.1"]);
        expect(inventory[0]).toMatchObject({ pkgManager: engine, summary: expect.stringContaining("Exited") });
        expect(JSON.stringify(getDb().select().from(updateHistory).all())).not.toContain("watchtower");

        updateSystemPackageManagers(id, {
          pkgManagerConfigs: { [engine]: { watchtowerEnabled: true } },
        });
        const updates = await checkUpdates(id);
        expect(updates.map(update => update.packageName).sort()).toEqual(["web-1", "web.1"]);
        expect(updates[0].newVersion).toMatch(/^[ab0-9]{12}$/);
        const selected = await applyUpgradePackages(id, ["web.1"]);
        expect(selected.success, selected.output).toBe(true);
        expect((await checkUpdates(id)).map(update => update.packageName)).toEqual(["web-1"]);
        const all = await applyUpgradeAll(id);
        expect(all.success, all.output).toBe(true);
        expect(await checkUpdates(id)).toEqual([]);
        const history = JSON.stringify(getDb().select().from(updateHistory).all());
        expect(history).toContain("--run-once");
      } finally {
        await reset(id);
      }
    }, 180_000);
  }
});
