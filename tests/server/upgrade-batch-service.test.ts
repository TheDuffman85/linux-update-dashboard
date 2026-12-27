import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { and, eq, inArray, ne } from "drizzle-orm";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { dashboardGroups, schedules, systems, updateCache, updateHistory, upgradeBatchItems, upgradeBatches } from "../../server/db/schema";
import {
  createUpgradeBatch,
  getQueuedOrRunningOperation,
  runPendingGroupPostUpgradeScript,
  getUnconfirmedLostWork,
  runUpgradeBatches,
  UnconfirmedLostWorkError,
} from "../../server/services/upgrade-batch-service";
import {
  DashboardGroupInUseError,
  deleteDashboardGroup,
  deleteSystem,
  SystemInUseError,
  updateDashboardGroup,
  updateDashboardGroupPriority,
} from "../../server/services/system-service";
import { setDashboardGroupScripts } from "../../server/services/group-script-service";
import { createScript, deleteScript, updateScript } from "../../server/services/script-service";
import * as notificationService from "../../server/services/notification-service";
import * as scheduleService from "../../server/services/schedule-service";
import { schedulerTesting } from "../../server/services/scheduler";
import * as updateService from "../../server/services/update-service";

describe("upgrade batch service", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-upgrade-batch-test-"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("persists queued items and queued activity rows", () => {
    const db = getDb();
    const group = db.insert(dashboardGroups).values({
      name: "Wave 1",
      sortOrder: 0,
      updatePriority: 7,
    }).returning({ id: dashboardGroups.id }).get();
    updateDashboardGroupPriority(null, 3);
    const inserted = db.insert(systems).values([
      {
        name: "Alpha",
        hostname: "alpha.local",
        port: 22,
        authType: "password",
        username: "root",
        pkgManager: "apt",
        detectedPkgManagers: JSON.stringify(["apt"]),
        dashboardGroupId: group.id,
        dashboardOrder: 2,
        updatePriority: 5,
      },
      {
        name: "Bravo",
        hostname: "bravo.local",
        port: 22,
        authType: "password",
        username: "root",
        pkgManager: "apt",
        detectedPkgManagers: JSON.stringify(["apt"]),
        dashboardOrder: 1,
        updatePriority: 9,
      },
    ]).returning({ id: systems.id }).all();
    db.insert(updateCache).values([
      {
        systemId: inserted[0].id,
        pkgManager: "apt",
        packageName: "openssl",
        newVersion: "1.2.3",
      },
      {
        systemId: inserted[1].id,
        pkgManager: "apt",
        packageName: "bash",
        newVersion: "5.3",
      },
    ]).run();

    const { batchId } = createUpgradeBatch(
      [
        { systemId: inserted[0].id, defaultUpgradeModeOverride: "aggressive" },
        { systemId: inserted[1].id },
      ],
      { autoRun: false },
    );

    expect(db.select().from(upgradeBatches).where(eq(upgradeBatches.id, batchId)).get()?.status).toBe("queued");
    const items = db
      .select()
      .from(upgradeBatchItems)
      .where(eq(upgradeBatchItems.batchId, batchId))
      .all();
    expect(items.map((item) => item.status)).toEqual(["queued", "queued"]);
    expect(items.find((item) => item.systemId === inserted[0].id)?.groupId).toBe(group.id);
    expect(items.find((item) => item.systemId === inserted[0].id)?.groupSortOrder).toBe(7);
    expect(items.find((item) => item.systemId === inserted[1].id)?.groupSortOrder).toBe(3);
    expect(items.find((item) => item.systemId === inserted[0].id)?.systemSortOrder).toBe(5);
    expect(items.find((item) => item.systemId === inserted[1].id)?.systemSortOrder).toBe(9);

    const history = db.select().from(updateHistory).all();
    expect(history).toHaveLength(2);
    expect(history.every((row) => row.status === "queued")).toBe(true);
    expect(history.every((row) => row.action === "upgrade_all")).toBe(true);
    expect(history.every((row) => row.command?.includes("apt"))).toBe(true);
  });

  test("keeps the excluded packages with the item until it runs", async () => {
    const db = getDb();
    const { id: systemId } = db.insert(systems).values({
      name: "Alpha", hostname: "alpha.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]',
    }).returning({ id: systems.id }).get();
    db.insert(updateCache).values(["bash", "curl"].map((packageName) => ({
      systemId, pkgManager: "apt", packageName, newVersion: "2",
    }))).run();
    const excluded = (...names: string[]) => names.map((packageName) => ({ pkgManager: "apt", packageName }));

    expect(() => createUpgradeBatch([{ systemId, excludedPackages: excluded("bash", "curl") }], { autoRun: false }))
      .toThrow("Alpha: no updates are left to upgrade");
    expect(db.select().from(upgradeBatches).all()).toEqual([]);

    createUpgradeBatch([{ systemId, excludedPackages: excluded("curl") }], { autoRun: false });
    const command = db.select().from(updateHistory).get()?.command;
    expect(command).toContain("--only-upgrade -y bash");
    expect(command).not.toContain("curl");

    const applyUpgradeAll = vi.spyOn(updateService, "applyUpgradeAll")
      .mockResolvedValue({ success: true, warning: false, cancelled: false, output: "" });
    await runUpgradeBatches();
    expect(applyUpgradeAll).toHaveBeenCalledWith(systemId, expect.objectContaining({ excludedPackages: excluded("curl") }));
  });

  test("limits an item to one package manager", async () => {
    const db = getDb();
    const { id: systemId } = db.insert(systems).values({
      name: "Alpha", hostname: "alpha.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt","snap"]',
    }).returning({ id: systems.id }).get();
    db.insert(updateCache).values([["apt", "bash"], ["apt", "curl"], ["snap", "lxd"]].map(([pkgManager, packageName]) => ({
      systemId, pkgManager, packageName, newVersion: "2",
    }))).run();

    expect(() => createUpgradeBatch([{ systemId, pkgManagers: ["dnf"] }], { autoRun: false }))
      .toThrow("Alpha: no dnf updates are left to upgrade");
    // The rest of the system does not make up for a manager that has nothing left.
    expect(() => createUpgradeBatch(
      [{ systemId, pkgManagers: ["snap"], excludedPackages: [{ pkgManager: "snap", packageName: "lxd" }] }],
      { autoRun: false },
    )).toThrow("Alpha: no updates are left to upgrade");

    createUpgradeBatch([{ systemId, pkgManagers: ["apt"] }], { autoRun: false });
    const entry = db.select().from(updateHistory).get();
    expect(entry).toMatchObject({ pkgManager: "apt", packageCount: 2 });
    expect(entry?.command).not.toContain("snap");

    const applyUpgradeAll = vi.spyOn(updateService, "applyUpgradeAll")
      .mockResolvedValue({ success: true, warning: false, cancelled: false, output: "" });
    await runUpgradeBatches();
    expect(applyUpgradeAll).toHaveBeenCalledWith(systemId, expect.objectContaining({ onlyPkgManagers: ["apt"] }));
  });

  test("limits an item to several package managers, also when it was queued by an older version", async () => {
    const db = getDb();
    const [several, older] = db.insert(systems).values(["Alpha", "Bravo"].map((name) => ({
      name, hostname: `${name}.local`, username: "root", pkgManager: "apt", detectedPkgManagers: '["apt","snap","dockcheck"]',
    }))).returning({ id: systems.id }).all().map((row) => row.id);
    db.insert(updateCache).values([several, older].flatMap((systemId) =>
      [["apt", "bash"], ["snap", "lxd"], ["dockcheck", "radarr"]].map(([pkgManager, packageName]) => ({
        systemId, pkgManager, packageName, newVersion: "2",
      })))).run();

    createUpgradeBatch([{ systemId: several, pkgManagers: ["apt", "snap"] }, { systemId: older }], { autoRun: false });
    expect(db.select().from(updateHistory).where(eq(updateHistory.systemId, several)).get()?.packageCount).toBe(2);
    db.update(upgradeBatchItems).set({ onlyPkgManager: "snap" }).where(eq(upgradeBatchItems.systemId, older)).run();

    const applyUpgradeAll = vi.spyOn(updateService, "applyUpgradeAll")
      .mockResolvedValue({ success: true, warning: false, cancelled: false, output: "" });
    await runUpgradeBatches();
    expect(applyUpgradeAll).toHaveBeenCalledWith(several, expect.objectContaining({ onlyPkgManagers: ["apt", "snap"] }));
    expect(applyUpgradeAll).toHaveBeenCalledWith(older, expect.objectContaining({ onlyPkgManagers: ["snap"] }));
  });

  test("advances system priorities independently inside equal-priority groups", async () => {
    const db = getDb();
    const groups = db.insert(dashboardGroups).values([
      { name: "Alpha group", sortOrder: 0, updatePriority: 1 },
      { name: "Bravo group", sortOrder: 1, updatePriority: 1 },
    ]).returning({ id: dashboardGroups.id }).all();
    const inserted = db.insert(systems).values([
      { name: "Alpha 1", hostname: "alpha-1.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: groups[0].id, updatePriority: 1 },
      { name: "Alpha 2", hostname: "alpha-2.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: groups[0].id, updatePriority: 2 },
      { name: "Bravo 1", hostname: "bravo-1.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: groups[1].id, updatePriority: 1 },
      { name: "Bravo 2", hostname: "bravo-2.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: groups[1].id, updatePriority: 2 },
    ]).returning({ id: systems.id }).all();
    db.insert(updateCache).values(inserted.map((system) => ({
      systemId: system.id,
      pkgManager: "apt",
      packageName: `package-${system.id}`,
      newVersion: "2",
    }))).run();

    const started: number[] = [];
    let releaseBravoFirst!: () => void;
    const bravoFirstBlocked = new Promise<void>((resolve) => {
      releaseBravoFirst = resolve;
    });
    vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
      started.push(systemId);
      if (systemId === inserted[2].id) await bravoFirstBlocked;
      return { success: true, warning: false, cancelled: false, output: "" };
    });

    createUpgradeBatch(inserted.map((system) => ({ systemId: system.id })), {
      autoRun: false,
    });
    const running = runUpgradeBatches();
    await vi.waitFor(() => {
      expect(started).toContain(inserted[1].id);
    });
    expect(started).toContain(inserted[0].id);
    expect(started).toContain(inserted[2].id);
    expect(started).not.toContain(inserted[3].id);

    releaseBravoFirst();
    await running;
    expect(started).toContain(inserted[3].id);
  });

  test("a failed upgrade script holds back later priorities in its group only", async () => {
    const db = getDb();
    const groups = db.insert(dashboardGroups).values([
      { name: "Cluster", sortOrder: 0, updatePriority: 1 },
      { name: "Other", sortOrder: 1, updatePriority: 1 },
    ]).returning({ id: dashboardGroups.id }).all();
    const inserted = db.insert(systems).values([
      { name: "Node 1", hostname: "n1.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: groups[0].id, updatePriority: 1 },
      { name: "Node 2", hostname: "n2.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: groups[0].id, updatePriority: 2 },
      { name: "Other 1", hostname: "o1.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: groups[1].id, updatePriority: 1 },
      { name: "Other 2", hostname: "o2.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: groups[1].id, updatePriority: 2 },
    ]).returning({ id: systems.id }).all();
    db.insert(updateCache).values(inserted.map((system) => ({
      systemId: system.id,
      pkgManager: "apt",
      packageName: `package-${system.id}`,
      newVersion: "2",
    }))).run();

    const started: number[] = [];
    vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
      started.push(systemId);
      return systemId === inserted[0].id
        ? { success: false, output: "Post-upgrade script failed", hookFailed: true }
        : { success: true, output: "" };
    });

    const { batchId } = createUpgradeBatch(inserted.map((system) => ({ systemId: system.id })), {
      autoRun: false,
    });
    await runUpgradeBatches();

    expect(started.sort()).toEqual([inserted[0].id, inserted[2].id, inserted[3].id].sort());
    const items = db.select().from(upgradeBatchItems).where(eq(upgradeBatchItems.batchId, batchId)).all();
    const held = items.find((item) => item.systemId === inserted[1].id);
    expect(held?.status).toBe("cancelled");
    expect(held?.error).toContain("did not finish");
    expect(db.select().from(updateHistory).where(eq(updateHistory.id, held!.historyId!)).get()?.status).toBe("cancelled");
    expect(items.find((item) => item.systemId === inserted[0].id)?.status).toBe("failed");
    expect(items.find((item) => item.systemId === inserted[3].id)?.status).toBe("success");
    expect(db.select().from(upgradeBatches).where(eq(upgradeBatches.id, batchId)).get()?.status).toBe("failed");
  });

  describe("a restart after a script failure", () => {
    function seedInterruptedBatch(states: Array<{ priority: number; status: string; hookFailed?: number; group?: number | null }>) {
      const db = getDb();
      const batch = db.insert(upgradeBatches).values({ status: "running" }).returning({ id: upgradeBatches.id }).get();
      return states.map((state, index) => {
        const system = db.insert(systems).values({
          name: `Node ${index}`,
          hostname: `n${index}.local`,
          username: "root",
          pkgManager: "apt",
          detectedPkgManagers: '["apt"]',
        }).returning({ id: systems.id }).get();
        const history = db.insert(updateHistory).values({
          systemId: system.id,
          action: "upgrade_all",
          pkgManager: "apt",
          status: "queued",
          startedAt: "2026-01-01 00:00:00",
        }).returning({ id: updateHistory.id }).get();
        const item = db.insert(upgradeBatchItems).values({
          batchId: batch.id,
          systemId: system.id,
          groupId: state.group ?? null,
          systemSortOrder: state.priority,
          status: state.status,
          hookFailed: state.hookFailed ?? 0,
          historyId: history.id,
        }).returning({ id: upgradeBatchItems.id }).get();
        return { systemId: system.id, itemId: item.id };
      });
    }

    function itemStatus(itemId: number) {
      return getDb().select().from(upgradeBatchItems).where(eq(upgradeBatchItems.id, itemId)).get();
    }

    test("finishes the node still running, then holds later priorities", async () => {
      const [failed, running, later] = seedInterruptedBatch([
        { priority: 1, status: "failed", hookFailed: 1 },
        { priority: 1, status: "running" },
        { priority: 2, status: "queued" },
      ]);
      const started: number[] = [];
      vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
        started.push(systemId);
        return { success: true, output: "" };
      });

      await runUpgradeBatches();

      expect(started).toEqual([running.systemId]);
      expect(itemStatus(failed.itemId)?.status).toBe("failed");
      expect(itemStatus(running.itemId)?.status).toBe("success");
      expect(itemStatus(later.itemId)?.status).toBe("cancelled");
      expect(itemStatus(later.itemId)?.error).toContain("did not finish");
    });

    test("holds later priorities when nothing at the failed priority is left to run", async () => {
      const [, later, last] = seedInterruptedBatch([
        { priority: 1, status: "failed", hookFailed: 1 },
        { priority: 2, status: "queued" },
        { priority: 3, status: "queued" },
      ]);
      const applyUpgradeAll = vi.spyOn(updateService, "applyUpgradeAll");

      await runUpgradeBatches();

      expect(applyUpgradeAll).not.toHaveBeenCalled();
      expect(itemStatus(later.itemId)?.status).toBe("cancelled");
      expect(itemStatus(last.itemId)?.status).toBe("cancelled");
    });

    test("a failure in another group holds nothing back", async () => {
      const groups = getDb().insert(dashboardGroups).values([
        { name: "Cluster", sortOrder: 0, updatePriority: 0 },
        { name: "Other", sortOrder: 1, updatePriority: 0 },
      ]).returning({ id: dashboardGroups.id }).all();
      const [, other] = seedInterruptedBatch([
        { priority: 1, status: "failed", hookFailed: 1, group: groups[0].id },
        { priority: 2, status: "queued", group: groups[1].id },
      ]);
      const started: number[] = [];
      vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
        started.push(systemId);
        return { success: true, output: "" };
      });

      await runUpgradeBatches();

      expect(started).toEqual([other.systemId]);
      expect(itemStatus(other.itemId)?.status).toBe("success");
    });

    test("an ordinary failure at an earlier priority holds nothing back", async () => {
      const [, later] = seedInterruptedBatch([
        { priority: 1, status: "failed" },
        { priority: 2, status: "queued" },
      ]);
      vi.spyOn(updateService, "applyUpgradeAll").mockResolvedValue({ success: true, output: "" });

      await runUpgradeBatches();

      expect(itemStatus(later.itemId)?.status).toBe("success");
    });

    test("stores the failure with the item that hit it", async () => {
      const [item, later] = seedInterruptedBatch([
        { priority: 1, status: "queued" },
        { priority: 2, status: "queued" },
      ]);
      vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) =>
        systemId === item.systemId
          ? { success: false, output: "Post-upgrade script failed", hookFailed: true }
          : { success: true, output: "" });

      await runUpgradeBatches();

      expect(itemStatus(item.itemId)?.hookFailed).toBe(1);
      expect(itemStatus(later.itemId)?.hookFailed).toBe(0);
      expect(itemStatus(later.itemId)?.status).toBe("cancelled");
    });
  });

  test("an ordinary upgrade failure does not hold back later priorities", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values([
      { name: "Node 1", hostname: "n1.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', updatePriority: 1 },
      { name: "Node 2", hostname: "n2.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', updatePriority: 2 },
    ]).returning({ id: systems.id }).all();
    db.insert(updateCache).values(inserted.map((system) => ({
      systemId: system.id,
      pkgManager: "apt",
      packageName: `package-${system.id}`,
      newVersion: "2",
    }))).run();

    const started: number[] = [];
    vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
      started.push(systemId);
      return { success: systemId !== inserted[0].id, output: "" };
    });

    createUpgradeBatch(inserted.map((system) => ({ systemId: system.id })), { autoRun: false });
    await runUpgradeBatches();

    expect(started).toEqual([inserted[0].id, inserted[1].id]);
  });

  test("starts another batch for idle systems while a batch is already active", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values([
      { name: "Alpha", hostname: "alpha.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]' },
      { name: "Bravo", hostname: "bravo.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]' },
    ]).returning({ id: systems.id }).all();
    db.insert(updateCache).values(inserted.map((system) => ({
      systemId: system.id,
      pkgManager: "apt",
      packageName: `package-${system.id}`,
      newVersion: "2",
    }))).run();

    const started: number[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
      started.push(systemId);
      if (systemId === inserted[0].id) await firstBlocked;
      return { success: true, warning: false, cancelled: false, output: "" };
    });

    const first = createUpgradeBatch([{ systemId: inserted[0].id }]);
    await vi.waitFor(() => expect(started).toContain(inserted[0].id));
    const second = createUpgradeBatch([{ systemId: inserted[1].id }]);
    await vi.waitFor(() => expect(started).toContain(inserted[1].id));

    expect(second.batchId).not.toBe(first.batchId);
    expect(() =>
      createUpgradeBatch([{ systemId: inserted[0].id }], { autoRun: false })
    ).toThrow("already has an operation queued or running");

    releaseFirst();
    await runUpgradeBatches();
    expect(
      db.select({ status: upgradeBatches.status }).from(upgradeBatches).all(),
    ).toEqual([{ status: "success" }, { status: "success" }]);
  });

  describe("group scripts", () => {
    type GroupScriptCall = Parameters<typeof updateService.runGroupUpgradeScript>[1] & { systemId: number };

    function groupScript(operation: "pre_upgrade" | "post_upgrade"): string {
      return createScript({
        name: `Cluster ${operation}`,
        type: "system",
        operation,
        pkgManager: null,
        steps: [{ label: "Run", command: `echo ${operation}` }],
      }).id;
    }

    /** A group of two nodes with priorities 1 and 2, and a manager outside it that runs its scripts. */
    function seedCluster(options: { pre?: boolean; post?: boolean } = {}) {
      const db = getDb();
      const manager = db.insert(systems).values({
        name: "Cluster manager",
        hostname: "manager.local",
        username: "root",
        pkgManager: "apt",
        detectedPkgManagers: '["apt"]',
      }).returning({ id: systems.id }).get();
      const group = db.insert(dashboardGroups).values({
        name: "db",
        sortOrder: 0,
        updatePriority: 1,
        preUpgradeScriptId: options.pre === false ? null : groupScript("pre_upgrade"),
        preUpgradeSystemId: options.pre === false ? null : manager.id,
        postUpgradeScriptId: options.post === false ? null : groupScript("post_upgrade"),
        postUpgradeSystemId: options.post === false ? null : manager.id,
      }).returning({ id: dashboardGroups.id }).get();
      const nodes = db.insert(systems).values([
        { name: "db1-master", hostname: "db1.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: group.id, updatePriority: 1 },
        { name: "db2-master", hostname: "db2.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]', dashboardGroupId: group.id, updatePriority: 2 },
      ]).returning({ id: systems.id }).all();
      db.insert(updateCache).values(nodes.map((node) => ({
        systemId: node.id,
        pkgManager: "apt",
        packageName: `package-${node.id}`,
        newVersion: "2",
      }))).run();
      return { managerId: manager.id, groupId: group.id, nodeIds: nodes.map((node) => node.id) };
    }

    /** The keys the dashboard shows for the group's lost work. */
    function lostWorkKeys(groupId: number): string[] {
      return getUnconfirmedLostWork(groupId, []).map((entry) => entry.key);
    }

    function mockRuns(options: {
      upgrade?: (systemId: number) => Awaited<ReturnType<typeof updateService.applyUpgradeAll>>;
      script?: (call: GroupScriptCall) => Awaited<ReturnType<typeof updateService.runGroupUpgradeScript>>;
    } = {}) {
      const events: string[] = [];
      const scriptCalls: GroupScriptCall[] = [];
      vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
        events.push(`upgrade:${systemId}`);
        return options.upgrade?.(systemId) ?? { success: true, output: "" };
      });
      vi.spyOn(updateService, "runGroupUpgradeScript").mockImplementation(async (systemId, call) => {
        events.push(call.phase === "group_pre_upgrade" ? "pre" : "post");
        scriptCalls.push({ ...call, systemId });
        return options.script?.({ ...call, systemId }) ??
          { status: "success", message: "done", remoteStarted: true, exitCode: 0 };
      });
      return { events, scriptCalls };
    }

    function groupRow(groupId: number) {
      return getDb().select().from(dashboardGroups).where(eq(dashboardGroups.id, groupId)).get();
    }

    function itemsOf(batchId: number) {
      return getDb().select().from(upgradeBatchItems).where(eq(upgradeBatchItems.batchId, batchId)).all();
    }

    test("runs the pre script before and the post script after the group's upgrades, on the chosen system", async () => {
      const { managerId, nodeIds } = seedCluster();
      const { events, scriptCalls } = mockRuns();

      const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      await runUpgradeBatches();

      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`, `upgrade:${nodeIds[1]}`, "post"]);
      expect(scriptCalls.map((call) => call.systemId)).toEqual([managerId, managerId]);
      expect(scriptCalls[0]).toMatchObject({
        groupName: "db",
        systemNames: ["db1-master", "db2-master"],
        operation: "upgrade_all",
      });
      expect(scriptCalls[0].upgradeResult).toBeUndefined();
      expect(scriptCalls[1].upgradeResult).toBe("success");
      expect(itemsOf(batchId).every((item) => item.status === "success")).toBe(true);
      expect(getDb().select().from(upgradeBatches).where(eq(upgradeBatches.id, batchId)).get()?.status).toBe("success");
    });

    test("a failed pre script skips the group's upgrades and its post script", async () => {
      const { groupId, nodeIds } = seedCluster();
      const { events } = mockRuns({
        script: (call) => call.phase === "group_pre_upgrade"
          ? { status: "failed", message: "Group pre-upgrade script failed", remoteStarted: true, exitCode: 1 }
          : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
      });

      const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      await runUpgradeBatches();

      expect(events).toEqual(["pre"]);
      const items = itemsOf(batchId);
      expect(items.find((item) => item.kind === "group_pre")).toMatchObject({ status: "failed", hookFailed: 1 });
      expect(items.filter((item) => item.kind === "upgrade").map((item) => item.status)).toEqual(["cancelled", "cancelled"]);
      expect(items.find((item) => item.kind === "group_post")).toMatchObject({ status: "cancelled" });
      expect(items.find((item) => item.kind === "group_post")?.error).toContain("pre-upgrade script did not succeed");
      // A deliberate veto undoes its own work, so nothing is left to run.
      expect(groupRow(groupId)?.postUpgradePendingAt).toBeNull();
      expect(getDb().select().from(upgradeBatches).where(eq(upgradeBatches.id, batchId)).get()?.status).toBe("failed");
    });

    test("a cancelled pre script with an unknown end state leaves the post script pending", async () => {
      const { groupId, nodeIds } = seedCluster();
      const { events } = mockRuns({
        script: () => ({ status: "cancelled", message: "cancelled", remoteStarted: true, exitCode: null }),
      });

      createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      await runUpgradeBatches();

      expect(events).toEqual(["pre"]);
      expect(groupRow(groupId)?.postUpgradePendingAt).not.toBeNull();
    });

    test("the post script still runs after a failed upgrade held back later nodes", async () => {
      const { nodeIds } = seedCluster();
      const { events, scriptCalls } = mockRuns({
        upgrade: (systemId) => systemId === nodeIds[0]
          ? { success: false, output: "Post-upgrade script failed", hookFailed: true }
          : { success: true, output: "" },
      });

      const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      await runUpgradeBatches();

      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`, "post"]);
      expect(scriptCalls[1].upgradeResult).toBe("failed");
      const items = itemsOf(batchId);
      expect(items.find((item) => item.systemId === nodeIds[1] && item.kind === "upgrade")?.status).toBe("cancelled");
      expect(items.find((item) => item.kind === "group_post")?.status).toBe("success");
    });

    test("a group with only a post script runs it after the upgrades", async () => {
      const { nodeIds } = seedCluster({ pre: false });
      const { events } = mockRuns();

      createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      await runUpgradeBatches();

      expect(events).toEqual([`upgrade:${nodeIds[0]}`, `upgrade:${nodeIds[1]}`, "post"]);
    });

    test("a failed post script marks the group pending for its systems; only a run covering them clears it", async () => {
      const { groupId, nodeIds } = seedCluster();
      let postFails = true;
      mockRuns({
        script: (call) => call.phase === "group_post_upgrade" && postFails
          ? { status: "failed", message: "Group post-upgrade script failed", remoteStarted: true, exitCode: 1 }
          : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
      });

      const first = createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      expect(groupRow(groupId)?.postUpgradePendingAt).not.toBeNull();
      expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null")).toEqual([{ systemId: nodeIds[0], name: "db1-master" }]);
      expect(getDb().select().from(upgradeBatches).where(eq(upgradeBatches.id, first.batchId)).get()?.status).toBe("failed");

      postFails = false;
      // A later batch for another node does not restore db1-master.
      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      await runUpgradeBatches();
      expect(groupRow(groupId)?.postUpgradePendingAt).not.toBeNull();
      expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null")).toEqual([{ systemId: nodeIds[0], name: "db1-master" }]);

      getDb().insert(updateCache).values({ systemId: nodeIds[0], pkgManager: "apt", packageName: "again", newVersion: "3" }).run();
      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      expect(groupRow(groupId)?.postUpgradePendingAt).toBeNull();
      expect(groupRow(groupId)?.postUpgradePendingSystems).toBeNull();
    });

    test("a post script that covers one system does not clear another system of the same name", async () => {
      const { groupId, nodeIds } = seedCluster();
      getDb().update(systems).set({ name: "db-node" }).where(inArray(systems.id, nodeIds)).run();
      let postFails = true;
      mockRuns({
        script: (call) => call.phase === "group_post_upgrade" && postFails
          ? { status: "failed", message: "Group post-upgrade script failed", remoteStarted: true, exitCode: 1 }
          : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      postFails = false;
      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      await runUpgradeBatches();

      expect(groupRow(groupId)?.postUpgradePendingAt).not.toBeNull();
      expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null"))
        .toEqual([{ systemId: nodeIds[0], name: "db-node" }]);
    });

    test("running a pending post script from the dashboard covers only the systems of the batches that left it", async () => {
      const { groupId, nodeIds } = seedCluster();
      let postFails = true;
      const { scriptCalls } = mockRuns({
        script: (call) => call.phase === "group_post_upgrade" && postFails
          ? { status: "failed", message: "Group post-upgrade script failed", remoteStarted: true, exitCode: 1 }
          : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
      });

      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      await runUpgradeBatches();
      postFails = false;
      const result = await runPendingGroupPostUpgradeScript(groupId);

      expect(result.success).toBe(true);
      expect(scriptCalls.at(-1)).toMatchObject({ operation: "manual", systemNames: ["db2-master"] });
      expect(groupRow(groupId)?.postUpgradePendingAt).toBeNull();
    });

    test("a system renamed mid-batch keeps the name the pre script got, in the post script and its retries", async () => {
      const { groupId, nodeIds } = seedCluster();
      let postFails = true;
      const { scriptCalls } = mockRuns({
        upgrade: (systemId) => {
          getDb().update(systems).set({ name: "db1-renamed" }).where(eq(systems.id, systemId)).run();
          return { success: true, output: "" };
        },
        script: (call) => call.phase === "group_post_upgrade" && postFails
          ? { status: "failed", message: "Group post-upgrade script failed", remoteStarted: true, exitCode: 1 }
          : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();

      expect(scriptCalls.map((call) => call.systemNames)).toEqual([["db1-master"], ["db1-master"]]);
      expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null")).toEqual([{ systemId: nodeIds[0], name: "db1-master" }]);

      postFails = false;
      await runPendingGroupPostUpgradeScript(groupId);
      expect(scriptCalls.at(-1)).toMatchObject({ operation: "manual", systemNames: ["db1-master"] });
      expect(groupRow(groupId)?.postUpgradePendingAt).toBeNull();
    });

    test("a system renamed between batches stays owed under each name its pre scripts got", async () => {
      const { groupId, nodeIds } = seedCluster();
      mockRuns({
        script: (call) => call.phase === "group_post_upgrade" && call.systemNames.includes("db1-master")
          ? { status: "failed", message: "Group post-upgrade script failed", remoteStarted: true, exitCode: 1 }
          : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      getDb().update(systems).set({ name: "db1-renamed" }).where(eq(systems.id, nodeIds[0])).run();
      getDb().insert(updateCache).values({ systemId: nodeIds[0], pkgManager: "apt", packageName: "again", newVersion: "3" }).run();
      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();

      // The second batch restored db1-renamed, not what the first took down as db1-master.
      expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null")).toEqual([{ systemId: nodeIds[0], name: "db1-master" }]);
    });

    test("the post script waits while an upgrade of the group may still be running", async () => {
      const { groupId, nodeIds } = seedCluster();
      const { events } = mockRuns({
        upgrade: (systemId) => systemId === nodeIds[0]
          ? { success: false, cancelled: true, output: "host did not come back", stateUnknown: true }
          : { success: true, output: "" },
      });

      const { batchId } = createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();

      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`]);
      const post = itemsOf(batchId).find((item) => item.kind === "group_post");
      expect(post).toMatchObject({ status: "failed", hookFailed: 1 });
      expect(post?.error).toContain("lost track of the upgrade of db1-master, which may still be running");
      expect(itemsOf(batchId).find((item) => item.kind === "upgrade")?.upgradeStateUnknown).toBe(1);
      expect(groupRow(groupId)?.postUpgradePendingAt).not.toBeNull();
      expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null")).toEqual([{ systemId: nodeIds[0], name: "db1-master" }]);
    });

    test("while an upgrade may still be running, later batches leave the group alone, even one upgrading the same host", async () => {
      const { groupId, nodeIds } = seedCluster();
      const { events } = mockRuns({
        upgrade: (systemId) => systemId === nodeIds[0] && events.filter((event) => event === `upgrade:${nodeIds[0]}`).length === 1
          ? { success: false, cancelled: true, output: "host did not come back", stateUnknown: true }
          : { success: true, output: "" },
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      const later = createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      await runUpgradeBatches();

      // Nothing ran: the pre script would take the group down again, and the post
      // script would bring it back while db1-master may still be upgrading.
      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`]);
      expect(itemsOf(later.batchId).map((item) => item.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
      expect(itemsOf(later.batchId)[0].error).toContain("lost track of the upgrade of db1-master");
      // The later batch took nothing out of service, so it owes no post script.
      expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null")).toEqual([{ systemId: nodeIds[0], name: "db1-master" }]);
      expect(JSON.parse(groupRow(groupId)?.upgradeUnknownSystems ?? "null"))
        .toEqual([{ systemId: nodeIds[0], name: "db1-master", kind: "upgrade", itemId: expect.any(Number) }]);

      // Another upgrade of db1-master finishing proves nothing: the lost one may use
      // another package manager, such as a Snap refresh behind an APT upgrade.
      getDb().insert(updateCache).values({ systemId: nodeIds[0], pkgManager: "apt", packageName: "again", newVersion: "3" }).run();
      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`]);
    });

    test("within a batch, an upgrade the dashboard lost track of holds back the group's later priorities", async () => {
      const { groupId, nodeIds } = seedCluster();
      const { events } = mockRuns({
        upgrade: (systemId) => systemId === nodeIds[0]
          ? { success: false, cancelled: true, output: "host did not come back", stateUnknown: true }
          : { success: true, output: "" },
      });

      const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      await runUpgradeBatches();

      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`]);
      const items = itemsOf(batchId);
      expect(items.find((item) => item.systemId === nodeIds[1])?.status).toBe("cancelled");
      expect(items.find((item) => item.kind === "group_post")?.status).toBe("failed");
      expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null")).toEqual([
        { systemId: nodeIds[0], name: "db1-master" },
        { systemId: nodeIds[1], name: "db2-master" },
      ]);
    });

    test("an upgrade lost while the group had no post script still holds back one added later", async () => {
      const { groupId, managerId, nodeIds } = seedCluster({ pre: false, post: false });
      const { events } = mockRuns({
        upgrade: (systemId) => systemId === nodeIds[0]
          ? { success: false, cancelled: true, output: "host did not come back", stateUnknown: true }
          : { success: true, output: "" },
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      expect(JSON.parse(groupRow(groupId)?.upgradeUnknownSystems ?? "null"))
        .toEqual([{ systemId: nodeIds[0], name: "db1-master", kind: "upgrade", itemId: expect.any(Number) }]);

      setDashboardGroupScripts(groupId, { preUpgrade: null, postUpgrade: { scriptId: groupScript("post_upgrade"), systemId: managerId } });
      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      await runUpgradeBatches();

      expect(events).toEqual([`upgrade:${nodeIds[0]}`]);
    });

    test("a post script run from the dashboard that loses track of its host keeps the group on hold", async () => {
      const { groupId, managerId, nodeIds } = seedCluster();
      getDb().update(dashboardGroups).set({ postUpgradePendingAt: "2026-12-01 00:00:00" }).where(eq(dashboardGroups.id, groupId)).run();
      const { events } = mockRuns({
        script: (call) => call.operation === "manual"
          ? { status: "failed", message: "monitoring lost", remoteStarted: true, exitCode: null }
          : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
      });

      const result = await runPendingGroupPostUpgradeScript(groupId);
      expect(result.success).toBe(false);
      expect(JSON.parse(groupRow(groupId)?.upgradeUnknownSystems ?? "null"))
        .toEqual([{ systemId: managerId, name: "Cluster manager", kind: "script", itemId: expect.any(Number) }]);

      const { batchId } = createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      expect(events).toEqual(["post"]);
      expect(itemsOf(batchId)[0].error).toContain("lost track of a group script on Cluster manager");
    });

    test("the dashboard must confirm every piece of lost work it runs the post script over", async () => {
      const { groupId, managerId, nodeIds } = seedCluster();
      getDb().update(dashboardGroups).set({
        postUpgradePendingAt: "2026-12-01 00:00:00",
        upgradeUnknownSystems: JSON.stringify([
          { systemId: nodeIds[0], name: "db1-master", kind: "upgrade" },
          { systemId: managerId, name: "Cluster manager", kind: "script" },
        ]),
      }).where(eq(dashboardGroups.id, groupId)).run();
      const { scriptCalls } = mockRuns();

      // A page loaded before the script on the manager was lost confirmed only db1-master.
      await expect(runPendingGroupPostUpgradeScript(groupId, { confirmedLostWork: [`upgrade:${nodeIds[0]}`] }))
        .rejects.toThrow(UnconfirmedLostWorkError);
      expect(scriptCalls).toEqual([]);

      const result = await runPendingGroupPostUpgradeScript(groupId, {
        confirmedLostWork: [`upgrade:${nodeIds[0]}`, `script:${managerId}`],
      });
      expect(result.success).toBe(true);
      expect(groupRow(groupId)).toMatchObject({ postUpgradePendingAt: null, upgradeUnknownSystems: null });
    });

    test("a retry that loses track of the same host is not covered by a confirmation of the earlier run", async () => {
      const { groupId, managerId } = seedCluster();
      getDb().update(dashboardGroups).set({ postUpgradePendingAt: "2026-12-01 00:00:00" }).where(eq(dashboardGroups.id, groupId)).run();
      mockRuns({
        script: () => ({ status: "failed", message: "monitoring lost", remoteStarted: true, exitCode: null }),
      });

      await runPendingGroupPostUpgradeScript(groupId);
      // The dialog the operator opened shows only the first lost run.
      const staleKeys = lostWorkKeys(groupId);
      expect(staleKeys).toHaveLength(1);
      await runPendingGroupPostUpgradeScript(groupId, { confirmedLostWork: staleKeys });

      // The retry on the same host was lost as well, so it is a second entry.
      const entries = getUnconfirmedLostWork(groupId, staleKeys);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ systemId: managerId, kind: "script" });
      await expect(runPendingGroupPostUpgradeScript(groupId, { confirmedLostWork: staleKeys }))
        .rejects.toThrow(UnconfirmedLostWorkError);
    });

    test("a script an active batch still runs cannot be deleted after the group stops using it", () => {
      const { groupId, managerId, nodeIds } = seedCluster();
      const postId = groupRow(groupId)!.postUpgradeScriptId!;
      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });

      setDashboardGroupScripts(groupId, { preUpgrade: { scriptId: groupRow(groupId)!.preUpgradeScriptId!, systemId: managerId }, postUpgrade: null });
      expect(() => deleteScript(postId)).toThrow("still run by a queued or running upgrade");
      expect(() => updateScript(postId, { operation: "pre_upgrade" })).toThrow("queued or running upgrade");

      getDb().update(upgradeBatches).set({ status: "cancelled" }).run();
      expect(() => deleteScript(postId)).not.toThrow();
    });

    test("a lost upgrade is tracked by system, so a host with the same name does not stand in for it", async () => {
      const { groupId, nodeIds } = seedCluster();
      getDb().update(systems).set({ name: "db-node" }).run();
      const { events } = mockRuns({
        upgrade: (systemId) => systemId === nodeIds[0]
          ? { success: false, cancelled: true, output: "host did not come back", stateUnknown: true }
          : { success: true, output: "" },
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      await runUpgradeBatches();

      expect(events).not.toContain("post");
      expect(JSON.parse(groupRow(groupId)?.upgradeUnknownSystems ?? "null")).toEqual([{ systemId: nodeIds[0], name: "db-node", kind: "upgrade", itemId: expect.any(Number) }]);
    });

    test("running the post script from the dashboard releases the systems whose upgrade was lost", async () => {
      const { groupId, nodeIds } = seedCluster();
      const { events } = mockRuns({
        upgrade: (systemId) => systemId === nodeIds[0]
          ? { success: false, cancelled: true, output: "host did not come back", stateUnknown: true }
          : { success: true, output: "" },
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      await runUpgradeBatches();
      await runPendingGroupPostUpgradeScript(groupId, { confirmedLostWork: lostWorkKeys(groupId) });
      expect(groupRow(groupId)).toMatchObject({ postUpgradePendingAt: null, upgradeUnknownSystems: null });

      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      await runUpgradeBatches();
      expect(events.slice(-2)).toEqual([`upgrade:${nodeIds[1]}`, "post"]);
    });

    test("a batch waits while the group's post script runs from the dashboard", async () => {
      const { groupId, nodeIds } = seedCluster();
      getDb().update(dashboardGroups).set({ postUpgradePendingAt: "2026-12-01 00:00:00" }).where(eq(dashboardGroups.id, groupId)).run();
      let releaseManual!: () => void;
      const manualBlocked = new Promise<void>((resolve) => {
        releaseManual = resolve;
      });
      const { events } = mockRuns();
      const scriptMock = vi.mocked(updateService.runGroupUpgradeScript);
      const defaultImpl = scriptMock.getMockImplementation()!;
      scriptMock.mockImplementation(async (systemId, call) => {
        if (call.operation === "manual") {
          events.push("manual-post");
          await manualBlocked;
          return { status: "success", message: "done", remoteStarted: true, exitCode: 0 };
        }
        return defaultImpl(systemId, call);
      });

      const manual = runPendingGroupPostUpgradeScript(groupId);
      let running: Promise<void> | undefined;
      try {
        await expect(runPendingGroupPostUpgradeScript(groupId)).rejects.toThrow("still queued or running");
        createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
        running = runUpgradeBatches();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(events).toEqual(["manual-post"]);
      } finally {
        releaseManual();
        await manual;
        await running;
      }

      expect(events).toEqual(["manual-post", "pre", `upgrade:${nodeIds[0]}`, "post"]);
    });

    test("after a restart, a post script run from the dashboard resumes and later batches of the group wait for it", async () => {
      const { groupId, managerId, nodeIds } = seedCluster();
      const group = groupRow(groupId)!;
      // The state a dashboard run leaves behind when the dashboard restarts mid-script.
      const manual = getDb().insert(upgradeBatches).values({ status: "running" }).returning({ id: upgradeBatches.id }).get();
      const progress = {
        steps: [{ label: "Run", command: "echo post_upgrade" }],
        stepIndex: 0,
        persistentInfo: { pid: 7, logFile: "/tmp/log", exitFile: "/tmp/exit" },
      };
      getDb().insert(upgradeBatchItems).values({
        batchId: manual.id,
        systemId: managerId,
        kind: "group_post",
        scriptId: group.postUpgradeScriptId,
        scriptScope: JSON.stringify({ operation: "manual", systemNames: ["db1-master"] }),
        groupId,
        groupSortOrder: group.updatePriority,
        systemSortOrder: 1000,
        status: "running",
        pkgManager: "system",
        hookProgress: JSON.stringify(progress),
      }).run();
      getDb().update(dashboardGroups).set({ postUpgradePendingAt: "2026-12-01 00:00:00" }).where(eq(dashboardGroups.id, groupId)).run();
      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      const { events, scriptCalls } = mockRuns();

      await runUpgradeBatches();

      expect(events).toEqual(["post", "pre", `upgrade:${nodeIds[1]}`, "post"]);
      expect(scriptCalls[0]).toMatchObject({ operation: "manual", systemNames: ["db1-master"], resume: progress, upgradeResult: "unknown" });
      expect(groupRow(groupId)?.postUpgradePendingAt).toBeNull();
    });

    test("the system a group script runs on cannot be deleted while the script is queued or still owed", async () => {
      const { groupId, managerId, nodeIds } = seedCluster();
      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });

      expect(() => deleteSystem(managerId)).toThrow(SystemInUseError);
      getDb().update(upgradeBatches).set({ status: "cancelled" }).run();
      getDb().update(dashboardGroups).set({ postUpgradePendingAt: "2026-12-01 00:00:00" }).where(eq(dashboardGroups.id, groupId)).run();
      expect(() => deleteSystem(managerId)).toThrow("Run it or dismiss the warning");

      getDb().update(dashboardGroups).set({ postUpgradePendingAt: null }).where(eq(dashboardGroups.id, groupId)).run();
      deleteSystem(managerId);
      expect(groupRow(groupId)?.postUpgradeSystemId).toBeNull();
    });

    test("a system whose upgrade finished cannot be deleted until its group's post-upgrade script has run", async () => {
      const { groupId, nodeIds } = seedCluster();
      const { batchId } = createUpgradeBatch([{ systemId: nodeIds[0] }, { systemId: nodeIds[1] }], { autoRun: false });
      getDb().update(upgradeBatches).set({ status: "running" }).where(eq(upgradeBatches.id, batchId)).run();
      getDb().update(upgradeBatchItems)
        .set({ status: "success" })
        .where(and(eq(upgradeBatchItems.batchId, batchId), eq(upgradeBatchItems.systemId, nodeIds[0]), eq(upgradeBatchItems.kind, "upgrade")))
        .run();

      expect(() => deleteSystem(nodeIds[0])).toThrow("post-upgrade script of group");

      getDb().update(upgradeBatchItems)
        .set({ status: "success" })
        .where(and(eq(upgradeBatchItems.batchId, batchId), eq(upgradeBatchItems.groupId, groupId), eq(upgradeBatchItems.kind, "group_post")))
        .run();
      deleteSystem(nodeIds[0]);
    });

    test("a group cannot be renamed while a batch has work for it or its post script is pending", async () => {
      const { groupId, nodeIds } = seedCluster();
      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });

      expect(() => updateDashboardGroup(groupId, "new-cluster")).toThrow(DashboardGroupInUseError);
      // Saving the same name is not a rename.
      updateDashboardGroup(groupId, " db ");

      getDb().update(upgradeBatches).set({ status: "cancelled" }).run();
      getDb().update(dashboardGroups).set({ postUpgradePendingAt: "2026-12-01 00:00:00" }).where(eq(dashboardGroups.id, groupId)).run();
      expect(() => updateDashboardGroup(groupId, "new-cluster")).toThrow("Run it or dismiss the warning");

      getDb().update(dashboardGroups).set({ postUpgradePendingAt: null }).where(eq(dashboardGroups.id, groupId)).run();
      updateDashboardGroup(groupId, "new-cluster");
      expect(groupRow(groupId)?.name).toBe("new-cluster");
    });

    test("a group cannot be deleted while a batch still has work for it", async () => {
      const { groupId, nodeIds } = seedCluster();
      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });

      expect(() => deleteDashboardGroup(groupId)).toThrow("queued or running");
      expect(groupRow(groupId)).toBeDefined();
    });

    test("a group script whose group is gone is skipped instead of run for Ungrouped systems", async () => {
      const { nodeIds } = seedCluster();
      const ungrouped = getDb().insert(systems).values({
        name: "stranger", hostname: "stranger.local", username: "root", pkgManager: "apt", detectedPkgManagers: '["apt"]',
      }).returning({ id: systems.id }).get().id;
      getDb().insert(updateCache).values({ systemId: ungrouped, pkgManager: "apt", packageName: "p", newVersion: "2" }).run();
      const { batchId } = createUpgradeBatch([{ systemId: nodeIds[0] }, { systemId: ungrouped }], { autoRun: false });
      // As if the group had been deleted before this guard existed.
      getDb().update(upgradeBatchItems).set({ groupId: null }).where(eq(upgradeBatchItems.batchId, batchId)).run();
      const { scriptCalls } = mockRuns();

      await runUpgradeBatches();

      expect(scriptCalls).toEqual([]);
      const scripts = itemsOf(batchId).filter((item) => item.kind !== "upgrade");
      expect(scripts.map((item) => item.status)).toEqual(["cancelled", "cancelled"]);
      expect(scripts[0].error).toContain("group was deleted");
    });

    test("the post script cannot be switched to another script or system while it is pending or about to run", async () => {
      const { groupId, managerId, nodeIds } = seedCluster();
      const current = groupRow(groupId)!;
      const other = groupScript("post_upgrade");
      const pre = { scriptId: current.preUpgradeScriptId!, systemId: managerId };
      const keep = { scriptId: current.postUpgradeScriptId!, systemId: managerId };

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      expect(() => setDashboardGroupScripts(groupId, { preUpgrade: pre, postUpgrade: { scriptId: other, systemId: managerId } }))
        .toThrow("while an upgrade of the group is queued or running");
      getDb().update(upgradeBatches).set({ status: "cancelled" }).run();

      getDb().update(dashboardGroups).set({ postUpgradePendingAt: "2026-12-01 00:00:00" }).where(eq(dashboardGroups.id, groupId)).run();
      expect(() => setDashboardGroupScripts(groupId, { preUpgrade: pre, postUpgrade: { scriptId: other, systemId: managerId } }))
        .toThrow("Run it or dismiss the warning");
      expect(() => setDashboardGroupScripts(groupId, { preUpgrade: pre, postUpgrade: { scriptId: keep.scriptId, systemId: nodeIds[0] } }))
        .toThrow("Run it or dismiss the warning");
      // Keeping it, or removing it, is fine.
      expect(() => setDashboardGroupScripts(groupId, { preUpgrade: null, postUpgrade: keep })).not.toThrow();
      setDashboardGroupScripts(groupId, { preUpgrade: pre, postUpgrade: null });
      expect(groupRow(groupId)?.postUpgradePendingAt).toBeNull();
      expect(() => setDashboardGroupScripts(groupId, { preUpgrade: pre, postUpgrade: { scriptId: other, systemId: managerId } }))
        .not.toThrow();
    });

    test("a batch waits for an earlier batch that is still working on the same group", async () => {
      const { nodeIds } = seedCluster();
      let releaseFirst!: () => void;
      const firstBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const { events } = mockRuns();
      vi.mocked(updateService.applyUpgradeAll).mockImplementation(async (systemId) => {
        events.push(`upgrade:${systemId}`);
        if (systemId === nodeIds[0]) await firstBlocked;
        return { success: true, output: "" };
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      const running = runUpgradeBatches();
      try {
        await vi.waitFor(() => expect(events).toContain(`upgrade:${nodeIds[0]}`));
        await new Promise((resolve) => setTimeout(resolve, 20));

        // The second batch's pre script would otherwise take the group out of service
        // again, and the first batch's post script would bring it back mid-upgrade.
        expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`]);
      } finally {
        releaseFirst();
        await running;
      }

      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`, "post", "pre", `upgrade:${nodeIds[1]}`, "post"]);
    });

    test("batches of one group without group scripts still run side by side", async () => {
      const { nodeIds } = seedCluster({ pre: false, post: false });
      let releaseFirst!: () => void;
      const firstBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const started: number[] = [];
      vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
        started.push(systemId);
        if (systemId === nodeIds[0]) await firstBlocked;
        return { success: true, output: "" };
      });

      createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false });
      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      const running = runUpgradeBatches();
      try {
        await vi.waitFor(() => expect(started).toEqual([nodeIds[0], nodeIds[1]]));
      } finally {
        releaseFirst();
        await running;
      }
    });

    test("only the upgraded systems of the group are passed to its scripts", async () => {
      const { nodeIds } = seedCluster();
      const { scriptCalls } = mockRuns();

      createUpgradeBatch([{ systemId: nodeIds[1] }], { autoRun: false });
      await runUpgradeBatches();

      expect(scriptCalls.map((call) => call.systemNames)).toEqual([["db2-master"], ["db2-master"]]);
    });

    test("refuses a batch whose group script would run on a read-only system", () => {
      const { managerId, nodeIds } = seedCluster();
      getDb().update(systems).set({ readOnly: 1 }).where(eq(systems.id, managerId)).run();

      expect(() => createUpgradeBatch([{ systemId: nodeIds[0] }], { autoRun: false }))
        .toThrow("runs on Cluster manager, which is read-only");
      expect(getDb().select().from(upgradeBatches).all()).toEqual([]);
    });

    test("waiting group scripts do not mark their system as queued for an upgrade", () => {
      const { managerId, nodeIds } = seedCluster();

      createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });

      expect(getQueuedOrRunningOperation(managerId)).toBeNull();
      expect(getQueuedOrRunningOperation(nodeIds[0])).not.toBeNull();
    });

    test("after a restart, a batch whose upgrades finished still runs the post script", async () => {
      const { nodeIds } = seedCluster();
      const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      getDb().update(upgradeBatches).set({ status: "running" }).where(eq(upgradeBatches.id, batchId)).run();
      getDb().update(upgradeBatchItems)
        .set({ status: "success" })
        .where(and(eq(upgradeBatchItems.batchId, batchId), ne(upgradeBatchItems.kind, "group_post")))
        .run();
      const { events } = mockRuns();

      await runUpgradeBatches();

      expect(events).toEqual(["post"]);
      expect(itemsOf(batchId).find((item) => item.kind === "group_post")?.status).toBe("success");
    });

    test("after a restart, a sibling that was still upgrading is followed even though another node was lost", async () => {
      const { groupId, nodeIds } = seedCluster();
      // Both nodes upgrade at the same priority.
      getDb().update(systems).set({ updatePriority: 1 }).where(eq(systems.id, nodeIds[1])).run();
      const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      const itemOf = (systemId: number) => itemsOf(batchId).find((item) => item.systemId === systemId)!;
      // The state a restart leaves: db1-master was lost, db2-master still upgrades.
      getDb().update(upgradeBatches).set({ status: "running" }).where(eq(upgradeBatches.id, batchId)).run();
      getDb().update(upgradeBatchItems)
        .set({ status: "success" })
        .where(and(eq(upgradeBatchItems.batchId, batchId), eq(upgradeBatchItems.kind, "group_pre")))
        .run();
      getDb().update(upgradeBatchItems)
        .set({ status: "cancelled", upgradeStateUnknown: 1 })
        .where(eq(upgradeBatchItems.id, itemOf(nodeIds[0]).id))
        .run();
      getDb().update(upgradeBatchItems)
        .set({
          status: "running",
          historyId: 1,
          currentPkgManager: "apt",
          currentCommand: "apt-get upgrade",
          remotePid: 42,
          remoteLogFile: "/tmp/log",
          remoteExitFile: "/tmp/exit",
          remoteRoute: "route",
        })
        .where(eq(upgradeBatchItems.id, itemOf(nodeIds[1]).id))
        .run();
      getDb().update(dashboardGroups).set({
        upgradeUnknownSystems: JSON.stringify([
          { systemId: nodeIds[0], name: "db1-master", kind: "upgrade", itemId: itemOf(nodeIds[0]).id },
        ]),
      }).where(eq(dashboardGroups.id, groupId)).run();
      const { events } = mockRuns({
        upgrade: () => ({ success: false, cancelled: true, output: "host did not come back", stateUnknown: true }),
      });

      await runUpgradeBatches();

      // db2-master was followed, not abandoned, and its loss is recorded too.
      expect(events).toEqual([`upgrade:${nodeIds[1]}`]);
      expect(vi.mocked(updateService.applyUpgradeAll).mock.calls[0][1]?.resume).toMatchObject({ persistentInfo: { pid: 42, route: "route" } });
      expect(itemOf(nodeIds[1])).toMatchObject({ status: "cancelled", upgradeStateUnknown: 1, error: "host did not come back" });
      expect(itemsOf(batchId).find((item) => item.kind === "group_post")?.status).toBe("failed");
      // Confirming only db1-master cannot bring the group back.
      await expect(runPendingGroupPostUpgradeScript(groupId, { confirmedLostWork: [lostWorkKeys(groupId)[0]] }))
        .rejects.toThrow(UnconfirmedLostWorkError);
      expect(getUnconfirmedLostWork(groupId, []).map((entry) => entry.systemId)).toEqual(nodeIds);
    });

    test("after a restart, a group script that was running is followed instead of started again", async () => {
      const { nodeIds } = seedCluster();
      const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
      const progress = {
        steps: [{ label: "Run", command: "echo pre_upgrade" }],
        stepIndex: 0,
        persistentInfo: { pid: 7, logFile: "/tmp/log", exitFile: "/tmp/exit" },
      };
      getDb().update(upgradeBatches).set({ status: "running" }).where(eq(upgradeBatches.id, batchId)).run();
      getDb().update(upgradeBatchItems)
        .set({ status: "running", hookProgress: JSON.stringify(progress) })
        .where(and(eq(upgradeBatchItems.batchId, batchId), eq(upgradeBatchItems.kind, "group_pre")))
        .run();
      const { events, scriptCalls } = mockRuns();

      await runUpgradeBatches();

      expect(scriptCalls[0].resume).toEqual(progress);
      expect(scriptCalls[1].resume).toBeUndefined();
      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`, `upgrade:${nodeIds[1]}`, "post"]);
    });

    test("update schedules upgrade through a batch, so group scripts and priorities apply", async () => {
      const { nodeIds } = seedCluster();
      // Schedules include hidden systems, which Upgrade All does not offer.
      getDb().update(systems).set({ hidden: 1 }).where(eq(systems.id, nodeIds[1])).run();
      vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
      vi.spyOn(notificationService, "processScheduledResults").mockResolvedValue(undefined as never);
      vi.spyOn(notificationService, "processAppUpdateNotifications").mockResolvedValue(undefined as never);
      const { events } = mockRuns({
        upgrade: (systemId) => ({ success: systemId === nodeIds[0], output: "" }),
      });
      const id = scheduleService.createSchedule({
        name: "Nightly upgrade",
        type: "update",
        systemIds: nodeIds,
        config: { cron: "0 3 * * *" },
      });

      await schedulerTesting.runUpdateSchedule(scheduleService.getSchedule(id)!);

      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`, `upgrade:${nodeIds[1]}`, "post"]);
      expect(scheduleService.getSchedule(id)?.lastRunMessage).toBe("Checked 2 systems, upgraded 1, skipped 0, 1 failed");
    });

    test("an update schedule leaves out systems and groups without updates of its package managers", async () => {
      const { nodeIds } = seedCluster();
      getDb().insert(updateCache).values({
        systemId: nodeIds[0], pkgManager: "dockcheck", packageName: "radarr", newVersion: "2",
      }).run();
      getDb().update(updateCache).set({ pkgManager: "dockcheck" }).where(eq(updateCache.systemId, nodeIds[1])).run();
      vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
      const report = vi.spyOn(notificationService, "processScheduledResults").mockResolvedValue(undefined as never);
      vi.spyOn(notificationService, "processAppUpdateNotifications").mockResolvedValue(undefined as never);
      const { events } = mockRuns();
      const run = async (pkgManagers: string[]) => {
        events.length = 0;
        const id = scheduleService.createSchedule({
          name: "Nightly upgrade", type: "update", systemIds: nodeIds, config: { cron: "0 3 * * *", pkgManagers },
        });
        await schedulerTesting.runUpdateSchedule(scheduleService.getSchedule(id)!);
        return scheduleService.getSchedule(id);
      };

      expect(await run(["apt"])).toMatchObject({
        lastRunStatus: "success", lastRunMessage: "Checked 2 systems, upgraded 1, skipped 1",
      });
      expect(events).toEqual(["pre", `upgrade:${nodeIds[0]}`, "post"]);
      expect(updateService.applyUpgradeAll).toHaveBeenCalledWith(nodeIds[0], expect.objectContaining({ onlyPkgManagers: ["apt"] }));
      // The updates that are left for later are still reported.
      expect(report.mock.calls[0][0]).toMatchObject([{ updateCount: 2 }, { updateCount: 1 }]);

      // A package manager that is gone upgrades nothing.
      expect(await run(["removed-manager"])).toMatchObject({
        lastRunStatus: "success", lastRunMessage: "Checked 2 systems, upgraded 0, skipped 2",
      });
      expect(events).toEqual([]);
    });

    test("an update schedule fails without upgrades when its configuration cannot be read", async () => {
      const { nodeIds } = seedCluster();
      vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
      vi.spyOn(notificationService, "processScheduledResults").mockResolvedValue(undefined as never);
      vi.spyOn(notificationService, "processAppUpdateNotifications").mockResolvedValue(undefined as never);
      const { events } = mockRuns();
      const id = scheduleService.createSchedule({
        name: "Nightly upgrade", type: "update", systemIds: nodeIds, config: { cron: "0 3 * * *", pkgManagers: ["apt"] },
      });
      for (const config of ['{"cron":"0 3 * * *","pkgMana', '{"cron":"0 3 * * *","pkgManagers":"apt"}']) {
        getDb().update(schedules).set({ config, lastRunStatus: null }).where(eq(schedules.id, id)).run();
        await schedulerTesting.runUpdateSchedule(scheduleService.getSchedule(id)!);
        expect(events).toEqual([]);
        expect(scheduleService.getSchedule(id)).toMatchObject({
          lastRunStatus: "failed",
          lastRunMessage: "No system upgraded: the stored configuration cannot be read. Edit the schedule to correct it",
        });
      }
    });

    test("an update schedule reports a failed group script even when every upgrade succeeded", async () => {
      const { nodeIds } = seedCluster();
      vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
      vi.spyOn(notificationService, "processScheduledResults").mockResolvedValue(undefined as never);
      vi.spyOn(notificationService, "processAppUpdateNotifications").mockResolvedValue(undefined as never);
      mockRuns({
        script: (call) => call.phase === "group_post_upgrade"
          ? { status: "failed", message: "Group post-upgrade script failed", remoteStarted: true, exitCode: 1 }
          : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
      });
      const id = scheduleService.createSchedule({
        name: "Nightly upgrade",
        type: "update",
        systemIds: nodeIds,
        config: { cron: "0 3 * * *" },
      });

      await schedulerTesting.runUpdateSchedule(scheduleService.getSchedule(id)!);

      expect(scheduleService.getSchedule(id)).toMatchObject({
        lastRunStatus: "warning",
        lastRunMessage: "Checked 2 systems, upgraded 2, skipped 0, group scripts failed in 1 group",
      });
    });

    describe("on each system of the group", () => {
      /** The cluster, with both scripts set to run on each of the group's systems in the batch. */
      function seedEachSystemCluster(options: { pre?: "all" | "manager" | false; post?: "all" | "manager" | false } = {}) {
        const cluster = seedCluster();
        const db = getDb();
        // A member without updates is not in the batch, so the scripts leave it alone.
        const idle = db.insert(systems).values({
          name: "db3-replica",
          hostname: "db3.local",
          username: "root",
          pkgManager: "apt",
          detectedPkgManagers: '["apt"]',
          dashboardGroupId: cluster.groupId,
        }).returning({ id: systems.id }).get();
        const group = groupRow(cluster.groupId)!;
        const assign = (mode: "all" | "manager" | false | undefined, scriptId: string) =>
          mode === false
            ? null
            : mode === "manager"
              ? { scriptId, systemId: cluster.managerId }
              : { scriptId, allSystems: true as const };
        setDashboardGroupScripts(cluster.groupId, {
          preUpgrade: assign(options.pre ?? "all", group.preUpgradeScriptId!),
          postUpgrade: assign(options.post ?? "all", group.postUpgradeScriptId!),
        });
        return { ...cluster, idleId: idle.id };
      }

      const failOn = (systemId: number, phase: GroupScriptCall["phase"], exitCode: number | null = 1) =>
        (call: GroupScriptCall) => call.systemId === systemId && call.phase === phase
          ? { status: exitCode === null ? "cancelled" as const : "failed" as const, message: "failed", remoteStarted: true, exitCode }
          : { status: "success" as const, message: "done", remoteStarted: true, exitCode: 0 };

      test("stores the choice without a system", () => {
        const { groupId } = seedEachSystemCluster();

        expect(groupRow(groupId)).toMatchObject({
          preUpgradeSystemId: null,
          preUpgradeAllSystems: 1,
          postUpgradeSystemId: null,
          postUpgradeAllSystems: 1,
        });
      });

      test("runs the scripts at the same time on each of the group's systems that the batch upgrades", async () => {
        const { managerId, idleId, nodeIds } = seedEachSystemCluster();
        const events: string[] = [];
        const scriptCalls: GroupScriptCall[] = [];
        let releasePre!: () => void;
        const bothPreStarted = new Promise<void>((resolve) => {
          releasePre = resolve;
        });
        vi.spyOn(updateService, "applyUpgradeAll").mockImplementation(async (systemId) => {
          events.push(`upgrade:${systemId}`);
          return { success: true, output: "" };
        });
        vi.spyOn(updateService, "runGroupUpgradeScript").mockImplementation(async (systemId, call) => {
          const phase = call.phase === "group_pre_upgrade" ? "pre" : "post";
          events.push(`${phase}:${systemId}`);
          scriptCalls.push({ ...call, systemId });
          // Each pre-upgrade run waits for the other, so they must run at the same time.
          if (phase === "pre" && scriptCalls.filter((entry) => entry.phase === "group_pre_upgrade").length === 2) releasePre();
          if (phase === "pre") await bothPreStarted;
          return { status: "success", message: "done", remoteStarted: true, exitCode: 0 };
        });

        const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        await runUpgradeBatches();

        expect(events.slice(0, 2).sort()).toEqual([`pre:${nodeIds[0]}`, `pre:${nodeIds[1]}`].sort());
        expect(events.slice(2, 4)).toEqual([`upgrade:${nodeIds[0]}`, `upgrade:${nodeIds[1]}`]);
        expect(events.slice(4).sort()).toEqual([`post:${nodeIds[0]}`, `post:${nodeIds[1]}`].sort());
        const targets = scriptCalls.map((call) => call.systemId);
        expect(targets).not.toContain(managerId);
        expect(targets).not.toContain(idleId);
        // Every run gets the whole group's systems in the batch.
        expect(scriptCalls.every((call) => call.systemNames.join() === "db1-master,db2-master")).toBe(true);
        expect(scriptCalls.filter((call) => call.phase === "group_post_upgrade").every((call) => call.upgradeResult === "success"))
          .toBe(true);
        expect(itemsOf(batchId).every((item) => item.status === "success")).toBe(true);
      });

      test.each([
        ["all", "all", [0, 0]],
        ["all", "manager", [0, -1]],
        // Run once, the pre script took both systems out of service.
        ["manager", "all", [-1, 0, 1]],
        [false, "all", [0]],
      ] as const)("a system without updates left is spared (pre: %s, post: %s)", async (pre, post, hosts) => {
        const { managerId, nodeIds } = seedEachSystemCluster({ pre, post });
        const { events, scriptCalls } = mockRuns();
        const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        getDb().delete(updateCache).where(eq(updateCache.systemId, nodeIds[1])).run();

        await runUpgradeBatches();

        expect(scriptCalls.map((call) => call.systemId)).toEqual(hosts.map((index) => index < 0 ? managerId : nodeIds[index]));
        expect(events.filter((event) => event.startsWith("upgrade"))).toEqual([`upgrade:${nodeIds[0]}`]);
        expect(itemsOf(batchId).filter((item) => item.kind === "upgrade")).toMatchObject([
          { status: "success" },
          { status: "failed", error: "No apt updates are left to upgrade" },
        ]);
      });

      test("a pre run that fails on one system skips the upgrades and that system's post run only", async () => {
        const { groupId, nodeIds } = seedEachSystemCluster();
        const { scriptCalls } = mockRuns({ script: failOn(nodeIds[0], "group_pre_upgrade") });

        const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        await runUpgradeBatches();

        const items = itemsOf(batchId);
        expect(items.filter((item) => item.kind === "upgrade").map((item) => item.status)).toEqual(["cancelled", "cancelled"]);
        // The node whose pre-upgrade run passed is out of service, so it is brought back.
        expect(scriptCalls.filter((call) => call.phase === "group_post_upgrade").map((call) => call.systemId)).toEqual([nodeIds[1]]);
        const skipped = items.find((item) => item.kind === "group_post" && item.systemId === nodeIds[0]);
        expect(skipped).toMatchObject({ status: "cancelled" });
        expect(skipped?.error).toContain("pre-upgrade script did not succeed");
        expect(groupRow(groupId)?.postUpgradePendingAt).toBeNull();
      });

      test("a post script on one system runs when the pre script passed on some systems", async () => {
        const { managerId, nodeIds } = seedEachSystemCluster({ post: "manager" });
        const { scriptCalls } = mockRuns({ script: failOn(nodeIds[0], "group_pre_upgrade") });

        createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        await runUpgradeBatches();

        expect(scriptCalls.filter((call) => call.phase === "group_post_upgrade").map((call) => call.systemId)).toEqual([managerId]);
      });

      test("a post script on each system is skipped when a pre script on one system failed", async () => {
        const { managerId, nodeIds } = seedEachSystemCluster({ pre: "manager" });
        const { scriptCalls } = mockRuns({ script: failOn(managerId, "group_pre_upgrade") });

        const { batchId } = createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        await runUpgradeBatches();

        expect(scriptCalls.map((call) => call.phase)).toEqual(["group_pre_upgrade"]);
        expect(itemsOf(batchId).filter((item) => item.kind === "group_post").map((item) => item.status))
          .toEqual(["cancelled", "cancelled"]);
      });

      test("an interrupted pre run holds back every post run until the operator has checked it", async () => {
        const { groupId, nodeIds } = seedEachSystemCluster();
        let interrupt = true;
        const { scriptCalls } = mockRuns({
          script: (call) => failOn(interrupt ? nodeIds[0] : -1, "group_pre_upgrade", null)(call),
        });

        createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        await runUpgradeBatches();

        // The pre-upgrade run on db1-master may still be running, so neither node is brought back.
        expect(scriptCalls.filter((call) => call.phase === "group_post_upgrade")).toEqual([]);
        expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null"))
          .toEqual([{ systemId: nodeIds[0], name: "db1-master" }, { systemId: nodeIds[1], name: "db2-master" }]);

        interrupt = false;
        await expect(runPendingGroupPostUpgradeScript(groupId)).rejects.toThrow(UnconfirmedLostWorkError);
        await runPendingGroupPostUpgradeScript(groupId, { confirmedLostWork: lostWorkKeys(groupId) });

        expect(scriptCalls.filter((call) => call.phase === "group_post_upgrade").map((call) => call.systemId).sort())
          .toEqual([...nodeIds].sort());
        expect(groupRow(groupId)).toMatchObject({ postUpgradePendingAt: null, upgradeUnknownSystems: null });
      });

      test("a failed post run is owed to its system, and running it from the dashboard runs it there only", async () => {
        const { groupId, nodeIds } = seedEachSystemCluster();
        let postFails = true;
        const { scriptCalls } = mockRuns({
          script: (call) => postFails ? failOn(nodeIds[0], "group_post_upgrade")(call) : failOn(-1, "group_post_upgrade")(call),
        });

        createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        await runUpgradeBatches();
        expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null"))
          .toEqual([{ systemId: nodeIds[0], name: "db1-master" }]);
        // Owed to the system itself, so it cannot be deleted until then.
        expect(() => deleteSystem(nodeIds[0])).toThrow(SystemInUseError);

        postFails = false;
        scriptCalls.length = 0;
        const result = await runPendingGroupPostUpgradeScript(groupId);

        expect(result.success).toBe(true);
        expect(scriptCalls).toHaveLength(1);
        expect(scriptCalls[0]).toMatchObject({ systemId: nodeIds[0], systemNames: ["db1-master"], operation: "manual" });
        expect(groupRow(groupId)).toMatchObject({ postUpgradePendingAt: null, postUpgradePendingSystems: null });
      });

      test("a run from the dashboard clears only the systems where it passed", async () => {
        const { groupId, nodeIds } = seedEachSystemCluster();
        let failing = new Set(nodeIds);
        mockRuns({
          script: (call) => call.phase === "group_post_upgrade" && failing.has(call.systemId)
            ? { status: "failed", message: "Group post-upgrade script failed", remoteStarted: true, exitCode: 1 }
            : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
        });

        createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        await runUpgradeBatches();
        expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null")).toHaveLength(2);

        failing = new Set([nodeIds[1]]);
        const result = await runPendingGroupPostUpgradeScript(groupId);

        expect(result.success).toBe(false);
        expect(result.output).toContain("db2-master:");
        expect(groupRow(groupId)?.postUpgradePendingAt).not.toBeNull();
        expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null"))
          .toEqual([{ systemId: nodeIds[1], name: "db2-master" }]);
      });

      test("a run from the dashboard without recorded systems runs on the group's systems that are not read-only", async () => {
        const { groupId, idleId, nodeIds } = seedEachSystemCluster();
        getDb().update(systems).set({ readOnly: 1 }).where(eq(systems.id, nodeIds[1])).run();
        const { scriptCalls } = mockRuns();

        await runPendingGroupPostUpgradeScript(groupId);

        expect(scriptCalls.map((call) => call.systemId).sort()).toEqual([nodeIds[0], idleId].sort());
      });

      test("a run from the dashboard without recorded systems records the systems where it failed", async () => {
        const { groupId, idleId, nodeIds } = seedEachSystemCluster();
        let failing = new Set([nodeIds[0]]);
        const { scriptCalls } = mockRuns({
          script: (call) => failing.has(call.systemId)
            ? { status: "failed", message: "Group post-upgrade script failed", remoteStarted: true, exitCode: 1 }
            : { status: "success", message: "done", remoteStarted: true, exitCode: 0 },
        });

        const first = await runPendingGroupPostUpgradeScript(groupId);

        expect(first.success).toBe(false);
        expect(scriptCalls.map((call) => call.systemId).sort()).toEqual([...nodeIds, idleId].sort());
        expect(groupRow(groupId)?.postUpgradePendingAt).not.toBeNull();
        expect(JSON.parse(groupRow(groupId)?.postUpgradePendingSystems ?? "null"))
          .toEqual([{ systemId: nodeIds[0], name: "db1-master" }]);
        expect(() => deleteSystem(nodeIds[0])).toThrow(SystemInUseError);

        // The retry runs only where it failed, not again on the hosts that passed.
        failing = new Set();
        scriptCalls.length = 0;
        const retry = await runPendingGroupPostUpgradeScript(groupId);

        expect(retry.success).toBe(true);
        expect(scriptCalls.map((call) => call.systemId)).toEqual([nodeIds[0]]);
        expect(groupRow(groupId)).toMatchObject({ postUpgradePendingAt: null, postUpgradePendingSystems: null });
      });

      test("the post script cannot switch between one system and each system while it is pending", async () => {
        const { groupId, managerId, nodeIds } = seedEachSystemCluster();
        mockRuns({ script: failOn(nodeIds[0], "group_post_upgrade") });

        createUpgradeBatch(nodeIds.map((systemId) => ({ systemId })), { autoRun: false });
        await runUpgradeBatches();
        const { preUpgradeScriptId, postUpgradeScriptId } = groupRow(groupId)!;

        expect(() => setDashboardGroupScripts(groupId, {
          preUpgrade: { scriptId: preUpgradeScriptId!, allSystems: true },
          postUpgrade: { scriptId: postUpgradeScriptId!, systemId: managerId },
        })).toThrow("has not finished");
        // Keeping it as it is still works.
        setDashboardGroupScripts(groupId, {
          preUpgrade: null,
          postUpgrade: { scriptId: postUpgradeScriptId!, allSystems: true },
        });
        expect(groupRow(groupId)?.postUpgradePendingAt).not.toBeNull();
      });
    });
  });
});
