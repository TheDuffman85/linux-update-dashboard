import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { dashboardGroups, schedules, systems, updateCache } from "../../server/db/schema";
import * as notificationService from "../../server/services/notification-service";
import * as scheduleService from "../../server/services/schedule-service";
import { reserveSystem } from "../../server/services/active-operation-store";
import { schedulerTesting } from "../../server/services/scheduler";
import * as updateService from "../../server/services/update-service";
import * as upgradeBatchService from "../../server/services/upgrade-batch-service";

describe("maintenance schedules", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-maintenance-schedule-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
    vi.spyOn(updateService, "waitForReboot").mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function insertSystems(): number[] {
    return getDb()
      .insert(systems)
      .values([
        { name: "Alpha", hostname: "alpha.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt","docker"]' },
        { name: "Bravo", hostname: "bravo.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt","flatpak"]' },
      ])
      .returning({ id: systems.id })
      .all()
      .map((row) => row.id);
  }

  test("runs autoremove for every system in the selected scope", async () => {
    const systemIds = insertSystems();
    const applyAutoremove = vi
      .spyOn(updateService, "applyAutoremove")
      .mockResolvedValueOnce({ success: true, output: "clean" })
      .mockResolvedValueOnce({ success: false, output: "failed" });
    const id = scheduleService.createSchedule({
      name: "Weekly cleanup",
      type: "autoremove",
      systemIds,
      config: { cron: "0 3 * * 0" },
    });

    await schedulerTesting.runAutoremoveSchedule(scheduleService.getSchedule(id)!);

    expect(applyAutoremove.mock.calls.map(([systemId]) => systemId)).toEqual(systemIds);
    const row = getDb().select().from(schedules).where(eq(schedules.id, id)).get();
    expect(row?.lastRunStatus).toBe("warning");
    expect(row?.lastRunMessage).toBe("Ran autoremove on 1 system, 1 failed");
  });

  test("an autoremove schedule skips systems without a package manager to run it with", async () => {
    const systemIds = insertSystems();
    const [alpha, bravo] = systemIds;
    const [apk] = getDb().insert(systems)
      .values({ name: "Alpine", hostname: "alpine.local", username: "root", pkgManager: "apk", detectedPkgManagers: '["apk"]' })
      .returning({ id: systems.id }).all().map((row) => row.id);
    const applyAutoremove = vi.spyOn(updateService, "applyAutoremove").mockResolvedValue({ success: true, output: "clean" });
    const run = async (pkgManagers?: string[]) => {
      applyAutoremove.mockClear();
      const id = scheduleService.createSchedule({
        name: "Cleanup", type: "autoremove", systemIds: [...systemIds, apk], config: { cron: "0 3 * * 0", pkgManagers },
      });
      await schedulerTesting.runAutoremoveSchedule(scheduleService.getSchedule(id)!);
      return scheduleService.getSchedule(id);
    };

    expect(await run()).toMatchObject({
      lastRunStatus: "success", lastRunMessage: "Ran autoremove on 2 systems, skipped 1 without autoremove",
    });
    expect(applyAutoremove.mock.calls).toEqual([[alpha, {}], [bravo, {}]]);

    expect(await run(["flatpak", "docker"])).toMatchObject({
      lastRunStatus: "success",
      lastRunMessage: "Ran autoremove on 1 system, skipped 2 without autoremove for the selected package managers",
    });
    expect(applyAutoremove.mock.calls).toEqual([[bravo, { onlyPkgManagers: ["flatpak", "docker"] }]]);
  });

  test("an autoremove schedule reports a system whose scripts cannot be resolved as failed", async () => {
    const [alpha] = insertSystems();
    vi.spyOn(updateService, "getAutoremoveManagers").mockImplementation(() => { throw new Error("broken script"); });
    const id = scheduleService.createSchedule({
      name: "Cleanup", type: "autoremove", systemIds: [alpha], config: { cron: "0 3 * * 0" },
    });
    await schedulerTesting.runAutoremoveSchedule(scheduleService.getSchedule(id)!);
    expect(scheduleService.getSchedule(id)).toMatchObject({
      lastRunStatus: "failed", lastRunMessage: "Ran autoremove on 0 systems, 1 failed",
    });
  });

  describe("a refresh schedule limited to some package managers", () => {
    const HOUR = 60 * 60 * 1000;
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString().replace("T", " ").replace("Z", "");

    async function run(systemIds: number[], pkgManagers?: string[], forceAll = false) {
      const checkUpdates = vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
      checkUpdates.mockClear();
      const id = scheduleService.createSchedule({
        name: "Refresh", type: "refresh", systemIds, config: { cron: "0 * * * *", cacheDurationHours: 6, pkgManagers },
      });
      await schedulerTesting.runRefreshSchedule(scheduleService.getSchedule(id)!, forceAll);
      return { calls: checkUpdates.mock.calls, message: scheduleService.getSchedule(id)?.lastRunMessage };
    }

    test("checks only the systems that have them, also at startup", async () => {
      const systemIds = insertSystems();
      for (const forceAll of [false, true]) {
        const { calls, message } = await run(systemIds, ["docker"], forceAll);
        expect(calls).toEqual([[systemIds[0], { onlyPkgManagers: ["docker"] }]]);
        expect(message).toBe("Refreshed 1 system");
      }
      expect(await run(systemIds, ["pacman"])).toEqual({
        calls: [], message: "No system has the selected package managers",
      });
    });

    test("goes by the age of their own results", async () => {
      const [alpha] = insertSystems();
      getDb().update(systems).set({
        lastSeenAt: ago(0),
        pkgManagerChecks: JSON.stringify({ apt: { checkedAt: ago(HOUR) }, docker: { checkedAt: ago(7 * HOUR) } }),
      }).where(eq(systems.id, alpha)).run();

      expect((await run([alpha], ["apt"])).message).toBe("No stale systems to refresh");
      expect((await run([alpha], ["docker"])).calls).toHaveLength(1);
      // One that covers all package managers is due as well, as not all results are recent.
      expect((await run([alpha])).calls).toEqual([[alpha, {}]]);
    });

    test("still checks a system whose package managers are not known yet", async () => {
      const [alpha] = insertSystems();
      getDb().update(systems).set({ pkgManager: null, detectedPkgManagers: null }).where(eq(systems.id, alpha)).run();
      expect((await run([alpha], ["docker"])).calls).toHaveLength(1);
      // But not again right away when it turns out to have none of them.
      getDb().update(systems).set({ lastSeenAt: ago(HOUR) }).where(eq(systems.id, alpha)).run();
      expect((await run([alpha], ["docker"])).calls).toHaveLength(0);
    });
  });

  test("an autoremove schedule fails without removing packages when its configuration cannot be read", async () => {
    const applyAutoremove = vi.spyOn(updateService, "applyAutoremove").mockResolvedValue({ success: true, output: "clean" });
    // Without systems in its scope it must not report success either.
    for (const systemIds of [insertSystems(), []]) {
      const id = scheduleService.createSchedule({
        name: "Nightly cleanup", type: "autoremove", systemIds, config: { cron: "30 4 * * *" },
      });
      getDb().update(schedules).set({ config: '{"cron":"30 4 *' }).where(eq(schedules.id, id)).run();

      await schedulerTesting.runAutoremoveSchedule(scheduleService.getSchedule(id)!);
      expect(scheduleService.getSchedule(id)).toMatchObject({
        lastRunStatus: "failed",
        lastRunMessage: "No packages removed: the stored configuration cannot be read. Edit the schedule to correct it",
      });
      expect(applyAutoremove).not.toHaveBeenCalled();
    }
  });

  test("a notification schedule fails instead of reporting success when its configuration cannot be read", async () => {
    const deliver = vi.spyOn(notificationService, "processScheduledNotificationDeliveries")
      .mockResolvedValue({ sent: 0, skipped: 0, failed: 0 });
    const id = scheduleService.createSchedule({
      name: "Digest", type: "notification_digest", config: { cron: "30 4 * * *", notificationIds: [] },
    });
    getDb().update(schedules).set({ config: '{"cron":"30 4 *' }).where(eq(schedules.id, id)).run();

    await schedulerTesting.runNotificationSchedule(scheduleService.getSchedule(id)!);
    expect(deliver).not.toHaveBeenCalled();
    expect(scheduleService.getSchedule(id)).toMatchObject({
      lastRunStatus: "failed",
      lastRunMessage: "No notifications sent: the stored configuration cannot be read. Edit the schedule to correct it",
    });
  });

  test("keeps recurring reboot schedules enabled across runs", async () => {
    const [systemId] = insertSystems();
    const rebootSystem = vi
      .spyOn(updateService, "rebootSystem")
      .mockResolvedValue({ success: true, message: "Reboot command sent" });
    const id = scheduleService.createSchedule({
      name: "Maintenance reboot",
      type: "reboot",
      systemIds: [systemId],
      config: { cron: "0 3 * * 0" },
    });
    const schedule = scheduleService.getSchedule(id)!;

    await schedulerTesting.runRebootSchedule(schedule);
    await schedulerTesting.runRebootSchedule(schedule);

    expect(rebootSystem).toHaveBeenCalledTimes(2);
    expect(rebootSystem).toHaveBeenNthCalledWith(1, systemId, expect.anything());
    expect(rebootSystem).toHaveBeenNthCalledWith(2, systemId, expect.anything());
    const row = getDb().select().from(schedules).where(eq(schedules.id, id)).get();
    expect(row?.enabled).toBe(1);
    expect(row?.lastRunStatus).toBe("success");
    expect(row?.lastRunMessage).toBe("Sent reboot to 1 system");
  });

  test("a reboot schedule fails without reboots when its configuration cannot be read", async () => {
    const systemIds = insertSystems();
    const reboot = vi.spyOn(updateService, "rebootSystem").mockResolvedValue({ success: true, message: "sent" });
    const check = vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
    const id = scheduleService.createSchedule({
      name: "Nightly reboot", type: "reboot", systemIds, config: { cron: "30 4 * * *", onlyIfRequired: true },
    });
    const store = (config: string) =>
      getDb().update(schedules).set({ config, lastRunStatus: null }).where(eq(schedules.id, id)).run();

    for (const broken of ['{"cron":"30 4 * * *","onlyIfReq', "null", "[]"]) {
      store(broken);
      const schedule = scheduleService.getSchedule(id)!;
      // The form opens with the restriction on, so saving it does not drop it unnoticed.
      expect(schedule).toMatchObject({ configUnreadable: true, config: { onlyIfRequired: true } });
      await schedulerTesting.runRebootSchedule(schedule);
      expect(getDb().select().from(schedules).where(eq(schedules.id, id)).get()).toMatchObject({
        config: broken,
        lastRunStatus: "failed",
        lastRunMessage: "No system rebooted: the stored configuration cannot be read. Edit the schedule to correct it",
      });
    }
    expect(check).not.toHaveBeenCalled();
    expect(reboot).not.toHaveBeenCalled();

    // A value that is not a boolean keeps the restriction, too. Without one, there never was any.
    for (const [stored, onlyIfRequired] of [
      ['"yes"', true], ["null", true], ["0", true], ["true", true], ["false", false], [undefined, false],
    ] as const) {
      store(`{"cron":"30 4 * * *"${stored === undefined ? "" : `,"onlyIfRequired":${stored}`}}`);
      expect(scheduleService.getSchedule(id)).toMatchObject({ configUnreadable: false, config: { onlyIfRequired } });
    }

    // Once corrected, it runs again.
    scheduleService.updateSchedule(id, { config: { cron: "30 4 * * *", onlyIfRequired: false } });
    await schedulerTesting.runRebootSchedule(scheduleService.getSchedule(id)!);
    expect(reboot.mock.calls.map(([systemId]) => systemId)).toEqual(systemIds);
  });

  test("does not start a reboot schedule again before its last run has finished", async () => {
    const [alphaId, bravoId] = insertSystems();
    getDb().update(systems).set({ updatePriority: 2 }).where(eq(systems.id, bravoId)).run();
    const reboots: number[] = [];
    let bravoIsBack!: () => void;
    vi.spyOn(updateService, "rebootSystem").mockImplementation(async (systemId) => {
      reboots.push(systemId);
      return { success: true, message: "Reboot command sent" };
    });
    vi.spyOn(updateService, "waitForReboot").mockImplementation((systemId) =>
      systemId === bravoId ? new Promise((resolve) => { bravoIsBack = () => resolve(true); }) : Promise.resolve(true));
    const schedule = scheduleService.getSchedule(scheduleService.createSchedule({
      name: "Frequent reboot", type: "reboot", systemIds: [alphaId, bravoId], config: { cron: "*/5 * * * *" },
    }))!;

    const firstRun = schedulerTesting.runRebootSchedule(schedule);
    await vi.waitFor(() => expect(reboots).toEqual([alphaId, bravoId]));
    await schedulerTesting.runRebootSchedule(schedule);
    expect(reboots).toEqual([alphaId, bravoId]);
    const getStatus = () => getDb().select().from(schedules).where(eq(schedules.id, schedule.id)).get()?.lastRunStatus;
    // Only the run in progress reports a result.
    expect(getStatus()).toBeNull();

    bravoIsBack();
    await firstRun;
    expect(getStatus()).toBe("success");
    const nextRun = schedulerTesting.runRebootSchedule(schedule);
    await vi.waitFor(() => expect(reboots).toEqual([alphaId, bravoId, alphaId, bravoId]));
    bravoIsBack();
    await nextRun;
  });

  test("reboots by priority and waits for the systems before", async () => {
    const [alphaId, bravoId] = insertSystems();
    getDb().update(systems).set({ updatePriority: 2 }).where(eq(systems.id, alphaId)).run();
    const events: string[] = [];
    vi.spyOn(updateService, "rebootSystem").mockImplementation(async (systemId) => {
      events.push(`reboot ${systemId}`);
      return { success: true, message: "Reboot command sent" };
    });
    const waitForReboot = vi.spyOn(updateService, "waitForReboot").mockImplementation(async (systemId) => {
      events.push(`back ${systemId}`);
      return true;
    });
    const id = scheduleService.createSchedule({
      name: "Ordered reboot",
      type: "reboot",
      systemIds: [alphaId, bravoId],
      config: { cron: "0 3 * * 0" },
    });
    const run = async () => {
      await schedulerTesting.runRebootSchedule(scheduleService.getSchedule(id)!);
      const row = getDb().select().from(schedules).where(eq(schedules.id, id)).get();
      return [row?.lastRunStatus, row?.lastRunMessage];
    };

    expect(await run()).toEqual(["success", "Sent reboot to 2 systems"]);
    expect(events).toEqual([`reboot ${bravoId}`, `back ${bravoId}`, `reboot ${alphaId}`, `back ${alphaId}`]);

    waitForReboot.mockResolvedValue(false);
    expect(await run()).toEqual(["warning", "Sent reboot to 1 system, 1 not back online, 1 cancelled"]);
  });

  describe("while an upgrade batch is running", () => {
    let alphaId: number;
    let bravoId: number;
    let events: string[];
    let finishUpgrade: () => void;

    beforeEach(() => {
      [alphaId, bravoId] = insertSystems();
      events = [];
      const upgraded = new Promise<void>((resolve) => { finishUpgrade = resolve; });
      vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
        await upgraded;
        events.push(`upgraded ${systemId}`);
        return { success: true, output: "" };
      });
      vi.spyOn(updateService, "rebootSystem").mockImplementation(async (systemId) => {
        events.push(`reboot ${systemId}`);
        return { success: true, message: "Reboot command sent" };
      });
    });

    const addGroup = (name: string) =>
      getDb().insert(dashboardGroups).values({ name }).returning({ id: dashboardGroups.id }).get().id;
    const setSystem = (id: number, values: Partial<typeof systems.$inferInsert>) =>
      getDb().update(systems).set(values).where(eq(systems.id, id)).run();
    const startUpgrade = (systemId: number, scheduled = false) => {
      getDb().insert(updateCache).values({ systemId, pkgManager: "apt", packageName: "curl", newVersion: "2" }).run();
      upgradeBatchService.createUpgradeBatch([{ systemId }], { scheduled });
    };
    const createRebootSchedule = (systemId: number, onlyIfRequired = false) => scheduleService.createSchedule({
      name: "Reboot", type: "reboot", systemIds: [systemId], config: { cron: "0 3 * * 0", onlyIfRequired },
    });
    const run = (id: number) => schedulerTesting.runRebootSchedule(scheduleService.getSchedule(id)!);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

    test.each([
      ["in the same group", () => { const dashboardGroupId = addGroup("web"); setSystem(alphaId, { dashboardGroupId }); setSystem(bravoId, { dashboardGroupId }); }],
      ["in Ungrouped", () => {}],
      ["that is reached through the system", () => setSystem(alphaId, { dashboardGroupId: addGroup("web"), proxyJumpSystemId: bravoId })],
    ])("waits for an upgrade %s", async (_label, arrange) => {
      arrange();
      startUpgrade(alphaId);
      const done = run(createRebootSchedule(bravoId));
      await settle();
      expect(events).toEqual([]);
      finishUpgrade();
      await done;
      expect(events).toEqual([`upgraded ${alphaId}`, `reboot ${bravoId}`]);
    });

    test("does not wait for an upgrade of another group", async () => {
      setSystem(alphaId, { dashboardGroupId: addGroup("web") });
      startUpgrade(alphaId);
      await run(createRebootSchedule(bravoId));
      expect(events).toEqual([`reboot ${bravoId}`]);
      finishUpgrade();
      await vi.waitFor(() => expect(events).toHaveLength(2));
    });

    test("checks whether a reboot is required only after the upgrade", async () => {
      vi.spyOn(notificationService, "processScheduledResults").mockResolvedValue(undefined);
      vi.spyOn(notificationService, "processAppUpdateNotifications").mockResolvedValue(undefined);
      vi.spyOn(updateService, "checkUpdates").mockImplementation(async (systemId) => {
        setSystem(systemId, { needsReboot: events.includes(`upgraded ${systemId}`) ? 1 : 0 });
        return [];
      });
      startUpgrade(alphaId);
      const done = run(createRebootSchedule(alphaId, true));
      await settle();
      finishUpgrade();
      await done;
      expect(events).toEqual([`upgraded ${alphaId}`, `reboot ${alphaId}`]);
    });

    test("waits for one that starts between two priorities", async () => {
      setSystem(bravoId, { updatePriority: 2 });
      vi.spyOn(updateService, "waitForReboot").mockImplementation(async (systemId) => {
        if (systemId === alphaId) startUpgrade(bravoId, true);
        return true;
      });
      const id = scheduleService.createSchedule({
        name: "Reboot", type: "reboot", systemIds: [alphaId, bravoId], config: { cron: "0 3 * * 0" },
      });
      const done = run(id);
      await settle();
      expect(events).toEqual([`reboot ${alphaId}`]);
      finishUpgrade();
      await done;
      expect(events).toEqual([`reboot ${alphaId}`, `upgraded ${bravoId}`, `reboot ${bravoId}`]);
    });

    test("does not reboot when the schedule is turned off meanwhile", async () => {
      startUpgrade(alphaId);
      const id = createRebootSchedule(bravoId);
      const done = run(id);
      await settle();
      getDb().update(schedules).set({ enabled: 0 }).where(eq(schedules.id, id)).run();
      finishUpgrade();
      await done;
      expect(events).toEqual([`upgraded ${alphaId}`]);
      expect(getDb().select().from(schedules).where(eq(schedules.id, id)).get()?.lastRunStatus).toBe("warning");
    });
  });

  describe("update schedules while systems reboot", () => {
    const reserve = (systemId: number) =>
      reserveSystem(systemId, { type: "reboot", startedAt: "2026-01-01 00:00:00", phase: "reconnecting" });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
    let alphaId: number;
    let bravoId: number;
    let events: string[];

    beforeEach(() => {
      [alphaId, bravoId] = insertSystems();
      events = [];
      getDb().insert(updateCache).values({ systemId: alphaId, pkgManager: "apt", packageName: "curl", newVersion: "2" }).run();
      vi.spyOn(notificationService, "processScheduledResults").mockResolvedValue(undefined);
      vi.spyOn(notificationService, "processAppUpdateNotifications").mockResolvedValue(undefined);
      vi.spyOn(updateService, "checkUpdates").mockImplementation(async () => {
        events.push("check");
        return [];
      });
      vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async () => {
        events.push("upgrade");
        return { success: true, output: "" };
      });
    });

    const createUpdateSchedule = () => scheduleService.createSchedule({
      name: "Update", type: "update", systemIds: [alphaId], config: { cron: "0 3 * * 0" },
    });
    const run = (id: number) => schedulerTesting.runUpdateSchedule(scheduleService.getSchedule(id)!);
    const setSystem = (id: number, values: Partial<typeof systems.$inferInsert>) =>
      getDb().update(systems).set(values).where(eq(systems.id, id)).run();
    const addGroup = (values: Partial<typeof dashboardGroups.$inferInsert> = {}) =>
      getDb().insert(dashboardGroups).values({ name: "web", ...values }).returning({ id: dashboardGroups.id }).get().id;

    test.each([
      ["itself", () => alphaId, () => {}],
      ["in its group", () => bravoId, () => {}],
      ["that is its jump host", () => bravoId, () => setSystem(alphaId, { dashboardGroupId: addGroup(), proxyJumpSystemId: bravoId })],
      ["that runs a script of its group", () => bravoId, () => setSystem(alphaId, {
        dashboardGroupId: addGroup({ postUpgradeScriptId: "custom:1", postUpgradeSystemId: bravoId }),
      })],
    ])("wait until the system %s is back, before they refresh", async (_label, getRebootId, arrange) => {
      arrange();
      const release = reserve(getRebootId());
      const done = run(createUpdateSchedule());
      await settle();
      expect(events).toEqual([]);
      release();
      await vi.waitFor(() => expect(events[0]).toBe("check"));
      await done;
    });

    test("do not wait for a reboot in another group", async () => {
      setSystem(bravoId, { dashboardGroupId: addGroup() });
      const release = reserve(bravoId);
      await run(createUpdateSchedule());
      expect(events).toEqual(["check", "upgrade"]);
      release();
    });

    test("wait for a reboot that starts during the refresh", async () => {
      let release!: () => void;
      vi.spyOn(updateService, "checkUpdates").mockImplementation(async () => {
        events.push("check");
        release = reserve(bravoId);
        return [];
      });
      const done = run(createUpdateSchedule());
      await settle();
      expect(events).toEqual(["check"]);
      release();
      await done;
      expect(events).toEqual(["check", "upgrade"]);
    });

    test("do not upgrade when the schedule is turned off meanwhile", async () => {
      const release = reserve(bravoId);
      const id = createUpdateSchedule();
      const done = run(id);
      getDb().update(schedules).set({ enabled: 0 }).where(eq(schedules.id, id)).run();
      release();
      await done;
      expect(events).toEqual([]);
    });

    test("and reboot schedules that meet do not wait for each other forever", async () => {
      setSystem(bravoId, { updatePriority: 2 });
      vi.spyOn(updateService, "rebootSystem").mockImplementation(async (systemId) => {
        events.push(`reboot ${systemId}`);
        return { success: true, message: "Reboot command sent" };
      });
      const rebootId = scheduleService.createSchedule({
        name: "Reboot", type: "reboot", systemIds: [alphaId, bravoId], config: { cron: "0 3 * * 0" },
      });
      const updateId = createUpdateSchedule();
      await Promise.all([run(updateId), schedulerTesting.runRebootSchedule(scheduleService.getSchedule(rebootId)!)]);
      expect(events).toHaveLength(4);
      // The upgrade does not run between the two reboots.
      expect(events.indexOf(`reboot ${bravoId}`)).toBe(events.indexOf(`reboot ${alphaId}`) + 1);
    });
  });

  test("reboots only systems that still need a reboot after a fresh check", async () => {
    const [alphaId, bravoId] = insertSystems();
    const failingId = getDb()
      .insert(systems)
      .values({ name: "Charlie", hostname: "charlie.local", username: "root" })
      .returning({ id: systems.id })
      .get().id;
    // Stale flags: Alpha looks fine but needs a reboot after the check, Bravo the reverse.
    getDb().update(systems).set({ needsReboot: 1 }).where(eq(systems.id, bravoId)).run();
    const checkUpdates = vi
      .spyOn(updateService, "checkUpdates")
      .mockImplementation(async (systemId) => {
        if (systemId === failingId) throw new Error("unreachable");
        getDb()
          .update(systems)
          .set({ needsReboot: systemId === alphaId ? 1 : 0 })
          .where(eq(systems.id, systemId))
          .run();
        return [];
      });
    vi.spyOn(notificationService, "processScheduledResults").mockResolvedValue(undefined);
    vi.spyOn(notificationService, "processAppUpdateNotifications").mockResolvedValue(undefined);
    const rebootSystem = vi
      .spyOn(updateService, "rebootSystem")
      .mockResolvedValue({ success: true, message: "Reboot command sent" });
    const id = scheduleService.createSchedule({
      name: "Reboot when required",
      type: "reboot",
      systemIds: [alphaId, bravoId, failingId],
      config: { cron: "0 4 * * 0", onlyIfRequired: true },
    });

    await schedulerTesting.runRebootSchedule(scheduleService.getSchedule(id)!);

    expect(checkUpdates).toHaveBeenCalledTimes(3);
    expect(rebootSystem).toHaveBeenCalledTimes(1);
    expect(rebootSystem).toHaveBeenCalledWith(alphaId, expect.anything());
    const row = getDb().select().from(schedules).where(eq(schedules.id, id)).get();
    expect(row?.lastRunStatus).toBe("warning");
    expect(row?.lastRunMessage).toBe("Checked 2 systems, sent reboot to 1, skipped 1, 1 failed");
  });
});
