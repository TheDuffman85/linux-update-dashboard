import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { schedules, systems, updateCache, updateHistory } from "../../server/db/schema";
import updatesRoutes from "../../server/routes/updates";
import systemsRoutes from "../../server/routes/systems";
import { getEncryptor, initEncryptor } from "../../server/security";
import { initSSHManager } from "../../server/ssh/connection";
import * as scheduleService from "../../server/services/schedule-service";
import { schedulerTesting } from "../../server/services/scheduler";
import * as notificationService from "../../server/services/notification-service";
import { READ_ONLY_SYSTEM_MESSAGE } from "../../server/services/system-service";
import * as updateService from "../../server/services/update-service";
import { createUpgradeBatch } from "../../server/services/upgrade-batch-service";
import { saveRepositorySource } from "../../server/services/repository-source-service";
import { createScript } from "../../server/services/script-service";

function insertSystem(values: { name: string; readOnly?: number }): number {
  return getDb()
    .insert(systems)
    .values({
      name: values.name,
      hostname: `${values.name.toLowerCase()}.local`,
      port: 22,
      authType: "password",
      username: "root",
      encryptedPassword: getEncryptor().encrypt("secret"),
      hostKeyVerificationEnabled: 0,
      pkgManager: "apt",
      detectedPkgManagers: JSON.stringify(["apt"]),
      repositorySourceEditingEnabled: 1,
      serviceRestartEnabled: 1,
      serviceRestartInfo: JSON.stringify({
        init: "systemd",
        services: [{ unit: "nginx.service", processes: [] }],
        otherProcesses: [],
        managerNeedsReexec: false,
      }),
      readOnly: values.readOnly ?? 0,
    })
    .returning({ id: systems.id })
    .get().id;
}

function addUpdate(systemId: number, packageName = "bash"): void {
  getDb().insert(updateCache).values({
    systemId,
    pkgManager: "apt",
    packageName,
    currentVersion: "1.0",
    newVersion: "1.1",
    isSecurity: 0,
    isKeptBack: 0,
  }).run();
}

describe("read-only systems", () => {
  let tempDir: string;
  let connectCalls: number;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-read-only-test-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    connectCalls = 0;
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    // Any SSH connection means something ran on the host.
    (sshManager as any).connect = async () => {
      connectCalls += 1;
      throw new Error("SSH must not be used for a read-only system");
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("every operation that changes the system is refused without connecting", async () => {
    const systemId = insertSystem({ name: "Locked", readOnly: 1 });
    addUpdate(systemId);

    const results = [
      await updateService.applyUpgradeAll(systemId),
      await updateService.applyFullUpgradeAll(systemId),
      await updateService.applyUpgradePackages(systemId, ["bash"]),
      await updateService.applyAutoremove(systemId),
      await updateService.runPendingPostUpgradeScript(systemId),
      await updateService.runCustomAction(systemId, "custom:1"),
      await updateService.solvePackageManagerIssue(systemId, 1),
    ];
    for (const result of results) {
      expect(result).toEqual({ success: false, output: READ_ONLY_SYSTEM_MESSAGE });
    }

    expect(await updateService.rebootSystem(systemId)).toEqual({
      success: false,
      message: READ_ONLY_SYSTEM_MESSAGE,
    });
    await expect(updateService.restartServices(systemId, ["nginx.service"])).rejects.toThrow(
      READ_ONLY_SYSTEM_MESSAGE,
    );
    await expect(
      saveRepositorySource(
        getDb().select().from(systems).where(eq(systems.id, systemId)).get() as never,
        { path: "/etc/apt/sources.list", content: "", baseSha256: "", dryRun: true },
        {} as never,
        { systemId },
      ),
    ).rejects.toMatchObject({ message: READ_ONLY_SYSTEM_MESSAGE, status: 403 });

    expect(connectCalls).toBe(0);
    expect(updateService.getActiveOperation(systemId)).toBeNull();
    expect(getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all()).toEqual([]);
  });

  test("a queued Upgrade All entry is closed when its system became read-only", async () => {
    const systemId = insertSystem({ name: "Queued" });
    const historyId = getDb().insert(updateHistory).values({
      systemId,
      action: "upgrade_all",
      pkgManager: "apt",
      status: "queued",
      startedAt: "2026-12-03 10:00:00",
    }).returning({ id: updateHistory.id }).get().id;
    getDb().update(systems).set({ readOnly: 1 }).where(eq(systems.id, systemId)).run();

    const result = await updateService.applyUpgradeAll(systemId, { queuedHistoryId: historyId });

    expect(result.success).toBe(false);
    const entry = getDb().select().from(updateHistory).where(eq(updateHistory.id, historyId)).get();
    expect(entry?.status).toBe("failed");
    expect(entry?.error).toBe(READ_ONLY_SYSTEM_MESSAGE);
    expect(connectCalls).toBe(0);
  });

  test("Upgrade All batches refuse read-only systems", () => {
    const systemId = insertSystem({ name: "Batch", readOnly: 1 });
    addUpdate(systemId);

    expect(() => createUpgradeBatch([{ systemId }], { autoRun: false })).toThrow(/read-only/);
  });

  test("update routes answer 409 before starting a job", async () => {
    const systemId = insertSystem({ name: "Routes", readOnly: 1 });
    addUpdate(systemId);
    const app = new Hono();
    app.route("/api", updatesRoutes);
    app.route("/api/systems", systemsRoutes);

    const requests: Array<[string, unknown?]> = [
      [`/api/systems/${systemId}/upgrade`],
      [`/api/systems/${systemId}/full-upgrade`],
      [`/api/systems/${systemId}/upgrade/bash`],
      [`/api/systems/${systemId}/upgrade-packages`, { packageNames: ["bash"] }],
      [`/api/systems/${systemId}/autoremove`],
      [`/api/systems/${systemId}/post-upgrade-script/run`],
      [`/api/systems/${systemId}/custom-actions/1/run`],
      [`/api/systems/${systemId}/package-issues/1/solve`],
      [`/api/systems/${systemId}/reboot`],
      [`/api/systems/${systemId}/restart-services`, { services: ["nginx.service"] }],
    ];
    for (const [path, body] of requests) {
      const res = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      expect(res.status, path).toBe(409);
      expect(await res.json(), path).toEqual({ error: READ_ONLY_SYSTEM_MESSAGE, readOnly: true });
    }

    const repoRes = await app.request(`/api/systems/${systemId}/repository-sources`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "/etc/apt/sources.list", content: "", baseSha256: "" }),
    });
    expect(repoRes.status).toBe(409);

    // Checking stays allowed.
    vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
    const check = await app.request(`/api/systems/${systemId}/check`, { method: "POST" });
    expect(check.status).toBe(200);
    expect(connectCalls).toBe(0);
  });

  test("API tokens can make a system read-only but cannot lift it", async () => {
    const lockedId = insertSystem({ name: "Token", readOnly: 1 });
    const app = new Hono<{ Variables: { apiToken: boolean } }>();
    app.use("*", async (c, next) => {
      c.set("apiToken", true);
      await next();
    });
    app.route("/api/systems", systemsRoutes as never);

    const res = await app.request(`/api/systems/${lockedId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Token", hostname: "token.local", credentialId: 1, readOnly: false }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "API tokens cannot turn off read-only mode" });
    expect(getDb().select().from(systems).where(eq(systems.id, lockedId)).get()?.readOnly).toBe(1);
  });

  test("system routes reject a readOnly value that is not a boolean", async () => {
    const systemId = insertSystem({ name: "Validate" });
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Validate", hostname: "validate.local", credentialId: 1, readOnly: "yes" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("readOnly must be a boolean");
  });

  describe("schedules", () => {
    test("update schedules check read-only systems but do not upgrade them", async () => {
      const writableId = insertSystem({ name: "Writable" });
      const lockedId = insertSystem({ name: "Locked", readOnly: 1 });
      addUpdate(writableId);
      addUpdate(lockedId);
      const checkUpdates = vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
      vi.spyOn(notificationService, "processScheduledResults").mockResolvedValue(undefined as never);
      vi.spyOn(notificationService, "processAppUpdateNotifications").mockResolvedValue(undefined as never);
      const applyUpgradeAll = vi
        .spyOn(updateService, "applyUpgradeAll")
        .mockResolvedValue({ success: true, output: "ok" });
      const id = scheduleService.createSchedule({
        name: "Nightly upgrade",
        type: "update",
        systemIds: [writableId, lockedId],
        config: { cron: "0 3 * * *" },
      });

      await schedulerTesting.runUpdateSchedule(scheduleService.getSchedule(id)!);

      expect(checkUpdates.mock.calls.map(([systemId]) => systemId).sort()).toEqual([writableId, lockedId].sort());
      expect(applyUpgradeAll.mock.calls.map(([systemId]) => systemId)).toEqual([writableId]);
      const row = getDb().select().from(schedules).where(eq(schedules.id, id)).get();
      expect(row?.lastRunMessage).toBe("Checked 2 systems, upgraded 1, skipped 1");
    });

    test("autoremove, reboot, and custom action schedules skip read-only systems", async () => {
      const writableId = insertSystem({ name: "Writable" });
      const lockedId = insertSystem({ name: "Locked", readOnly: 1 });
      const applyAutoremove = vi
        .spyOn(updateService, "applyAutoremove")
        .mockResolvedValue({ success: true, output: "ok" });
      const rebootSystem = vi
        .spyOn(updateService, "rebootSystem")
        .mockResolvedValue({ success: true, message: "sent" });
      vi.spyOn(updateService, "waitForReboot").mockResolvedValue(true);

      const autoremoveId = scheduleService.createSchedule({
        name: "Cleanup",
        type: "autoremove",
        systemIds: [writableId, lockedId],
        config: { cron: "0 3 * * 0" },
      });
      await schedulerTesting.runAutoremoveSchedule(scheduleService.getSchedule(autoremoveId)!);
      expect(applyAutoremove.mock.calls.map(([systemId]) => systemId)).toEqual([writableId]);
      expect(
        getDb().select().from(schedules).where(eq(schedules.id, autoremoveId)).get()?.lastRunMessage,
      ).toBe("Ran autoremove on 1 system, skipped 1 read-only");

      const rebootId = scheduleService.createSchedule({
        name: "Reboot",
        type: "reboot",
        systemIds: [writableId, lockedId],
        config: { cron: "0 4 * * 0" },
      });
      await schedulerTesting.runRebootSchedule(scheduleService.getSchedule(rebootId)!);
      expect(rebootSystem.mock.calls.map(([systemId]) => systemId)).toEqual([writableId]);
      expect(
        getDb().select().from(schedules).where(eq(schedules.id, rebootId)).get()?.lastRunMessage,
      ).toBe("Sent reboot to 1 system, skipped 1 read-only");

      const actionId = createScript({
        name: "Recreate",
        description: "",
        type: "system",
        operation: "custom_action",
        pkgManager: null,
        isDefault: true,
        steps: [{ label: "Recreate", command: "docker compose up -d --force-recreate" }],
      }).id;
      const runCustomAction = vi
        .spyOn(updateService, "runCustomAction")
        .mockResolvedValue({ success: true, output: "ok" });
      const customId = scheduleService.createSchedule({
        name: "Recreate",
        type: "custom_action",
        systemIds: [writableId, lockedId],
        config: { cron: "0 5 * * 0", scriptId: actionId },
      });
      await schedulerTesting.runCustomActionSchedule(scheduleService.getSchedule(customId)!);
      expect(runCustomAction.mock.calls.map(([systemId]) => systemId)).toEqual([writableId]);
      expect(
        getDb().select().from(schedules).where(eq(schedules.id, customId)).get()?.lastRunMessage,
      ).toBe("Ran Recreate on 1 system, skipped 1 read-only");
    });
  });
});
