import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { dashboardGroups, hiddenUpdates, packageManagerIssues, settings, systems, updateCache, updateHistory, upgradeBatches, upgradeBatchItems } from "../../server/db/schema";
import dashboardRoutes from "../../server/routes/dashboard";
import { listSystems, listVisibleSystems } from "../../server/services/system-service";
import { initEncryptor } from "../../server/security";
import { createCustomPackageManager, createScript, updateCustomPackageManager } from "../../server/services/script-service";
import { logger } from "../../server/logger";
import { eq } from "drizzle-orm";

vi.mock("../../server/generated/distro-lifecycle-data.json", async () => ({
  default: { catalog: (await import("../fixtures/distro-lifecycle-catalog.json")).default },
}));

describe("dashboard routes", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-dashboard-routes-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    vi.useRealTimers();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("counts finished and failed system upgrades only in the requested batch", async () => {
    const db = getDb();
    const [batch, other] = db.insert(upgradeBatches).values([{}, {}]).returning().all();
    const statuses = ["queued", "running", "success", "warning", "failed", "cancelled"];
    const hosts = db.insert(systems).values(statuses.map((status) => ({
      name: status, hostname: status, authType: "password" as const, username: "root",
    }))).returning().all();
    db.insert(upgradeBatchItems).values([
      ...hosts.map((host, i) => ({ batchId: batch.id, systemId: host.id, status: statuses[i] })),
      { batchId: batch.id, systemId: hosts[0].id, kind: "group_post", status: "failed" },
      { batchId: other.id, systemId: hosts[0].id, status: "failed" },
    ]).run();
    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);
    const res = await app.request(`/api/dashboard/upgrade-batches/${batch.id}/progress`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      total: 6,
      finished: 4,
      failed: 1,
      startedAt: batch.createdAt,
      completedAt: null,
      systems: hosts.map((host, i) => ({ id: host.id, name: host.name, status: statuses[i] })),
    });
    expect((await app.request("/api/dashboard/upgrade-batches/999/progress")).status).toBe(404);
  });

  test("reports a finished batch's end as its last upgrade's, not its group scripts'", async () => {
    const db = getDb();
    const [batch] = db.insert(upgradeBatches).values([{ startedAt: "2026-01-01 10:00:00.000" }]).returning().all();
    const [a, b] = db.insert(systems).values(["a", "b"].map((name) => ({
      name, hostname: name, authType: "password" as const, username: "root",
    }))).returning().all();
    db.insert(upgradeBatchItems).values([
      { batchId: batch.id, systemId: a.id, status: "success", completedAt: "2026-01-01 10:20:00.000" },
      { batchId: batch.id, systemId: b.id, status: "failed", completedAt: "2026-01-01 10:05:00.000" },
      { batchId: batch.id, systemId: a.id, kind: "group_post", status: "running", completedAt: null },
    ]).run();
    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);
    const body = await (await app.request(`/api/dashboard/upgrade-batches/${batch.id}/progress`)).json();
    expect(body).toMatchObject({
      total: 2,
      finished: 2,
      startedAt: "2026-01-01 10:00:00.000",
      completedAt: "2026-01-01 10:20:00.000",
    });
  });

  test("still lists every system when one has an autoremove script that cannot be resolved", async () => {
    createCustomPackageManager({
      name: "release-tool", label: "release-tool", configEntries: [{ key: "channel", defaultValue: "stable" }],
    });
    createScript({
      name: "Own autoremove", type: "package_manager", operation: "autoremove", pkgManager: "release-tool",
      steps: [{ label: "Run", command: "release-tool prune {{config.channel}}" }], isDefault: true,
    });
    getDb().insert(systems).values(["release-tool", "apt"].map((pkgManager) => ({
      name: pkgManager, hostname: pkgManager, username: "root", pkgManager, detectedPkgManagers: JSON.stringify([pkgManager]),
    }))).run();
    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);
    const support = async () => {
      const res = await app.request("/api/dashboard/systems");
      expect(res.status).toBe(200);
      const { systems: listed } = await res.json() as { systems: Array<{ name: string; autoremoveSupport: unknown }> };
      return Object.fromEntries(listed.map((system) => [system.name, system.autoremoveSupport]));
    };
    const apt = { supportedManagers: ["apt"], skippedManagers: [] };
    expect(await support()).toEqual({ "release-tool": { supportedManagers: ["release-tool"], skippedManagers: [] }, apt });

    updateCustomPackageManager("release-tool", {
      label: "release-tool",
      configEntries: [{ key: "channel", defaultValue: "", secret: true, envVar: "RELEASE_TOOL_CHANNEL" }],
    });
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      for (let request = 0; request < 2; request += 1) {
        expect(await support()).toEqual({ "release-tool": { supportedManagers: [], skippedManagers: [] }, apt });
      }
      expect(error).toHaveBeenCalledOnce();
      expect(error.mock.calls[0][1]).toMatchObject({ error: expect.stringContaining("secret entry") });
    } finally {
      error.mockRestore();
    }
  });

  test("hides hidden systems from dashboard stats and systems list", async () => {
    const db = getDb();
    db.insert(systems).values([
      {
        name: "Visible",
        hostname: "visible.local",
        port: 22,
        authType: "password",
        username: "root",
        isReachable: 1,
        hidden: 0,
      },
      {
        name: "Hidden",
        hostname: "hidden.local",
        port: 22,
        authType: "password",
        username: "root",
        isReachable: 1,
        hidden: 1,
      },
    ]).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const statsRes = await app.request("/api/dashboard/stats");
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.json();
    expect(statsBody.stats.total).toBe(1);

    const systemsRes = await app.request("/api/dashboard/systems");
    expect(systemsRes.status).toBe(200);
    const systemsBody = await systemsRes.json();
    expect(systemsBody.systems).toHaveLength(1);
    expect(systemsBody.systems[0].name).toBe("Visible");
  });

  test("adds hidden systems to the dashboard systems with scope=all", async () => {
    const base = { port: 22, authType: "password", username: "root", isReachable: 1 } as const;
    getDb().insert(systems).values([
      { ...base, name: "Visible", hostname: "visible.local", hidden: 0 },
      { ...base, name: "Hidden", hostname: "hidden.local", hidden: 1 },
    ]).run();
    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const body = await (await app.request("/api/dashboard/systems?scope=all")).json();
    expect(body.systems.map((system: { name: string; hidden: number }) => [system.name, system.hidden]))
      .toEqual([["Hidden", 1], ["Visible", 0]]);
  });

  test("never sends stored credentials or host keys, hidden systems included", async () => {
    const base = { port: 22, authType: "password", username: "root" } as const;
    const secrets = {
      encryptedPassword: "enc-password",
      encryptedPrivateKey: "enc-private-key",
      encryptedKeyPassphrase: "enc-passphrase",
      encryptedSudoPassword: "enc-sudo",
      trustedHostKey: "AAAAC3NzaC1lZDI1NTE5AAAA",
      trustedHostKeyAlgorithm: "ssh-ed25519",
      lastNotifiedHash: "notified-hash",
    };
    // A custom field saved as plain text, as before the field became a secret.
    const pkgManagerConfigs = JSON.stringify({
      apt: { defaultUpgradeMode: "full-upgrade", autoHideKeptBackUpdates: true },
      dnf: { defaultUpgradeMode: "distro-sync" },
      custom: { token: "plain-secret" },
    });
    getDb().insert(systems).values([
      { ...base, ...secrets, pkgManagerConfigs, name: "Visible", hostname: "visible.local", hidden: 0 },
      { ...base, ...secrets, pkgManagerConfigs, name: "Hidden", hostname: "hidden.local", hidden: 1 },
    ]).run();
    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const body = await (await app.request("/api/dashboard/systems?scope=all")).json();
    expect(body.systems).toHaveLength(2);
    for (const system of body.systems) {
      for (const field of Object.keys(secrets).filter((key) => key !== "trustedHostKeyAlgorithm")) {
        expect(system).not.toHaveProperty(field);
      }
      expect(system.trustedHostKeyAlgorithm).toBe("ssh-ed25519");
      // Only what the dashboard reads: the default upgrade modes.
      // A JSON string, as API clients have always read it.
      expect(JSON.parse(system.pkgManagerConfigs)).toEqual({
        apt: { defaultUpgradeMode: "full-upgrade" },
        dnf: { defaultUpgradeMode: "distro-sync" },
      });
    }
    expect(JSON.stringify(body)).not.toMatch(/enc-|AAAAC3Nza|notified-hash|plain-secret/);
  });

  test("lists systems everywhere in dashboard order, whatever their stored sort order", async () => {
    const db = getDb();
    const [second, first] = db.insert(dashboardGroups).values([
      { name: "Second", sortOrder: 1 },
      { name: "First", sortOrder: 0 },
    ]).returning({ id: dashboardGroups.id }).all();
    db.insert(settings).values({ key: "dashboard_ungrouped_sort_order", value: "2" }).run();
    const base = { port: 22, authType: "password", username: "root" } as const;
    db.insert(systems).values([
      { ...base, name: "Loose", hostname: "a.local", sortOrder: 0, dashboardGroupId: null, dashboardOrder: 0 },
      { ...base, name: "Second B", hostname: "b.local", sortOrder: 1, dashboardGroupId: second.id, dashboardOrder: 1 },
      { ...base, name: "Second A", hostname: "c.local", sortOrder: 2, dashboardGroupId: second.id, dashboardOrder: 0, hidden: 1 },
      { ...base, name: "First", hostname: "d.local", sortOrder: 3, dashboardGroupId: first.id, dashboardOrder: 0 },
    ]).run();
    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const expected = ["First", "Second A", "Second B", "Loose"];
    expect(listSystems().map((system) => system.name)).toEqual(expected);
    expect(listVisibleSystems().map((system) => system.name)).toEqual(expected.filter((name) => name !== "Second A"));
    const body = await (await app.request("/api/dashboard/systems?scope=all")).json();
    expect(body.systems.map((system: { name: string }) => system.name)).toEqual(expected);
  });

  test("counts systems with services that need a restart", async () => {
    const db = getDb();
    const base = { port: 22, authType: "password", username: "root", isReachable: 1 } as const;
    db.insert(systems).values([
      { ...base, name: "Two services", hostname: "a.local", serviceRestartCount: 2 },
      { ...base, name: "One service", hostname: "b.local", serviceRestartCount: 1 },
      { ...base, name: "None", hostname: "c.local", serviceRestartCount: 0 },
      { ...base, name: "Hidden", hostname: "d.local", serviceRestartCount: 3, hidden: 1 },
    ]).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const statsRes = await app.request("/api/dashboard/stats");
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.json();
    expect(statsBody.stats.servicesNeedRestart).toBe(2);
  });

  test("includes securityCount and keptBackCount in dashboard systems list", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values({
      name: "Visible",
      hostname: "visible.local",
      port: 22,
      authType: "password",
      username: "root",
      isReachable: 1,
      hidden: 0,
    }).returning({ id: systems.id }).get();

    db.insert(updateCache).values([
      {
        systemId: inserted.id,
        pkgManager: "apt",
        packageName: "openssl",
        newVersion: "1.2.3",
        isSecurity: 1,
      },
      {
        systemId: inserted.id,
        pkgManager: "apt",
        packageName: "bash",
        newVersion: "5.2",
        isSecurity: 0,
        isKeptBack: 1,
      },
    ]).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const systemsRes = await app.request("/api/dashboard/systems");
    expect(systemsRes.status).toBe(200);
    const systemsBody = await systemsRes.json();

    expect(systemsBody.systems).toHaveLength(1);
    expect(systemsBody.systems[0].updateCount).toBe(2);
    expect(systemsBody.systems[0].securityCount).toBe(1);
    expect(systemsBody.systems[0].keptBackCount).toBe(1);
    expect(systemsBody.systems[0].updateCountsByManager).toEqual({ apt: 2 });
  });

  test("includes host key status, jump host chain and package issue count in dashboard systems", async () => {
    const db = getDb();
    const base = { port: 22, authType: "password", username: "root", isReachable: 1 } as const;
    const bastion = db.insert(systems).values({
      ...base,
      name: "Bastion",
      hostname: "bastion.local",
      trustedHostKey: "AAAAC3NzaC1lZDI1NTE5AAAAIbastion",
      trustedHostKeyAlgorithm: "ssh-ed25519",
    }).returning({ id: systems.id }).get();
    const behind = db.insert(systems).values({
      ...base,
      name: "Behind",
      hostname: "behind.local",
      proxyJumpSystemId: bastion.id,
    }).returning({ id: systems.id }).get();
    db.insert(systems).values({
      ...base,
      name: "Unverified",
      hostname: "unverified.local",
      hostKeyVerificationEnabled: 0,
    }).run();
    db.insert(packageManagerIssues).values({
      systemId: behind.id,
      pkgManager: "apt",
      issueKey: "dpkg-interrupted",
      title: "dpkg was interrupted",
      message: "Run dpkg --configure -a",
    }).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const body = await (await app.request("/api/dashboard/systems")).json();
    const byName = new Map(body.systems.map((system: { name: string }) => [system.name, system]));
    expect(byName.get("Bastion")).toMatchObject({ hostKeyStatus: "verified", proxyJumpChain: [], packageIssueCount: 0 });
    expect(byName.get("Behind")).toMatchObject({
      hostKeyStatus: "needs_approval",
      proxyJumpChain: [{ id: bastion.id, name: "Bastion" }],
      packageIssueCount: 1,
    });
    expect(byName.get("Unverified")).toMatchObject({ hostKeyStatus: "verification_disabled", packageIssueCount: 0 });
  });

  test("excludes active hidden updates from dashboard counts", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values({
      name: "Visible",
      hostname: "visible.local",
      port: 22,
      authType: "password",
      username: "root",
      isReachable: 1,
      hidden: 0,
    }).returning({ id: systems.id }).get();

    db.insert(updateCache).values([
      {
        systemId: inserted.id,
        pkgManager: "apt",
        packageName: "openssl",
        newVersion: "1.2.3",
        isSecurity: 1,
      },
      {
        systemId: inserted.id,
        pkgManager: "apt",
        packageName: "bash",
        newVersion: "5.2",
        isSecurity: 0,
      },
    ]).run();

    db.insert(hiddenUpdates).values({
      systemId: inserted.id,
      pkgManager: "apt",
      packageName: "openssl",
      newVersion: "1.2.3",
      isSecurity: 1,
      active: 1,
      lastMatchedAt: "2026-01-01 00:00:00",
    }).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const statsRes = await app.request("/api/dashboard/stats");
    const statsBody = await statsRes.json();
    expect(statsBody.stats.totalUpdates).toBe(1);
    expect(statsBody.stats.needsUpdates).toBe(1);

    const systemsRes = await app.request("/api/dashboard/systems");
    const systemsBody = await systemsRes.json();
    expect(systemsBody.systems[0].updateCount).toBe(1);
    expect(systemsBody.systems[0].securityCount).toBe(0);
    expect(systemsBody.systems[0].keptBackCount).toBe(0);
    expect(systemsBody.systems[0].updateCountsByManager).toEqual({ apt: 1 });
  });

  test("exposes lastCheck and counts failed checks separately from up to date", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values({
      name: "Failed Check",
      hostname: "failed-check.local",
      port: 22,
      authType: "password",
      username: "root",
      isReachable: 1,
      hidden: 0,
    }).returning({ id: systems.id }).get();

    db.insert(updateHistory).values({
      systemId: inserted.id,
      action: "check",
      pkgManager: "apt",
      status: "failed",
      error: "[apt] sudo: a password is required",
      startedAt: "2026-01-01 10:00:00",
      completedAt: "2026-01-01 10:01:00",
    }).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const statsRes = await app.request("/api/dashboard/stats");
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.json();
    expect(statsBody.stats.upToDate).toBe(0);
    expect(statsBody.stats.needsUpdates).toBe(0);
    expect(statsBody.stats.checkIssues).toBe(1);

    const systemsRes = await app.request("/api/dashboard/systems");
    expect(systemsRes.status).toBe(200);
    const systemsBody = await systemsRes.json();
    expect(systemsBody.systems[0].lastCheck).toMatchObject({
      status: "failed",
      error: "[apt] sudo: a password is required",
    });
  });

  test("excludes systems with a package manager that was never checked from up to date", async () => {
    const checkedAt = "2026-01-01 10:00:00";
    const values = { port: 22, authType: "password", username: "root", isReachable: 1, detectedPkgManagers: '["apt","snap"]' };
    getDb().insert(systems).values([
      { ...values, name: "Checked", hostname: "checked.local", pkgManagerChecks: JSON.stringify({ apt: { checkedAt }, snap: { checkedAt } }) },
      { ...values, name: "Partly", hostname: "partly.local", pkgManagerChecks: JSON.stringify({ apt: { checkedAt } }) },
      { ...values, name: "Off", hostname: "off.local", disabledPkgManagers: '["snap"]', pkgManagerChecks: JSON.stringify({ apt: { checkedAt } }) },
      { ...values, name: "New", hostname: "new.local" },
    ]).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);
    const { stats } = await (await app.request("/api/dashboard/stats")).json();
    expect(stats.upToDate).toBe(2);
    const { systems: listed } = await (await app.request("/api/dashboard/systems")).json();
    expect(Object.fromEntries(listed.map((s: { name: string; pkgManagerCheckedAt: unknown }) => [s.name, s.pkgManagerCheckedAt]))).toEqual({
      Checked: { apt: checkedAt, snap: checkedAt },
      Partly: { apt: checkedAt, snap: null },
      Off: { apt: checkedAt },
      New: { apt: null, snap: null },
    });
  });

  test("excludes EOL systems from up to date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2029-01-01T12:00:00Z"));

    getDb().insert(systems).values({
      name: "Debian EOL",
      hostname: "debian-eol.local",
      port: 22,
      authType: "password",
      username: "root",
      isReachable: 1,
      hidden: 0,
      osId: "debian",
      osName: "Debian GNU/Linux 12 (bookworm)",
      osVersion: "12",
    }).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const statsBody = await (await app.request("/api/dashboard/stats")).json();
    expect(statsBody.stats.upToDate).toBe(0);
    expect(statsBody.stats.lifecycleWarnings).toBe(1);
  });

  test("counts patched systems with a lifecycle warning as up to date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-16T12:00:00Z"));

    const db = getDb();
    db.insert(systems).values({
      name: "Debian support ending",
      hostname: "debian-support-ending.local",
      port: 22,
      authType: "password",
      username: "root",
      isReachable: 1,
      hidden: 0,
      osId: "debian",
      osName: "Debian GNU/Linux 12 (bookworm)",
      osVersion: "12",
    }).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const statsRes = await app.request("/api/dashboard/stats");
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.json();
    expect(statsBody.stats.upToDate).toBe(1);
    expect(statsBody.stats.lifecycleWarnings).toBe(1);

    const systemsRes = await app.request("/api/dashboard/systems");
    expect(systemsRes.status).toBe(200);
    const systemsBody = await systemsRes.json();
    expect(systemsBody.systems[0]).toMatchObject({
      osLifecycleStatus: "support_ending",
      osLifecycleSupportEndDate: "2026-07-11",
      osLifecycleEolDate: "2028-06-30",
    });
  });

  test("reports no lifecycle status or warnings while lifecycle detection is off", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-16T12:00:00Z"));

    const db = getDb();
    db.update(settings).set({ value: "false" }).where(eq(settings.key, "distro_eol_detection_enabled")).run();
    db.insert(systems).values({
      name: "Debian support ending",
      hostname: "debian-support-ending.local",
      port: 22,
      authType: "password",
      username: "root",
      isReachable: 1,
      hidden: 0,
      osId: "debian",
      osName: "Debian GNU/Linux 12 (bookworm)",
      osVersion: "12",
    }).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const statsBody = await (await app.request("/api/dashboard/stats")).json();
    expect(statsBody.stats.lifecycleWarnings).toBe(0);

    const systemsBody = await (await app.request("/api/dashboard/systems")).json();
    expect(systemsBody.systems[0]).toMatchObject({
      osLifecycleStatus: "disabled",
      osLifecycleEolDate: null,
      osLifecycleSupportEndDate: null,
      osLifecycleDismissedKey: null,
    });
  });

  test("keeps warning checks out of needs updates while preserving total update counts", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values({
      name: "Warning Check",
      hostname: "warning-check.local",
      port: 22,
      authType: "password",
      username: "root",
      isReachable: 1,
      hidden: 0,
    }).returning({ id: systems.id }).get();

    db.insert(updateCache).values({
      systemId: inserted.id,
      pkgManager: "apt",
      packageName: "bash",
      newVersion: "5.3",
    }).run();

    db.insert(updateHistory).values({
      systemId: inserted.id,
      action: "check",
      pkgManager: "apt,flatpak",
      status: "warning",
      error: "[flatpak] Command exited with code 1",
      startedAt: "2026-01-01 11:00:00",
      completedAt: "2026-01-01 11:01:00",
    }).run();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);

    const statsRes = await app.request("/api/dashboard/stats");
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.json();
    expect(statsBody.stats.needsUpdates).toBe(0);
    expect(statsBody.stats.checkIssues).toBe(1);
    expect(statsBody.stats.totalUpdates).toBe(1);

    const systemsRes = await app.request("/api/dashboard/systems");
    expect(systemsRes.status).toBe(200);
    const systemsBody = await systemsRes.json();
    expect(systemsBody.systems[0].lastCheck).toMatchObject({
      status: "warning",
      error: "[flatpak] Command exited with code 1",
    });
    expect(systemsBody.systems[0].updateCount).toBe(1);
  });
});
