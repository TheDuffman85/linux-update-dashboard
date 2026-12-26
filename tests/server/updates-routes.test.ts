import { describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { getEncryptor, initEncryptor } from "../../server/security";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import dashboardRoutes from "../../server/routes/dashboard";
import updatesRoutes from "../../server/routes/updates";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems, updateCache } from "../../server/db/schema";
import { clearActiveOperation, setActiveOperation } from "../../server/services/active-operation-store";
import * as updateService from "../../server/services/update-service";
import * as upgradeBatchService from "../../server/services/upgrade-batch-service";

function seedSystemWithVisibleUpdate(packageNames: string[] = ["bash"], hostname = "debian.local"): number {
  const systemId = getDb()
    .insert(systems)
    .values({
      name: "Debian",
      hostname,
      port: 22,
      authType: "password",
      username: "root",
      hostKeyVerificationEnabled: 0,
      pkgManager: "apt",
      detectedPkgManagers: JSON.stringify(["apt"]),
    })
    .returning({ id: systems.id })
    .get().id;

  for (const packageName of packageNames) {
    getDb().insert(updateCache).values({
      systemId,
      pkgManager: "apt",
      packageName,
      currentVersion: "1.0",
      newVersion: "1.1",
      architecture: "amd64",
      repository: "stable",
      isSecurity: 0,
      isKeptBack: 0,
    }).run();
  }

  return systemId;
}

describe("updates routes validation", () => {
  test.each([
    ["not a list", "curl"],
    ["names without a manager", ["curl"]],
    ["an entry without a package", [{ pkgManager: "apt" }]],
  ])("refuses malformed excluded packages: %s", async (_label, excludedPackages) => {
    const app = new Hono();
    app.route("/api", updatesRoutes);
    const res = await app.request("/api/systems/upgrade-all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ systemId: 1, excludedPackages }] }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("excludedPackages");
  });

  test.each([5, "", null])("refuses a malformed package manager: %j", async (pkgManager) => {
    const app = new Hono();
    app.route("/api", updatesRoutes);
    const res = await app.request("/api/systems/upgrade-all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ systemId: 1, pkgManager }] }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("pkgManager");
  });

  test("limits the upgrades of a system to one package manager", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    const systemId = seedSystemWithVisibleUpdate(["curl"]);
    const upgradeAll = vi.spyOn(updateService, "applyUpgradeAll").mockResolvedValue({ success: true, output: "" });
    const upgradePackages = vi.spyOn(updateService, "applyUpgradePackages").mockResolvedValue({ success: true, output: "" });
    const app = new Hono();
    app.route("/api", updatesRoutes);
    const post = (path: string, body: object) => app.request(`/api/systems/${systemId}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    try {
      expect((await post("upgrade", { pkgManager: "" })).status).toBe(400);
      expect((await post("upgrade-packages", { packageNames: ["curl"], pkgManager: 5 })).status).toBe(400);
      expect((await post("upgrade-packages", { packageNames: ["curl"], pkgManager: "snap" })).status).toBe(400);
      expect(upgradeAll).not.toHaveBeenCalled();
      expect(upgradePackages).not.toHaveBeenCalled();

      expect((await post("upgrade", { pkgManager: "apt" })).status).toBe(200);
      expect((await post("upgrade-packages", { packageNames: ["curl"], pkgManager: "apt" })).status).toBe(200);
      await vi.waitFor(() => {
        expect(upgradeAll).toHaveBeenCalledWith(systemId, expect.objectContaining({ onlyPkgManagers: ["apt"] }));
        expect(upgradePackages).toHaveBeenCalledWith(systemId, ["curl"], { onlyPkgManager: "apt" });
      });
    } finally {
      upgradeAll.mockRestore();
      upgradePackages.mockRestore();
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("queues a full upgrade only when asked with a boolean", async () => {
    const create = vi.spyOn(upgradeBatchService, "createUpgradeBatch").mockReturnValue({ batchId: 1 });
    const app = new Hono();
    app.route("/api", updatesRoutes);
    const post = (body: object) => app.request("/api/systems/upgrade-all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ systemId: 1 }], ...body }),
    });
    try {
      expect((await post({ fullUpgrade: "yes" })).status).toBe(400);
      expect(create).not.toHaveBeenCalled();
      await post({});
      expect(create).toHaveBeenLastCalledWith([expect.objectContaining({ systemId: 1 })], { operation: "upgrade_all" });
      await post({ fullUpgrade: true });
      expect(create).toHaveBeenLastCalledWith([expect.objectContaining({ systemId: 1 })], { operation: "full_upgrade_all" });
    } finally {
      create.mockRestore();
    }
  });

  test("rejects invalid system id on check endpoint", async () => {
    const app = new Hono();
    app.route("/api", updatesRoutes);

    const res = await app.request("/api/systems/not-a-number/check", {
      method: "POST",
    });
    expect(res.status).toBe(400);

    const body = await res.json();
    expect(body.error).toContain("Invalid system ID");
  });

  test("rejects full-upgrade for unsupported systems", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));

    const app = new Hono();
    app.route("/api", updatesRoutes);

    try {
      const res = await app.request("/api/systems/1/full-upgrade", {
        method: "POST",
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("not supported");
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("starts autoremove without requiring cached updates and rejects unsupported managers", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));

    const app = new Hono();
    app.route("/api", updatesRoutes);

    try {
      const aptId = seedSystemWithVisibleUpdate([]);
      const snapId = getDb().insert(systems).values({
        name: "Snap",
        hostname: "snap.local",
        port: 22,
        authType: "password",
        username: "root",
        pkgManager: "snap",
        detectedPkgManagers: JSON.stringify(["snap"]),
      }).returning({ id: systems.id }).get().id;

      const started = await app.request(`/api/systems/${aptId}/autoremove`, { method: "POST" });
      expect(started.status).toBe(200);
      expect(await started.json()).toMatchObject({ status: "started", jobId: expect.any(String) });

      const unsupported = await app.request(`/api/systems/${snapId}/autoremove`, { method: "POST" });
      expect(unsupported.status).toBe(400);
      expect((await unsupported.json()).error).toContain("not supported");
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("starts selected-package upgrade jobs for valid visible packages", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));

    const app = new Hono();
    app.route("/api", updatesRoutes);

    try {
      const systemId = seedSystemWithVisibleUpdate(["bash", "curl"]);

      const res = await app.request(`/api/systems/${systemId}/upgrade-packages`, {
        method: "POST",
        body: JSON.stringify({ packageNames: ["bash", "curl"] }),
        headers: { "Content-Type": "application/json" },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("started");
      expect(body.jobId).toEqual(expect.any(String));
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("refuses to run a pending post-upgrade script while an operation is active", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    try {
      const app = new Hono();
      app.route("/api", updatesRoutes);
      const systemId = seedSystemWithVisibleUpdate();
      setActiveOperation(systemId, { type: "upgrade_all", startedAt: "2026-01-01 00:00:00" });

      const res = await app.request(`/api/systems/${systemId}/post-upgrade-script/run`, { method: "POST" });

      expect(res.status).toBe(409);
      clearActiveOperation(systemId);
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test.each([
    ["repair", "/package-issues/1/solve", "solvePackageManagerIssue"],
    ["pending post-upgrade script", "/post-upgrade-script/run", "runPendingPostUpgradeScript"],
  ] as const)("reports a %s that finished with warnings as a warning", async (_name, path, method) => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    try {
      const app = new Hono();
      app.route("/api", updatesRoutes);
      const systemId = seedSystemWithVisibleUpdate();
      vi.spyOn(updateService, method).mockResolvedValue({ success: true, warning: true, output: "done with warnings" });

      const started = await app.request(`/api/systems/${systemId}${path}`, { method: "POST" });
      const { jobId } = await started.json();
      await vi.waitFor(async () => {
        const job = await (await app.request(`/api/jobs/${jobId}`)).json();
        expect(job).toEqual({ status: "done", result: { status: "warning", output: "done with warnings" } });
      });
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test.each([
    ["failed", () => vi.spyOn(updateService, "checkUpdates").mockRejectedValue(new Error("sudo: route-pass-7 rejected")), "/check"],
    ["finished", () => vi.spyOn(updateService, "solvePackageManagerIssue").mockResolvedValue({ success: false, output: "echo route-pass-7" }), "/package-issues/1/solve"],
  ] as const)("masks the sudo password in a %s job's result", async (_name, mock, path) => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    initEncryptor(randomBytes(32).toString("base64"));
    try {
      const app = new Hono();
      app.route("/api", updatesRoutes);
      const systemId = seedSystemWithVisibleUpdate();
      getDb().update(systems).set({ encryptedSudoPassword: getEncryptor().encrypt("route-pass-7") })
        .where(eq(systems.id, systemId)).run();
      mock();

      const { jobId } = await (await app.request(`/api/systems/${systemId}${path}`, { method: "POST" })).json();
      await vi.waitFor(async () => {
        const job = await (await app.request(`/api/jobs/${jobId}`)).json();
        expect(job.status).not.toBe("running");
        expect(JSON.stringify(job)).toContain("***");
        expect(JSON.stringify(job)).not.toContain("route-pass-7");
      });
    } finally {
      vi.restoreAllMocks();
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("sanitizes job output even without a sudo password", async () => {
    initDatabase(":memory:");
    try {
      const systemId = seedSystemWithVisibleUpdate();
      vi.spyOn(updateService, "applyUpgradeAll").mockResolvedValue({
        success: true, output: 'TOKEN=private-value\nPASSWORD="two words"',
      });
      const started = await updatesRoutes.request(`/systems/${systemId}/upgrade`, { method: "POST" });
      const { jobId } = await started.json();
      await vi.waitFor(async () => {
        const job = await (await updatesRoutes.request(`/jobs/${jobId}`)).json();
        expect(job.result).toEqual({ status: "success", output: "TOKEN=***\nPASSWORD=***" });
      });
    } finally {
      vi.restoreAllMocks();
      closeDatabase();
    }
  });

  test("rejects empty selected-package requests", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));

    const app = new Hono();
    app.route("/api", updatesRoutes);

    try {
      const systemId = seedSystemWithVisibleUpdate();

      const res = await app.request(`/api/systems/${systemId}/upgrade-packages`, {
        method: "POST",
        body: JSON.stringify({ packageNames: [] }),
        headers: { "Content-Type": "application/json" },
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("At least one package name is required");
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("rejects invalid selected-package names", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));

    const app = new Hono();
    app.route("/api", updatesRoutes);

    try {
      const systemId = seedSystemWithVisibleUpdate();

      const res = await app.request(`/api/systems/${systemId}/upgrade-packages`, {
        method: "POST",
        body: JSON.stringify({ packageNames: ["bash; rm -rf /"] }),
        headers: { "Content-Type": "application/json" },
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("Invalid package name");
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("rejects selected packages that are not visible anymore", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));

    const app = new Hono();
    app.route("/api", updatesRoutes);

    try {
      const systemId = seedSystemWithVisibleUpdate(["bash"]);

      const res = await app.request(`/api/systems/${systemId}/upgrade-packages`, {
        method: "POST",
        body: JSON.stringify({ packageNames: ["openssl"] }),
        headers: { "Content-Type": "application/json" },
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("no longer available");
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("keeps the single-package compatibility route working", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));

    const app = new Hono();
    app.route("/api", updatesRoutes);

    try {
      const systemId = seedSystemWithVisibleUpdate(["bash"]);

      const res = await app.request(`/api/systems/${systemId}/upgrade/bash`, {
        method: "POST",
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("started");
      expect(body.jobId).toEqual(expect.any(String));
    } finally {
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("refreshes only the requested systems and refuses a list it cannot use", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    const checkAll = vi.spyOn(updateService, "checkAllSystems").mockResolvedValue();
    const checkSome = vi.spyOn(updateService, "checkSystems").mockResolvedValue();
    const app = new Hono();
    app.route("/api", updatesRoutes);
    const refresh = (body: unknown) => app.request("/api/cache/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    try {
      const systemId = seedSystemWithVisibleUpdate();
      for (const systemIds of [[], "1", null, [0], ["1"], [systemId, 999]]) {
        expect((await refresh({ systemIds })).status).toBe(400);
      }
      for (const body of ['{"systemIds":[1', "nonsense", "null", "[]", "1", '{"systemIDs":[1]}']) {
        expect((await app.request("/api/cache/refresh", { method: "POST", body })).status, body).toBe(400);
      }
      expect(checkSome).not.toHaveBeenCalled();
      expect(checkAll).not.toHaveBeenCalled();

      expect((await refresh({ systemIds: [systemId, systemId] })).status).toBe(200);
      expect(checkSome).toHaveBeenCalledExactlyOnceWith([systemId]);
      expect(checkAll).not.toHaveBeenCalled();

      expect((await refresh({})).status).toBe(200);
      expect(checkAll).toHaveBeenCalledOnce();
    } finally {
      checkAll.mockRestore();
      checkSome.mockRestore();
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test.each([
    ["autoremove-all", "applyAutoremove", { success: true, output: "done" }],
    ["reboot-all", "rebootSystem", { success: true, message: "done" }],
  ] as const)("%s reports each system and leaves busy ones alone", async (path, method, outcome) => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    const app = new Hono();
    app.route("/api", updatesRoutes);
    app.route("/api/dashboard", dashboardRoutes);
    const post = (systemIds: unknown, connectionKeys?: unknown) => app.request(`/api/systems/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ systemIds, connectionKeys }),
    });
    let action: { mockRestore: () => void } | undefined;
    let waitForReboot: { mockRestore: () => void } | undefined;

    try {
      const [ok, busy, broken] = ["ok", "busy", "broken"].map((host) => seedSystemWithVisibleUpdate([], host));
      setActiveOperation(busy, { type: "check", startedAt: "2026-01-01 00:00:00" });
      const run = vi.fn(async (systemId: number) => {
        if (systemId === broken) throw new Error("no route to host");
        return outcome;
      });
      action = vi.spyOn(updateService, method).mockImplementation(run as never);
      waitForReboot = vi.spyOn(updateService, "waitForReboot").mockResolvedValue(true);

      expect((await post([])).status).toBe(400);
      expect((await post([999])).status).toBe(400);
      for (const keys of [null, [], {}, { [ok]: 1 }, { [busy]: "key" }]) expect((await post([ok], keys)).status).toBe(400);

      const { jobId } = await (await post([ok, busy, broken])).json();
      await vi.waitFor(async () => {
        const job = await (await app.request(`/api/jobs/${jobId}`)).json();
        expect(job).toEqual({
          status: "done",
          result: {
            results: [
              { systemId: ok, status: "success", output: "done" },
              { systemId: busy, status: "failed", output: "An operation is already queued or running on this system" },
              { systemId: broken, status: "failed", output: "no route to host" },
            ],
          },
        });
      });
      expect(run).not.toHaveBeenCalledWith(busy);
      clearActiveOperation(busy);

      // The dashboard sends back the keys it got with the systems.
      const { systems: listed } = await (await app.request("/api/dashboard/systems")).json();
      const keys = Object.fromEntries(
        listed.map((system: { id: number; connectionKey: string }) => [system.id, system.connectionKey]),
      );
      getDb().update(systems).set({ hostname: "replacement" }).where(eq(systems.id, busy)).run();
      run.mockClear();
      const selected = await (await post([ok, busy], keys)).json();
      await vi.waitFor(async () => {
        const job = await (await app.request(`/api/jobs/${selected.jobId}`)).json();
        expect(job.result?.results).toMatchObject([
          { systemId: ok, status: "success" },
          { systemId: busy, status: "failed", output: expect.stringContaining("after it was selected") },
        ]);
      });
      expect(run).toHaveBeenCalledOnce();
    } finally {
      action?.mockRestore();
      waitForReboot?.mockRestore();
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("keeps known updates while a refresh of all systems is running", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ludash-updates-routes-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    // The checks never finish, so this is the state the dashboard shows meanwhile.
    const checkAll = vi.spyOn(updateService, "checkAllSystems").mockReturnValue(new Promise(() => {}));

    const app = new Hono();
    app.route("/api", updatesRoutes);
    app.route("/api/dashboard", dashboardRoutes);

    try {
      const systemId = seedSystemWithVisibleUpdate(["bash", "curl"]);
      getDb().update(systems).set({ isReachable: 1 }).where(eq(systems.id, systemId)).run();

      const res = await app.request("/api/cache/refresh", { method: "POST" });
      expect(res.status).toBe(200);
      expect(checkAll).toHaveBeenCalledOnce();

      const { stats } = await (await app.request("/api/dashboard/stats")).json();
      expect(stats).toMatchObject({ upToDate: 0, needsUpdates: 1, totalUpdates: 2 });
      const { systems: listed } = await (await app.request("/api/dashboard/systems")).json();
      expect(listed).toMatchObject([{ id: systemId, updateCount: 2 }]);
    } finally {
      checkAll.mockRestore();
      closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
