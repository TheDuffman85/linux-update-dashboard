import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { getDb } from "../db";
import { dashboardGroups, systems, updateHistory, upgradeBatchItems, upgradeBatches } from "../db/schema";
import { sanitizeCommand, sanitizeOutput } from "../utils/sanitize";
import { clipOutput } from "../utils/clip-output";
import * as systemService from "./system-service";
import * as updateService from "./update-service";
import type { DefaultUpgradeModeOverride, UpgradeHookProgress } from "./update-service";
import type { PersistentCommandInfo } from "../ssh/connection";
import { logger } from "../logger";

type BatchStatus = "queued" | "running" | "success" | "warning" | "failed" | "cancelled";
type ItemStatus = "queued" | "running" | "success" | "warning" | "failed" | "cancelled";

interface BatchItemInput {
  systemId: number;
  defaultUpgradeModeOverride?: DefaultUpgradeModeOverride;
}

function now(): string {
  return new Date().toISOString().replace("T", " ").replace("Z", "");
}

function terminalStatuses(): ItemStatus[] {
  return ["success", "warning", "failed", "cancelled"];
}

function isTerminal(status: string): boolean {
  return terminalStatuses().includes(status as ItemStatus);
}

function getActiveBatches() {
  return getDb()
    .select()
    .from(upgradeBatches)
    .where(sql`${upgradeBatches.status} IN ('queued', 'running')`)
    .orderBy(asc(upgradeBatches.createdAt), asc(upgradeBatches.id))
    .all();
}

function getSystemUpdateCounts(): Map<number, number> {
  return new Map(
    systemService
      .listVisibleSystemsWithUpdateCounts()
      .map((system) => [system.id, system.updateCount])
  );
}

function validateBatchItems(items: BatchItemInput[]): BatchItemInput[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("At least one system is required");
  }
  const seen = new Set<number>();
  const updateCounts = getSystemUpdateCounts();
  const normalized: BatchItemInput[] = [];
  for (const item of items) {
    if (!Number.isInteger(item.systemId) || item.systemId <= 0) {
      throw new Error("System IDs must be positive integers");
    }
    if (seen.has(item.systemId)) {
      throw new Error("System list contains duplicate IDs");
    }
    if (!updateCounts.has(item.systemId)) {
      throw new Error("System is not visible");
    }
    if ((updateCounts.get(item.systemId) ?? 0) <= 0) {
      throw new Error("Only systems with updates can be queued");
    }
    if (systemService.isSystemReadOnly(item.systemId)) {
      throw new Error(`System ${item.systemId} is read-only and cannot be upgraded`);
    }
    if (
      updateService.getActiveOperation(item.systemId) ||
      getQueuedOrRunningOperation(item.systemId)
    ) {
      throw new Error(
        `System ${item.systemId} already has an operation queued or running`,
      );
    }
    if (
      item.defaultUpgradeModeOverride !== undefined &&
      item.defaultUpgradeModeOverride !== "standard" &&
      item.defaultUpgradeModeOverride !== "aggressive"
    ) {
      throw new Error("defaultUpgradeModeOverride must be 'standard' or 'aggressive'");
    }
    seen.add(item.systemId);
    normalized.push({
      systemId: item.systemId,
      defaultUpgradeModeOverride: item.defaultUpgradeModeOverride,
    });
  }
  return normalized;
}

function insertQueuedHistory(input: {
  systemId: number;
  pkgManager: string;
  command: string | null;
  packageCount: number;
}): number {
  const inserted = getDb()
    .insert(updateHistory)
    .values({
      systemId: input.systemId,
      action: "upgrade_all",
      pkgManager: input.pkgManager,
      packageCount: input.packageCount,
      command: input.command ? sanitizeCommand(input.command) : null,
      status: "queued",
      startedAt: now(),
      completedAt: null,
    })
    .returning({ id: updateHistory.id })
    .get();
  updateService.pruneHistoryForSystem(input.systemId);
  return inserted.id;
}

export function createUpgradeBatch(items: BatchItemInput[], options?: { autoRun?: boolean }): { batchId: number } {
  const normalized = validateBatchItems(items);
  const db = getDb();
  const groupRows = db.select().from(dashboardGroups).all();
  const groupsById = new Map(groupRows.map((group) => [group.id, group]));
  const ungroupedUpdatePriority = systemService.getUngroupedDashboardGroupUpdatePriority();
  const systemsById = new Map(
    db
      .select()
      .from(systems)
      .where(inArray(systems.id, normalized.map((item) => item.systemId)))
      .all()
      .map((system) => [system.id, system])
  );
  const updateCounts = getSystemUpdateCounts();

  const batch = db
    .insert(upgradeBatches)
    .values({ status: "queued" })
    .returning({ id: upgradeBatches.id })
    .get();

  for (const item of normalized) {
    const system = systemsById.get(item.systemId);
    if (!system) continue;
    const group = system.dashboardGroupId ? groupsById.get(system.dashboardGroupId) : undefined;
    const groupId = group?.id ?? null;
    const snapshot = updateService.getUpgradeAllCommandSnapshot(item.systemId, {
      defaultUpgradeModeOverride: item.defaultUpgradeModeOverride,
    });
    const historyId = insertQueuedHistory({
      systemId: item.systemId,
      pkgManager: snapshot.pkgManager,
      command: snapshot.command,
      packageCount: updateCounts.get(item.systemId) ?? 0,
    });
    db.insert(upgradeBatchItems)
      .values({
        batchId: batch.id,
        systemId: item.systemId,
        groupId,
        // This legacy-named snapshot column now stores the explicit update
        // priority so equal-priority groups execute in parallel.
        groupSortOrder: group?.updatePriority ?? ungroupedUpdatePriority,
        // This legacy-named snapshot column stores the system's explicit
        // priority within its group. Equal priorities execute in parallel.
        systemSortOrder: system.updatePriority ?? 1,
        defaultUpgradeModeOverride: item.defaultUpgradeModeOverride ?? null,
        status: "queued",
        command: snapshot.command,
        pkgManager: snapshot.pkgManager,
        historyId,
      })
      .run();
  }

  if (options?.autoRun !== false) {
    void runUpgradeBatches();
  }
  return { batchId: batch.id };
}

function getNextGroupItems(batchId: number) {
  const db = getDb();
  const activeRows = db
    .select()
    .from(upgradeBatchItems)
    .where(
      and(
        eq(upgradeBatchItems.batchId, batchId),
        sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
      ),
    )
    .orderBy(
      asc(upgradeBatchItems.groupSortOrder),
      asc(upgradeBatchItems.systemSortOrder),
      asc(upgradeBatchItems.id),
    )
    .all();
  const first = activeRows[0];
  if (!first) return [];
  return activeRows.filter((row) => row.groupSortOrder === first.groupSortOrder);
}

async function runSystemsByPriority(
  items: ReturnType<typeof getNextGroupItems>,
): Promise<void> {
  const priorities = Array.from(
    new Set(items.map((item) => item.systemSortOrder)),
  ).sort((a, b) => a - b);

  for (const priority of priorities) {
    if (hasEarlierHookFailure(items[0], priority)) {
      // A node may still be out of its cluster, so taking the next one down
      // could cost the whole service. Later groups are independent.
      cancelQueuedItems(
        items.filter((item) => item.systemSortOrder >= priority),
        "Skipped because a pre- or post-upgrade script did not finish on a system with an earlier priority",
      );
      return;
    }
    await Promise.all(
      items
        .filter((item) => item.systemSortOrder === priority)
        .map((item) => runBatchItem(item.id)),
    );
  }
}

/**
 * Reads the database because a restart only reloads unfinished items, and the
 * failed item may have finished before it.
 */
function hasEarlierHookFailure(
  item: ReturnType<typeof getNextGroupItems>[number],
  priority: number,
): boolean {
  return !!getDb()
    .select({ id: upgradeBatchItems.id })
    .from(upgradeBatchItems)
    .where(
      and(
        eq(upgradeBatchItems.batchId, item.batchId),
        item.groupId === null ? isNull(upgradeBatchItems.groupId) : eq(upgradeBatchItems.groupId, item.groupId),
        eq(upgradeBatchItems.groupSortOrder, item.groupSortOrder),
        eq(upgradeBatchItems.hookFailed, 1),
        lt(upgradeBatchItems.systemSortOrder, priority),
      ),
    )
    .get();
}

function cancelQueuedItems(
  items: ReturnType<typeof getNextGroupItems>,
  reason: string,
): void {
  const db = getDb();
  for (const item of items) {
    if (item.historyId) updateService.finishPendingHistoryEntry(item.historyId, "cancelled", reason);
    db.update(upgradeBatchItems)
      .set({ status: "cancelled", error: reason, completedAt: now() })
      .where(eq(upgradeBatchItems.id, item.id))
      .run();
  }
}

async function runGroupPriorityWave(
  items: ReturnType<typeof getNextGroupItems>,
): Promise<void> {
  const itemsByGroup = new Map<number | null, typeof items>();
  for (const item of items) {
    const groupItems = itemsByGroup.get(item.groupId) ?? [];
    groupItems.push(item);
    itemsByGroup.set(item.groupId, groupItems);
  }

  // Groups sharing an outer priority progress independently. Within each
  // group, lower system priorities finish before its next priority begins.
  await Promise.all(
    Array.from(itemsByGroup.values()).map((groupItems) =>
      runSystemsByPriority(groupItems),
    ),
  );
}

async function runBatchItem(itemId: number): Promise<void> {
  const db = getDb();
  const item = db.select().from(upgradeBatchItems).where(eq(upgradeBatchItems.id, itemId)).get();
  if (!item || isTerminal(item.status)) return;

  const hookProgress: UpgradeHookProgress | undefined = item.hookProgress
    ? JSON.parse(item.hookProgress)
    : undefined;
  const startedAt = item.startedAt ?? now();

  // A post-upgrade script means the upgrade process recorded here has already ended.
  const resume =
    hookProgress?.phase !== "post_upgrade" &&
    item.status === "running" &&
    item.historyId &&
    item.currentPkgManager &&
    item.currentCommand &&
    item.remotePid &&
    item.remoteLogFile &&
    item.remoteExitFile
      ? {
          historyId: item.historyId,
          pkgManager: item.currentPkgManager,
          command: item.currentCommand,
          preUpgradeUpdateCount: item.preUpgradeUpdateCount ?? 0,
          persistentInfo: {
            pid: item.remotePid,
            logFile: item.remoteLogFile,
            exitFile: item.remoteExitFile,
            scriptFile: item.remoteScriptFile ?? undefined,
          } satisfies PersistentCommandInfo,
        }
      : undefined;

  try {
    const result = await updateService.applyUpgradeAll(item.systemId, {
      defaultUpgradeModeOverride:
        item.defaultUpgradeModeOverride === "standard" || item.defaultUpgradeModeOverride === "aggressive"
          ? item.defaultUpgradeModeOverride
          : undefined,
      queuedHistoryId: resume ? undefined : item.historyId ?? undefined,
      resume,
      // An upgrade that was already running means its pre-upgrade script is done.
      resumeHook: resume ? undefined : hookProgress,
      preUpgradeWarnings: resume && hookProgress?.phase === "pre_upgrade" ? hookProgress.warnings : undefined,
      onStepStarted: ({ historyId, pkgManager, command, preUpgradeUpdateCount }) => {
        db.update(upgradeBatchItems)
          .set({
            status: "running",
            historyId,
            currentPkgManager: pkgManager,
            currentCommand: command,
            preUpgradeUpdateCount,
            remotePid: null,
            remoteLogFile: null,
            remoteExitFile: null,
            remoteScriptFile: null,
            startedAt,
          })
          .where(eq(upgradeBatchItems.id, itemId))
          .run();
      },
      onPersistentInfo: ({ info }) => {
        db.update(upgradeBatchItems)
          .set({
            remotePid: info.pid,
            remoteLogFile: info.logFile,
            remoteExitFile: info.exitFile,
            remoteScriptFile: info.scriptFile ?? null,
          })
          .where(eq(upgradeBatchItems.id, itemId))
          .run();
      },
      onHookProgress: (progress) => {
        db.update(upgradeBatchItems)
          .set({ status: "running", startedAt, hookProgress: JSON.stringify(progress) })
          .where(eq(upgradeBatchItems.id, itemId))
          .run();
      },
    });

    const status: ItemStatus = result.cancelled
      ? "cancelled"
      : result.warning
        ? "warning"
        : result.success
          ? "success"
          : "failed";
    if (item.historyId && (status === "failed" || status === "cancelled")) {
      updateService.finishPendingHistoryEntry(item.historyId, status, result.output);
    }
    db.update(upgradeBatchItems)
      .set({
        status,
        error: result.success || result.warning ? null : clipOutput(sanitizeOutput(result.output), 2000),
        hookProgress: null,
        hookFailed: result.hookFailed ? 1 : 0,
        completedAt: now(),
      })
      .where(eq(upgradeBatchItems.id, itemId))
      .run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (item.historyId) updateService.finishPendingHistoryEntry(item.historyId, "failed", message);
    db.update(upgradeBatchItems)
      .set({
        status: "failed",
        error: clipOutput(sanitizeOutput(message), 2000),
        hookProgress: null,
        completedAt: now(),
      })
      .where(eq(upgradeBatchItems.id, itemId))
      .run();
  }
}

function summarizeBatch(batchId: number): BatchStatus {
  const rows = getDb()
    .select({ status: upgradeBatchItems.status })
    .from(upgradeBatchItems)
    .where(eq(upgradeBatchItems.batchId, batchId))
    .all();
  if (rows.some((row) => row.status === "queued" || row.status === "running")) return "running";
  if (rows.some((row) => row.status === "failed")) return "failed";
  if (rows.some((row) => row.status === "warning")) return "warning";
  if (rows.some((row) => row.status === "cancelled")) return "cancelled";
  return "success";
}

const activeBatchRunners = new Map<number, Promise<void>>();

async function runUpgradeBatch(batchId: number): Promise<void> {
  const batch = getDb()
    .select()
    .from(upgradeBatches)
    .where(
      and(
        eq(upgradeBatches.id, batchId),
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
      ),
    )
    .get();
  if (!batch) return;

  if (batch.status === "queued") {
    getDb().update(upgradeBatches)
      .set({ status: "running", startedAt: batch.startedAt ?? now() })
      .where(eq(upgradeBatches.id, batch.id))
      .run();
  }

  while (true) {
    const groupItems = getNextGroupItems(batch.id);
    if (groupItems.length === 0) break;
    await runGroupPriorityWave(groupItems);
  }

  const status = summarizeBatch(batch.id);
  getDb().update(upgradeBatches)
    .set({ status, completedAt: now() })
    .where(eq(upgradeBatches.id, batch.id))
    .run();
}

function ensureUpgradeBatchRunner(batchId: number): Promise<void> {
  const existing = activeBatchRunners.get(batchId);
  if (existing) return existing;

  const runner = runUpgradeBatch(batchId)
    .catch((error) => {
      logger.error("Upgrade batch runner failed", {
        batchId,
        error: String(error),
      });
    })
    .finally(() => {
      activeBatchRunners.delete(batchId);
    });
  activeBatchRunners.set(batchId, runner);
  return runner;
}

export async function runUpgradeBatches(): Promise<void> {
  try {
    await Promise.all(
      getActiveBatches().map((batch) => ensureUpgradeBatchRunner(batch.id)),
    );
  } catch (error) {
    logger.error("Upgrade batch runner failed", { error: String(error) });
  }
}

export function resumeUpgradeBatches(): void {
  const db = getDb();
  db.update(upgradeBatches)
    .set({ status: "running" })
    .where(eq(upgradeBatches.status, "queued"))
    .run();
  void runUpgradeBatches();
}

export function getQueuedOrRunningOperation(systemId: number): { type: "upgrade_all"; startedAt: string; phase: "queued" } | null {
  const item = getDb()
    .select({
      status: upgradeBatchItems.status,
      createdAt: upgradeBatchItems.createdAt,
      startedAt: upgradeBatchItems.startedAt,
    })
    .from(upgradeBatchItems)
    .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
    .where(
      and(
        eq(upgradeBatchItems.systemId, systemId),
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
        sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
      ),
    )
    .orderBy(desc(upgradeBatchItems.id))
    .get();
  if (!item) return null;
  return {
    type: "upgrade_all",
    startedAt: item.startedAt ?? item.createdAt,
    phase: "queued",
  };
}
