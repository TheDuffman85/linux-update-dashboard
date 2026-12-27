import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { getDb } from "../db";
import { dashboardGroups, systems, updateHistory, upgradeBatchItems, upgradeBatches } from "../db/schema";
import { sanitizeCommand } from "../utils/sanitize";
import { clipOutput } from "../utils/clip-output";
import * as systemService from "./system-service";
import * as updateService from "./update-service";
import { getReservation, getReservedSystemIds, waitForReservationEnd, type ActiveOperation } from "./active-operation-store";
import type {
  DefaultUpgradeModeOverride,
  ExcludedPackage,
  GroupUpgradeScriptProgress,
  GroupUpgradeScriptPhase,
  UpgradeAllOperation,
  UpgradeHookProgress,
} from "./update-service";
import { getScriptById } from "./script-service";
import * as hiddenUpdateService from "./hidden-update-service";
import type { PersistentCommandInfo } from "../ssh/connection";
import { logger } from "../logger";
import { getManagerCount } from "../../shared/manager-counts";
import { cleanSystemOutput } from "./output-masking";
import { withHeldSystemSecrets } from "./secret-registry";

type BatchStatus = "queued" | "running" | "success" | "warning" | "failed" | "cancelled";
type ItemStatus = "queued" | "running" | "success" | "warning" | "failed" | "cancelled";

interface BatchItemInput {
  systemId: number;
  defaultUpgradeModeOverride?: DefaultUpgradeModeOverride;
  /** Available updates of the system that this run leaves out. */
  excludedPackages?: ExcludedPackage[];
  /** Upgrades only the packages of these managers. */
  pkgManagers?: string[];
}

interface CreateUpgradeBatchOptions {
  autoRun?: boolean;
  /**
   * A schedule upgrades the systems in its scope, hidden ones included, and its
   * upgrades wait for any other operation on a system instead of being refused.
   */
  scheduled?: boolean;
  /** What to run on every system of the batch. Defaults to a normal upgrade. */
  operation?: UpgradeAllOperation;
}

// System priorities run from 0 to 99, so these sort before and after all of them.
const GROUP_PRE_PRIORITY = -1;
const GROUP_POST_PRIORITY = 1000;
const GROUP_NOTHING_LEFT_REASON = "Skipped because no updates are left to upgrade";
const GROUP_PRE_FAILED_REASON = "Skipped because the group's pre-upgrade script did not succeed";
// While an earlier batch still works on a group, a later one waits this long between checks.
const GROUP_BATCH_WAIT_MS = 5000;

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

function getSystemUpdateCounts(systemIds: number[], scheduled: boolean): Map<number, number> {
  if (scheduled) {
    const existing = new Set(
      getDb()
        .select({ id: systems.id })
        .from(systems)
        .where(inArray(systems.id, systemIds))
        .all()
        .map((row) => row.id),
    );
    const summaries = hiddenUpdateService.getVisibleUpdateSummaries(Array.from(existing));
    return new Map(Array.from(existing, (id) => [id, summaries.get(id)?.updateCount ?? 0]));
  }
  return new Map(
    systemService
      .listVisibleSystemsWithUpdateCounts()
      .map((system) => [system.id, system.updateCount])
  );
}

/** How many updates an item covers, without those it leaves out one by one. */
function countItemUpdates({ systemId, pkgManagers }: BatchItemInput, updateCounts: Map<number, number>): number {
  return pkgManagers ? countVisibleUpdates(systemId, pkgManagers) : updateCounts.get(systemId) ?? 0;
}

/** How many visible updates a system has, of the given package managers or of all. */
export function countVisibleUpdates(systemId: number, pkgManagers?: string[]): number {
  const summary = hiddenUpdateService.getVisibleUpdateSummaries([systemId]).get(systemId);
  if (!pkgManagers) return summary?.updateCount ?? 0;
  return Array.from(new Set(pkgManagers))
    .reduce((sum, manager) => sum + getManagerCount(summary?.updateCountsByManager, manager), 0);
}

function getItemPkgManagers(
  item: Pick<typeof upgradeBatchItems.$inferSelect, "onlyPkgManager" | "onlyPkgManagers">,
): string[] | undefined {
  if (item.onlyPkgManagers) return JSON.parse(item.onlyPkgManagers) as string[];
  return item.onlyPkgManager ? [item.onlyPkgManager] : undefined;
}

/** What an upgrade was queued to do, however long it had to wait since. */
function getItemSelection(item: BatchItemRow) {
  return {
    defaultUpgradeModeOverride:
      item.defaultUpgradeModeOverride === "standard" || item.defaultUpgradeModeOverride === "aggressive"
        ? item.defaultUpgradeModeOverride as DefaultUpgradeModeOverride
        : undefined,
    excludedPackages: item.excludedPackages ? JSON.parse(item.excludedPackages) as ExcludedPackage[] : undefined,
    onlyPkgManagers: getItemPkgManagers(item),
    // Batches queued before this was stored only name the managers they had a command for.
    queuedPkgManagers: item.queuedPkgManagers
      ? JSON.parse(item.queuedPkgManagers) as string[]
      : item.pkgManager === "system" ? undefined : item.pkgManager.split(","),
  };
}

function validateBatchItems(
  items: BatchItemInput[],
  scheduled: boolean,
  operation: UpgradeAllOperation,
): BatchItemInput[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("At least one system is required");
  }
  const seen = new Set<number>();
  const updateCounts = getSystemUpdateCounts(
    items.map((item) => item.systemId).filter((id) => Number.isInteger(id) && id > 0),
    scheduled,
  );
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
      scheduled
        ? getQueuedUpgrade(item.systemId)
        : updateService.getActiveOperation(item.systemId) ?? getQueuedOrRunningOperation(item.systemId)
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
    if (item.pkgManagers && countItemUpdates(item, updateCounts) === 0) {
      const name = systemService.getSystem(item.systemId)?.name ?? `System ${item.systemId}`;
      throw new Error(`${name}: no ${item.pkgManagers.join(", ")} updates are left to upgrade`);
    }
    updateService.validateExcludedPackages(item.systemId, { ...item, onlyPkgManagers: item.pkgManagers, operation });
    seen.add(item.systemId);
    normalized.push({
      systemId: item.systemId,
      defaultUpgradeModeOverride: item.defaultUpgradeModeOverride,
      excludedPackages: item.excludedPackages?.length ? item.excludedPackages : undefined,
      pkgManagers: item.pkgManagers,
    });
  }
  return normalized;
}

function insertQueuedHistory(input: {
  systemId: number;
  operation: UpgradeAllOperation;
  pkgManager: string;
  command: string | null;
  packageCount: number;
}): number {
  const inserted = getDb()
    .insert(updateHistory)
    .values({
      systemId: input.systemId,
      action: input.operation,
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

type DashboardGroupRow = typeof dashboardGroups.$inferSelect;

interface GroupScriptPlan {
  kind: "group_pre" | "group_post";
  scriptId: string;
  /** The system it runs on, or null when it runs on each of the group's systems in the batch. */
  systemId: number | null;
}

/** The group's scripts, checked so a batch fails up front instead of halfway through. */
function planGroupScripts(group: DashboardGroupRow): GroupScriptPlan[] {
  const plans: GroupScriptPlan[] = [];
  for (const [kind, phase, label] of [
    ["group_pre", "pre", "pre-upgrade"],
    ["group_post", "post", "post-upgrade"],
  ] as const) {
    const target = systemService.getDashboardGroupScript(group, phase);
    if (!target) continue;
    if (!getScriptById(target.scriptId)) {
      throw new Error(`The ${label} script of group ${group.name} no longer exists`);
    }
    if (target.allSystems) {
      // It runs on the group's systems in the batch, which are checked as upgrades.
      plans.push({ kind, scriptId: target.scriptId, systemId: null });
      continue;
    }
    const host = systemService.getSystem(target.systemId);
    if (!host) throw new Error(`The system for the ${label} script of group ${group.name} was not found`);
    if (systemService.isSystemReadOnly(host as { readOnly?: number | null })) {
      throw new Error(
        `The ${label} script of group ${group.name} runs on ${host.name}, which is read-only`,
      );
    }
    plans.push({ kind, scriptId: target.scriptId, systemId: target.systemId });
  }
  return plans;
}

export function createUpgradeBatch(items: BatchItemInput[], options?: CreateUpgradeBatchOptions): { batchId: number } {
  const operation = options?.operation ?? "upgrade_all";
  const normalized = validateBatchItems(items, options?.scheduled === true, operation);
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
  const updateCounts = getSystemUpdateCounts(normalized.map((item) => item.systemId), options?.scheduled === true);

  const groupScriptPlans = new Map<number, GroupScriptPlan[]>();
  for (const item of normalized) {
    const groupId = systemsById.get(item.systemId)?.dashboardGroupId;
    const group = groupId ? groupsById.get(groupId) : undefined;
    if (group && !groupScriptPlans.has(group.id)) groupScriptPlans.set(group.id, planGroupScripts(group));
  }

  // All or nothing: a system whose scripts cannot be resolved refuses the batch, and must
  // not leave the systems before it queued.
  const batchId = db.transaction(() => {
    const batch = db
      .insert(upgradeBatches)
      .values({ status: "queued", operation })
      .returning({ id: upgradeBatches.id })
      .get();

    for (const item of normalized) {
      const system = systemsById.get(item.systemId);
      if (!system) continue;
      const group = system.dashboardGroupId ? groupsById.get(system.dashboardGroupId) : undefined;
      const groupId = group?.id ?? null;
      const snapshot = updateService.getUpgradeAllCommandSnapshot(item.systemId, {
        operation,
        defaultUpgradeModeOverride: item.defaultUpgradeModeOverride,
        excludedPackages: item.excludedPackages,
        onlyPkgManagers: item.pkgManagers,
      });
      const historyId = insertQueuedHistory({
        systemId: item.systemId,
        operation,
        pkgManager: snapshot.pkgManager,
        command: snapshot.command,
        packageCount: countItemUpdates(item, updateCounts),
      });
      db.insert(upgradeBatchItems)
        .values({
          batchId: batch.id,
          systemId: item.systemId,
          systemName: system.name,
          groupId,
          // This legacy-named snapshot column now stores the explicit update
          // priority so equal-priority groups execute in parallel.
          groupSortOrder: group?.updatePriority ?? ungroupedUpdatePriority,
          // This legacy-named snapshot column stores the system's explicit
          // priority within its group. Equal priorities execute in parallel.
          systemSortOrder: system.updatePriority ?? 1,
          defaultUpgradeModeOverride: item.defaultUpgradeModeOverride ?? null,
          excludedPackages: item.excludedPackages ? JSON.stringify(item.excludedPackages) : null,
          onlyPkgManagers: item.pkgManagers ? JSON.stringify(item.pkgManagers) : null,
          queuedPkgManagers: JSON.stringify(snapshot.pkgManagers),
          status: "queued",
          command: snapshot.command,
          pkgManager: snapshot.pkgManager,
          historyId,
        })
        .run();
    }

    for (const [groupId, plans] of groupScriptPlans) {
      const group = groupsById.get(groupId)!;
      const memberIds = normalized
        .map((item) => item.systemId)
        .filter((systemId) => systemsById.get(systemId)?.dashboardGroupId === groupId);
      for (const plan of plans) {
        // A script for all systems runs once on each of the group's systems in the batch.
        for (const systemId of plan.systemId === null ? memberIds : [plan.systemId]) {
          db.insert(upgradeBatchItems)
            .values({
              batchId: batch.id,
              systemId,
              kind: plan.kind,
              scriptId: plan.scriptId,
              allSystems: plan.systemId === null ? 1 : 0,
              groupId,
              groupSortOrder: group.updatePriority,
              systemSortOrder: plan.kind === "group_pre" ? GROUP_PRE_PRIORITY : GROUP_POST_PRIORITY,
              status: "queued",
              pkgManager: "system",
            })
            .run();
        }
      }
    }

    return batch.id;
  });

  if (options?.autoRun !== false) {
    void runUpgradeBatches();
  }
  return { batchId };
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

/** True when the batch runs, or ran, a group script for the group. */
function batchUsesGroupScripts(batchId: number, groupId: number): boolean {
  return !!getDb()
    .select({ id: upgradeBatchItems.id })
    .from(upgradeBatchItems)
    .where(
      and(
        eq(upgradeBatchItems.batchId, batchId),
        eq(upgradeBatchItems.groupId, groupId),
        sql`${upgradeBatchItems.kind} IN ('group_pre', 'group_post')`,
      ),
    )
    .get();
}

/**
 * An earlier batch that still has work for the group, when either batch runs the
 * group's scripts. Otherwise one batch's post-upgrade script could bring the group
 * back into service while the other still upgrades it. Batches only ever wait for
 * earlier ones, so they cannot wait for each other.
 */
function findEarlierGroupBatch(batchId: number, groupId: number): number | null {
  const earlier = getDb()
    .selectDistinct({ batchId: upgradeBatchItems.batchId })
    .from(upgradeBatchItems)
    .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
    .where(
      and(
        eq(upgradeBatchItems.groupId, groupId),
        lt(upgradeBatchItems.batchId, batchId),
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
        sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
      ),
    )
    .orderBy(asc(upgradeBatchItems.batchId))
    .all();
  if (earlier.length === 0) return null;
  const ownScripts = batchUsesGroupScripts(batchId, groupId);
  return earlier.find((row) => ownScripts || batchUsesGroupScripts(row.batchId, groupId))?.batchId ?? null;
}

/** Resolves once the batch has finished, or after a while to check whether the wait is over. */
async function waitForBatchToAdvance(batchId: number): Promise<void> {
  // It may finish the work someone waits for long before the rest of its work.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    ensureUpgradeBatchRunner(batchId),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, GROUP_BATCH_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Tells whether a reboot of the systems could disturb an upgrade or a group script: on one of
 * them, in their groups, Ungrouped included, or on a system that is reached through one of them.
 */
function createRebootConflictCheck(rebootIds: number[]) {
  const rebooted = new Set(rebootIds);
  const groupIds = new Set(
    rebootIds.map((id) => systemService.getSystem(id)).filter((system) => !!system).map((system) => system.dashboardGroupId),
  );
  return ({ groupId, systemId }: { groupId: number | null; systemId: number }): boolean =>
    rebooted.has(systemId) ||
    groupIds.has(groupId) ||
    systemService.getProxyJumpChain(systemService.getSystem(systemId) ?? null).some((hop) => rebooted.has(hop.id));
}

/** A batch that still has work a reboot of the systems could disturb. */
function findBatchDisturbedByReboot(systemIds: number[]): number | null {
  const active = getDb()
    .select({ batchId: upgradeBatchItems.batchId, groupId: upgradeBatchItems.groupId, systemId: upgradeBatchItems.systemId })
    .from(upgradeBatchItems)
    .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
    .where(
      and(
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
        sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
      ),
    )
    .orderBy(asc(upgradeBatchItems.batchId))
    .all();
  if (active.length === 0) return null;
  return active.find(createRebootConflictCheck(systemIds))?.batchId ?? null;
}

/** True while a bulk reboot holds a system whose restart could disturb upgrades of the systems. */
function isUpgradeDisturbedByReboot(systemIds: number[]): boolean {
  const rebootIds = getReservedSystemIds();
  if (rebootIds.length === 0) return false;
  const work = systemIds.flatMap((systemId) => {
    const groupId = systemService.getSystem(systemId)?.dashboardGroupId ?? null;
    const group = groupId === null ? null : systemService.getDashboardGroup(groupId);
    // The group's scripts can run on a system of another group.
    const scriptHosts = group
      ? (["pre", "post"] as const).flatMap((phase) => systemService.getDashboardGroupScript(group, phase)?.systemId ?? [])
      : [];
    return [systemId, ...scriptHosts].map((id) => ({ groupId, systemId: id }));
  });
  return work.some(createRebootConflictCheck(rebootIds));
}

/**
 * Waits until no bulk reboot holds a system whose restart could disturb upgrades of the systems.
 * Call it before the batch is created, never from within one: reboots wait for batches, so the
 * two would wait for each other. Returns whether it had to wait.
 */
export async function waitForRebootsBeforeUpgrade(systemIds: number[]): Promise<boolean> {
  let waited = false;
  while (isUpgradeDisturbedByReboot(systemIds)) {
    if (!waited) logger.info("Scheduled upgrade waits for a bulk reboot", { systemIds });
    waited = true;
    await waitForReservationEnd();
  }
  return waited;
}

/**
 * Waits until no batch has work left that a reboot of the systems could disturb. A batch never
 * waits for reboots once it is created, so the two cannot wait for each other. Returns whether it had to wait.
 */
export async function waitForBatchesBeforeReboot(systemIds: number[]): Promise<boolean> {
  let waited = false;
  for (let batchId = findBatchDisturbedByReboot(systemIds); batchId !== null; batchId = findBatchDisturbedByReboot(systemIds)) {
    if (!waited) logger.info("Scheduled reboot waits for an upgrade batch", { batchId, systemIds });
    waited = true;
    await waitForBatchToAdvance(batchId);
  }
  return waited;
}

/**
 * Waits until no earlier batch works on the group, so the group is never upgraded
 * and brought back into service at the same time. A post-upgrade script run from
 * the dashboard is a batch too, so this also waits for it, across restarts.
 */
async function waitForEarlierGroupWork(batchId: number, groupId: number | null): Promise<void> {
  if (groupId === null) return;
  let logged = false;
  for (let earlier = findEarlierGroupBatch(batchId, groupId); earlier !== null; earlier = findEarlierGroupBatch(batchId, groupId)) {
    if (!logged) {
      logger.info("Upgrade batch waits for an earlier batch of the same group", { batchId, groupId, earlierBatchId: earlier });
      logged = true;
    }
    await waitForBatchToAdvance(earlier);
  }
}

/** True once any of the group's work in this batch has left the queue. */
function groupWorkStarted(item: ReturnType<typeof getNextGroupItems>[number]): boolean {
  return !!getDb()
    .select({ id: upgradeBatchItems.id })
    .from(upgradeBatchItems)
    .where(
      and(
        eq(upgradeBatchItems.batchId, item.batchId),
        item.groupId === null ? isNull(upgradeBatchItems.groupId) : eq(upgradeBatchItems.groupId, item.groupId),
        eq(upgradeBatchItems.groupSortOrder, item.groupSortOrder),
        sql`${upgradeBatchItems.status} <> 'queued'`,
      ),
    )
    .get();
}

/** Why a queued upgrade would upgrade nothing now, or null if it would. */
function explainNothingLeft(item: BatchItemRow): string | null {
  try {
    return updateService.explainNothingToUpgrade(item.systemId, getBatchOperation(item.batchId), getItemSelection(item));
  } catch {
    // Such as a script that cannot be resolved: the upgrade itself reports it.
    return null;
  }
}

/**
 * Ends the queued upgrades of a group that have nothing left to upgrade, before its scripts
 * take anything out of service for them, and returns the work that is left. A script that
 * runs on each system is skipped on those, and all scripts are if no upgrade is left. Only
 * for a group none of whose work has started: after that, its post-upgrade script is owed.
 */
function dropWorkWithoutUpdates(items: BatchItemRow[]): BatchItemRow[] {
  const upgrades = items.filter((item) => item.kind === "upgrade");
  const idle = new Set<number>();
  for (const item of upgrades) {
    const reason = explainNothingLeft(item);
    if (!reason) continue;
    endQueuedItems([item], "failed", reason);
    idle.add(item.systemId);
  }
  if (idle.size === 0) return items;
  // Run once for the whole group, it also takes these systems out of service.
  const sharedPre = idle.size < upgrades.length && items.some((item) => item.kind === "group_pre" && item.allSystems !== 1);
  const isSkipped = (item: BatchItemRow) =>
    idle.size === upgrades.length ||
    (item.allSystems === 1 && idle.has(item.systemId) && (item.kind === "group_pre" || !sharedPre));
  const scripts = items.filter((item) => item.kind !== "upgrade");
  cancelQueuedItems(scripts.filter(isSkipped), GROUP_NOTHING_LEFT_REASON);
  return items.filter((item) => item.kind === "upgrade" ? !idle.has(item.systemId) : !isSkipped(item));
}

function describeLostWork(groupId: number): string | null {
  const lost = systemService.getDashboardGroupUpgradeUnknownSystems(groupId);
  if (lost.length === 0) return null;
  // A system can hold several lost runs, one for each retry.
  return Array.from(new Set(
    lost.map((entry) => entry.kind === "script" ? `a group script on ${entry.name}` : `the upgrade of ${entry.name}`),
  )).join(", ");
}

async function runSystemsByPriority(
  items: ReturnType<typeof getNextGroupItems>,
): Promise<void> {
  if (items.length === 0) return;
  await waitForEarlierGroupWork(items[0].batchId, items[0].groupId);
  const groupId = items[0].groupId;
  // Group scripts take the group out of service and bring it back, so they wait
  // until the operator has checked any work the dashboard lost track of. A run of
  // the post-upgrade script from the dashboard is that check.
  const holdApplies = groupId !== null &&
    items.some((item) => item.kind !== "upgrade") &&
    !items.some((item) => item.scriptScope);
  if (holdApplies && !groupWorkStarted(items[0])) {
    const lost = describeLostWork(groupId);
    if (lost) {
      cancelQueuedItems(
        items,
        `Skipped because the dashboard lost track of ${lost}, which may still be running. Check that it has ended, then run the group's post-upgrade script or dismiss the warning on the dashboard.`,
      );
      return;
    }
    items = dropWorkWithoutUpdates(items);
  }
  const priorities = Array.from(
    new Set(items.map((item) => item.systemSortOrder)),
  ).sort((a, b) => a - b);
  // The group's post-upgrade script restores what its pre-upgrade script changed,
  // so it runs whatever happened to the upgrades in between.
  const postItems = items.filter((item) => item.kind === "group_post");

  for (const priority of priorities) {
    const lostSoFar = holdApplies ? describeLostWork(groupId) : null;
    if (lostSoFar && items.some((item) => item.systemSortOrder >= priority && item.kind === "upgrade")) {
      // A node may still be upgrading, so taking the next one down could cost the
      // whole service. The post-upgrade script then records that it is still owed.
      await holdBackRemainingWork(
        items,
        priority,
        `Skipped because the dashboard lost track of ${lostSoFar}, which may still be running`,
      );
      await runGroupPostItems(postItems);
      return;
    }
    if (hasEarlierHookFailure(items[0], priority)) {
      // A node may still be out of its cluster, so taking the next one down
      // could cost the whole service. Later groups are independent.
      await holdBackRemainingWork(
        items,
        priority,
        "Skipped because a pre- or post-upgrade script did not finish on a system with an earlier priority",
      );
      await runGroupPostItems(postItems);
      return;
    }
    const atPriority = items.filter((item) => item.systemSortOrder === priority);
    const upgrades = atPriority.filter((item) => item.kind !== "group_post");
    if (upgrades.length > 0) await Promise.all(upgrades.map((item) => runBatchItem(item.id)));
    if (upgrades.length < atPriority.length) await runGroupPostItems(postItems);
  }
}

/**
 * Stops the group's work from `priority` on, except its post-upgrade script. Only
 * queued work is skipped: work that was already running when the dashboard
 * restarted is followed to its end, so its outcome, or its loss, is recorded
 * before the post-upgrade script may bring the group back.
 */
async function holdBackRemainingWork(
  items: ReturnType<typeof getNextGroupItems>,
  priority: number,
  reason: string,
): Promise<void> {
  const remaining = items.filter((item) => item.systemSortOrder >= priority && item.kind !== "group_post");
  cancelQueuedItems(remaining.filter((item) => item.status === "queued"), reason);
  const running = remaining.filter((item) => item.status !== "queued");
  if (running.length > 0) await Promise.all(running.map((item) => runBatchItem(item.id)));
}

async function runGroupPostItems(items: ReturnType<typeof getNextGroupItems>): Promise<void> {
  // A script for all systems runs on each of them at once, just like its pre-upgrade runs.
  await Promise.all(items.map(async (item) => {
    // Only items still queued or running: one run already for this wave.
    const current = getDb().select().from(upgradeBatchItems).where(eq(upgradeBatchItems.id, item.id)).get();
    if (!current || isTerminal(current.status)) return;
    if (groupPreScriptBlocksPost(current)) {
      // A failed pre-upgrade script undoes its own work, as on a single system.
      cancelQueuedItems([current], GROUP_PRE_FAILED_REASON);
      return;
    }
    await runBatchItem(item.id);
  }));
}

/**
 * True when the group's pre-upgrade script in this batch took nothing out of service
 * that this post-upgrade run must bring back. When both run on each system, that is
 * the pre-upgrade run on the same system. Otherwise the post-upgrade script restores
 * the whole group, so it is skipped only when no pre-upgrade run succeeded.
 */
function groupPreScriptBlocksPost(item: ReturnType<typeof getNextGroupItems>[number]): boolean {
  const pre = getDb()
    .select({ status: upgradeBatchItems.status, systemId: upgradeBatchItems.systemId, allSystems: upgradeBatchItems.allSystems })
    .from(upgradeBatchItems)
    .where(
      and(
        eq(upgradeBatchItems.batchId, item.batchId),
        eq(upgradeBatchItems.kind, "group_pre"),
        item.groupId === null ? isNull(upgradeBatchItems.groupId) : eq(upgradeBatchItems.groupId, item.groupId),
        eq(upgradeBatchItems.groupSortOrder, item.groupSortOrder),
      ),
    )
    .all();
  const relevant = item.allSystems === 1 && pre.some((run) => run.allSystems === 1)
    ? pre.filter((run) => run.systemId === item.systemId)
    : pre;
  return relevant.length > 0 && !relevant.some((run) => run.status === "success" || run.status === "warning");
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
  endQueuedItems(items, "cancelled", reason);
}

function endQueuedItems(items: BatchItemRow[], status: "failed" | "cancelled", reason: string): void {
  const db = getDb();
  for (const item of items) {
    if (item.historyId) updateService.finishPendingHistoryEntry(item.historyId, status, reason);
    // One that ended since `items` was read keeps its result.
    db.update(upgradeBatchItems)
      .set({ status, error: reason, completedAt: now() })
      .where(and(eq(upgradeBatchItems.id, item.id), sql`${upgradeBatchItems.status} IN ('queued', 'running')`))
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

function getBatchOperation(batchId: number): UpgradeAllOperation {
  const batch = getDb()
    .select({ operation: upgradeBatches.operation })
    .from(upgradeBatches)
    .where(eq(upgradeBatches.id, batchId))
    .get();
  return batch?.operation === "full_upgrade_all" ? "full_upgrade_all" : "upgrade_all";
}

async function runBatchItem(itemId: number): Promise<void> {
  const db = getDb();
  const item = db.select().from(upgradeBatchItems).where(eq(upgradeBatchItems.id, itemId)).get();
  if (!item || isTerminal(item.status)) return;
  // The item's error is stored after the operation ended, and is masked with
  // the password the operation sent, even if the credentials changed meanwhile.
  await withHeldSystemSecrets([item.systemId], () => runHeldBatchItem(item));
}

async function runHeldBatchItem(item: BatchItemRow): Promise<void> {
  const db = getDb();
  const itemId = item.id;
  if (item.kind === "group_pre" || item.kind === "group_post") {
    await runGroupScriptItem(item);
    return;
  }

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
            route: item.remoteRoute ?? undefined,
          } satisfies PersistentCommandInfo,
          progress: item.upgradeProgress
            ? (JSON.parse(item.upgradeProgress) as updateService.UpgradeProgress)
            : undefined,
        }
      : undefined;

  try {
    const applyUpgrade = getBatchOperation(item.batchId) === "full_upgrade_all"
      ? updateService.applyFullUpgradeAll
      : updateService.applyUpgradeAll;
    const result = await applyUpgrade(item.systemId, {
      ...getItemSelection(item),
      queuedHistoryId: resume ? undefined : item.historyId ?? undefined,
      resume,
      // An upgrade that was already running means its pre-upgrade script is done.
      resumeHook: resume ? undefined : hookProgress,
      preUpgradeWarnings: resume && hookProgress?.phase === "pre_upgrade" ? hookProgress.warnings : undefined,
      onStepStarted: ({ historyId, pkgManager, command, preUpgradeUpdateCount, progress }) => {
        db.update(upgradeBatchItems)
          .set({
            status: "running",
            historyId,
            currentPkgManager: pkgManager,
            currentCommand: command,
            preUpgradeUpdateCount,
            upgradeProgress: JSON.stringify(progress),
            remotePid: null,
            remoteLogFile: null,
            remoteExitFile: null,
            remoteScriptFile: null,
            remoteRoute: null,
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
            remoteRoute: info.route ?? null,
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
        error: result.success || result.warning ? null : clipOutput(cleanSystemOutput(item.systemId, result.output), 2000),
        hookProgress: null,
        upgradeProgress: null,
        hookFailed: result.hookFailed ? 1 : 0,
        upgradeStateUnknown: result.stateUnknown ? 1 : 0,
        completedAt: now(),
      })
      .where(eq(upgradeBatchItems.id, itemId))
      .run();
    if (result.stateUnknown && item.groupId) {
      // Recorded on the group right away, whether or not it has a post-upgrade
      // script now, so one added later cannot run while this upgrade may continue.
      const name = item.systemName ?? systemService.getSystem(item.systemId)?.name ?? `#${item.systemId}`;
      systemService.addDashboardGroupUpgradeUnknownSystems(item.groupId, [{ systemId: item.systemId, name, kind: "upgrade", itemId }]);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (item.historyId) updateService.finishPendingHistoryEntry(item.historyId, "failed", message);
    db.update(upgradeBatchItems)
      .set({
        status: "failed",
        error: clipOutput(cleanSystemOutput(item.systemId, message), 2000),
        hookProgress: null,
        upgradeProgress: null,
        completedAt: now(),
      })
      .where(eq(upgradeBatchItems.id, itemId))
      .run();
  }
}

type BatchItemRow = typeof upgradeBatchItems.$inferSelect;

/** The upgrades of the item's group in the same batch. */
function getGroupUpgradeItems(item: BatchItemRow) {
  return getDb()
    .select({
      systemId: upgradeBatchItems.systemId,
      status: upgradeBatchItems.status,
      // The name the batch started with: the group's scripts must all get the same one.
      name: sql<string>`COALESCE(${upgradeBatchItems.systemName}, ${systems.name})`,
      stateUnknown: upgradeBatchItems.upgradeStateUnknown,
    })
    .from(upgradeBatchItems)
    .innerJoin(systems, eq(upgradeBatchItems.systemId, systems.id))
    .where(
      and(
        eq(upgradeBatchItems.batchId, item.batchId),
        eq(upgradeBatchItems.kind, "upgrade"),
        item.groupId === null ? isNull(upgradeBatchItems.groupId) : eq(upgradeBatchItems.groupId, item.groupId),
        eq(upgradeBatchItems.groupSortOrder, item.groupSortOrder),
      ),
    )
    .orderBy(asc(upgradeBatchItems.systemSortOrder), asc(upgradeBatchItems.id))
    .all();
}

/** The queued upgrades that a group's pre-upgrade script runs for: on each system, only its own. */
function getUpgradesOfPreScript(item: BatchItemRow): BatchItemRow[] {
  return getDb().select().from(upgradeBatchItems).where(and(
    eq(upgradeBatchItems.batchId, item.batchId),
    eq(upgradeBatchItems.kind, "upgrade"),
    eq(upgradeBatchItems.status, "queued"),
    item.groupId === null ? isNull(upgradeBatchItems.groupId) : eq(upgradeBatchItems.groupId, item.groupId),
    eq(upgradeBatchItems.groupSortOrder, item.groupSortOrder),
    item.allSystems === 1 ? eq(upgradeBatchItems.systemId, item.systemId) : undefined,
  )).all();
}

interface GroupScriptScope {
  operation: string;
  systemNames: string[];
}

function parseScriptScope(value: string | null): GroupScriptScope | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<GroupScriptScope>;
    return {
      operation: typeof parsed.operation === "string" ? parsed.operation : "manual",
      systemNames: Array.isArray(parsed.systemNames)
        ? parsed.systemNames.filter((name): name is string => typeof name === "string")
        : [],
    };
  } catch {
    return { operation: "manual", systemNames: [] };
  }
}

/** LUDASH_UPGRADE_RESULT for a group: its worst upgrade result. */
function summarizeGroupUpgrades(statuses: string[]): string {
  if (statuses.length === 0) return "unknown";
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("cancelled")) return "cancelled";
  if (statuses.includes("warning")) return "warning";
  return statuses.every((status) => status === "success") ? "success" : "unknown";
}

async function runGroupScriptItem(item: BatchItemRow): Promise<void> {
  const db = getDb();
  const phase: GroupUpgradeScriptPhase = item.kind === "group_pre" ? "group_pre_upgrade" : "group_post_upgrade";
  const group = item.groupId ? systemService.getDashboardGroup(item.groupId) : null;
  if (!group) {
    // Without its group the item cannot tell its systems from Ungrouped ones, so
    // the script would reach systems that never belonged to the group.
    cancelQueuedItems([item], "Skipped because the group was deleted");
    return;
  }
  const groupName = group.name;
  const progress = item.hookProgress
    ? (JSON.parse(item.hookProgress) as GroupUpgradeScriptProgress)
    : undefined;
  // A script that started before a restart is followed instead of started again.
  const resume = item.status === "running" && progress ? progress : undefined;
  // A run from the dashboard carries its own systems; a batch run takes them from the batch.
  const scope = parseScriptScope(item.scriptScope);
  const members = scope ? [] : getGroupUpgradeItems(item);
  const memberNames = scope ? scope.systemNames : members.map((member) => member.name);
  // A run on each system brings back only its own system, so only that one is owed
  // the post-upgrade script when it fails.
  const ownMember = (): systemService.PostUpgradePendingSystem[] => {
    const member = members.find((entry) => entry.systemId === item.systemId);
    return [{
      systemId: item.systemId,
      name: member?.name ?? systemService.getSystem(item.systemId)?.name ?? `#${item.systemId}`,
    }];
  };
  const pendingMembers = item.allSystems === 1
    ? ownMember()
    : members.map((member) => ({ systemId: member.systemId, name: member.name }));
  const startedAt = item.startedAt ?? now();

  // Work the dashboard lost track of, in this or an earlier batch, may still be
  // running, so the group must not be brought back yet. Only the operator can tell
  // that it has ended, by running the script from the dashboard or dismissing the
  // warning: another upgrade of the host finishing proves nothing, since it may use
  // another package manager.
  const lostWork = phase === "group_post_upgrade" && !resume && !scope ? describeLostWork(group.id) : null;
  if (lostWork) {
    db.update(upgradeBatchItems)
      .set({
        status: "failed",
        error: `Group post-upgrade script did not run: the dashboard lost track of ${lostWork}, which may still be running. Run it from the dashboard once that has ended.`,
        hookProgress: null,
        hookFailed: 1,
        startedAt,
        completedAt: now(),
      })
      .where(eq(upgradeBatchItems.id, item.id))
      .run();
    systemService.setDashboardGroupPostUpgradePending(group.id, true, pendingMembers);
    return;
  }

  db.update(upgradeBatchItems)
    .set({ status: "running", startedAt })
    .where(eq(upgradeBatchItems.id, item.id))
    .run();

  let status: ItemStatus;
  let error: string | null = null;
  let endStateKnown = true;
  // The updates can also go while a pre-upgrade script waits for its host.
  let nothingLeft = false;
  const refuseStart = () => {
    const upgrades = getUpgradesOfPreScript(item);
    nothingLeft = upgrades.length > 0 && upgrades.every((upgrade) => explainNothingLeft(upgrade) !== null);
    return nothingLeft ? GROUP_NOTHING_LEFT_REASON : null;
  };
  try {
    const result = await updateService.runGroupUpgradeScript(item.systemId, {
      refuseStart: phase === "group_pre_upgrade" ? refuseStart : undefined,
      phase,
      scriptId: item.scriptId ?? "",
      groupName,
      systemNames: memberNames,
      operation: scope?.operation ?? getBatchOperation(item.batchId),
      upgradeResult: phase !== "group_post_upgrade"
        ? undefined
        : scope
          ? "unknown"
          : summarizeGroupUpgrades(members.map((member) => member.status)),
      resume,
      onProgress: (next) => {
        // Stored to resume after a restart: its warnings can quote output.
        const stored = next.warnings
          ? { ...next, warnings: next.warnings.map((warning) => cleanSystemOutput(item.systemId, warning)) }
          : next;
        db.update(upgradeBatchItems)
          .set({ hookProgress: JSON.stringify(stored) })
          .where(eq(upgradeBatchItems.id, item.id))
          .run();
      },
    });
    status = result.status;
    if (status !== "success") error = clipOutput(cleanSystemOutput(item.systemId, result.message), 2000);
    // A non-zero exit is a deliberate veto, so only an interrupted run may have
    // left the host halfway.
    endStateKnown = !result.remoteStarted || (result.exitCode !== null && result.exitCode >= 0);
  } catch (caught) {
    status = "failed";
    error = clipOutput(cleanSystemOutput(item.systemId, caught instanceof Error ? caught.message : String(caught)), 2000);
    endStateKnown = false;
  }

  if (nothingLeft) {
    // Without the script, these must not run either if updates are found again.
    for (const upgrade of getUpgradesOfPreScript(item)) {
      endQueuedItems([upgrade], "failed", explainNothingLeft(upgrade) ?? GROUP_NOTHING_LEFT_REASON);
    }
    db.update(upgradeBatchItems).set({ hookProgress: null }).where(eq(upgradeBatchItems.id, item.id)).run();
    cancelQueuedItems([item], GROUP_NOTHING_LEFT_REASON);
    return;
  }

  const passed = status === "success" || status === "warning";
  db.update(upgradeBatchItems)
    .set({
      status,
      error,
      hookProgress: null,
      // Holds back the group's upgrades, just like a failed script on a system.
      hookFailed: passed ? 0 : 1,
      completedAt: now(),
    })
    .where(eq(upgradeBatchItems.id, item.id))
    .run();

  if (!passed && !endStateKnown) {
    // The script may still be running on its host, so the group waits for the
    // operator just as it does for a lost upgrade.
    const host = systemService.getSystem(item.systemId)?.name ?? `#${item.systemId}`;
    systemService.addDashboardGroupUpgradeUnknownSystems(group.id, [{ systemId: item.systemId, name: host, kind: "script", itemId: item.id }]);
  }
  if (scope) {
    if (item.allSystems === 1) {
      const owed = systemService.getDashboardGroupPostUpgradePendingSystems(group.id)
        .filter((entry) => entry.systemId === item.systemId);
      if (passed) {
        // A run on one system brought back that system, under every name it is owed by.
        if (owed.length > 0) systemService.setDashboardGroupPostUpgradePending(group.id, false, owed);
      } else if (owed.length === 0) {
        // A run over the group's members, because none were recorded, still owes the
        // script to each system where it failed: the next retry then runs there only,
        // and the system cannot be deleted until then.
        systemService.setDashboardGroupPostUpgradePending(group.id, true, ownMember());
      }
    }
    // Run from the dashboard once the operator checked the lost work had ended, so
    // once every run of it passed, that clears the whole warning, including that work.
    if (passed && allScopedRunsPassed(item)) systemService.setDashboardGroupPostUpgradePending(group.id, false);
    return;
  }
  // The pending script covers the systems of the batches that still need it.
  const post = systemService.getDashboardGroupScript(group, "post");
  if (phase === "group_post_upgrade") {
    systemService.setDashboardGroupPostUpgradePending(group.id, !passed, pendingMembers);
  } else if (!passed && !endStateKnown && post) {
    // The pre-upgrade script may have stopped halfway, so its post-upgrade script
    // is offered from the dashboard: on this system alone when both run on each
    // system, otherwise for all of the batch's systems.
    systemService.setDashboardGroupPostUpgradePending(
      group.id,
      true,
      post.allSystems && item.allSystems === 1
        ? pendingMembers
        : members.map((member) => ({ systemId: member.systemId, name: member.name })),
    );
  }
}

/** True once every run of the item's dashboard batch for its group has passed. */
function allScopedRunsPassed(item: BatchItemRow): boolean {
  return getDb()
    .select({ status: upgradeBatchItems.status })
    .from(upgradeBatchItems)
    .where(
      and(
        eq(upgradeBatchItems.batchId, item.batchId),
        eq(upgradeBatchItems.kind, "group_post"),
        item.groupId === null ? isNull(upgradeBatchItems.groupId) : eq(upgradeBatchItems.groupId, item.groupId),
      ),
    )
    .all()
    .every((run) => run.status === "success" || run.status === "warning");
}

/** True while a batch still has work queued or running for the group. */
export function isGroupUpgradeActive(groupId: number): boolean {
  return !!getDb()
    .select({ id: upgradeBatchItems.id })
    .from(upgradeBatchItems)
    .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
    .where(
      and(
        eq(upgradeBatchItems.groupId, groupId),
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
        sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
      ),
    )
    .get();
}

/** Raised when the dashboard asks to run the script without having confirmed all lost work. */
export class UnconfirmedLostWorkError extends Error {
  constructor(public readonly entries: Array<systemService.UpgradeUnknownSystem & { key: string }>) {
    super(
      `Check that the work the dashboard lost track of has ended first: ${Array.from(new Set(entries.map((entry) => entry.name))).join(", ")}`,
    );
    this.name = "UnconfirmedLostWorkError";
  }
}

/** Lost work on the group that the operator has not confirmed as ended. */
export function getUnconfirmedLostWork(
  groupId: number,
  confirmedKeys: string[],
): Array<systemService.UpgradeUnknownSystem & { key: string }> {
  const confirmed = new Set(confirmedKeys);
  return systemService.getDashboardGroupUpgradeUnknownSystems(groupId)
    .map((entry) => ({ ...entry, key: systemService.upgradeUnknownKey(entry) }))
    .filter((entry) => !confirmed.has(entry.key));
}

/**
 * The systems a run of the group's post-upgrade script from the dashboard runs on:
 * its system, or when it runs on each system, the systems it is still owed to. When
 * none are recorded, the group's systems that are not read-only, as a batch would.
 */
export function getGroupPostUpgradeTargets(groupId: number): number[] {
  const group = systemService.getDashboardGroup(groupId);
  const post = group ? systemService.getDashboardGroupScript(group, "post") : null;
  if (!post) return [];
  if (!post.allSystems) return [post.systemId];
  const owed = Array.from(new Set(
    systemService.getDashboardGroupPostUpgradePendingSystems(groupId)
      .map((entry) => entry.systemId)
      .filter((systemId) => systemId > 0 && !!systemService.getSystem(systemId)),
  ));
  if (owed.length > 0) return owed;
  return getDb()
    .select({ id: systems.id, readOnly: systems.readOnly })
    .from(systems)
    .where(eq(systems.dashboardGroupId, groupId))
    .orderBy(asc(systems.dashboardOrder), asc(systems.name), asc(systems.id))
    .all()
    .filter((row) => !systemService.isSystemReadOnly(row as { readOnly?: number | null }))
    .map((row) => row.id);
}

/**
 * Runs the group's post-upgrade script again from the dashboard, for example after
 * it failed in a batch. Refused while a batch still has work for the group, and
 * until the operator has confirmed every piece of lost work, by key, as ended:
 * a page that was loaded before more work was lost cannot bring the group back.
 */
export async function runPendingGroupPostUpgradeScript(
  groupId: number,
  options: { confirmedLostWork?: string[] } = {},
): Promise<{
  success: boolean;
  warning?: boolean;
  cancelled?: boolean;
  output: string;
}> {
  const group = systemService.getDashboardGroup(groupId);
  if (!group) throw new Error("Dashboard group not found");
  const post = systemService.getDashboardGroupScript(group, "post");
  if (!post) throw new Error("This group has no post-upgrade script");
  if (isGroupUpgradeActive(groupId)) throw new Error("An upgrade of this group is still queued or running");
  const unconfirmed = getUnconfirmedLostWork(groupId, options.confirmedLostWork ?? []);
  if (unconfirmed.length > 0) throw new UnconfirmedLostWorkError(unconfirmed);
  const targets = getGroupPostUpgradeTargets(groupId);
  if (targets.length === 0) throw new Error("This group has no system to run its post-upgrade script on");

  // Only the systems of the batches that left it pending, so a retry does not reach
  // group members those batches never took out of service.
  const pendingNames = systemService.getDashboardGroupPostUpgradePendingSystems(groupId).map((entry) => entry.name);
  const memberNames = pendingNames.length > 0
    ? pendingNames
    : getDb()
      .select({ name: systems.name })
      .from(systems)
      .where(eq(systems.dashboardGroupId, groupId))
      .orderBy(asc(systems.dashboardOrder), asc(systems.name), asc(systems.id))
      .all()
      .map((row) => row.name);
  // It runs as a batch of its own, created before the first await, so it is saved:
  // it resumes after a dashboard restart, and later batches of the group wait for it.
  const db = getDb();
  const batch = db.insert(upgradeBatches).values({ status: "queued" }).returning({ id: upgradeBatches.id }).get();
  const itemIds = targets.map((systemId) =>
    db.insert(upgradeBatchItems)
      .values({
        batchId: batch.id,
        systemId,
        kind: "group_post",
        scriptId: post.scriptId,
        allSystems: post.allSystems ? 1 : 0,
        scriptScope: JSON.stringify({ operation: "manual", systemNames: memberNames } satisfies GroupScriptScope),
        groupId,
        groupSortOrder: group.updatePriority,
        systemSortOrder: GROUP_POST_PRIORITY,
        status: "queued",
        pkgManager: "system",
      })
      .returning({ id: upgradeBatchItems.id })
      .get().id);
  await waitForUpgradeBatch(batch.id);

  const finished = db.select().from(upgradeBatchItems).where(inArray(upgradeBatchItems.id, itemIds)).all();
  const statuses = itemIds.map((id) => finished.find((row) => row.id === id)?.status ?? "failed");
  const status = statuses.includes("failed")
    ? "failed"
    : statuses.includes("cancelled")
      ? "cancelled"
      : statuses.includes("warning")
        ? "warning"
        : "success";
  const errors = finished.filter((row) => row.error).map((row) => {
    if (finished.length === 1) return row.error!;
    const host = systemService.getSystem(row.systemId)?.name ?? `#${row.systemId}`;
    return `${host}: ${row.error}`;
  });
  return {
    success: status === "success" || status === "warning",
    output: errors.length > 0
      ? errors.join("\n")
      : status === "success" ? "Group post-upgrade script finished" : "Group post-upgrade script did not finish",
    ...(status === "warning" ? { warning: true } : {}),
    ...(status === "cancelled" ? { cancelled: true } : {}),
  };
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

  let previousWave = "";
  while (true) {
    const groupItems = getNextGroupItems(batch.id);
    if (groupItems.length === 0) break;
    const wave = groupItems.map((item) => `${item.id}:${item.status}`).join(",");
    if (wave === previousWave) {
      // A wave must finish its items. Stop instead of retrying them forever.
      logger.error("Upgrade batch made no progress", { batchId: batch.id });
      cancelQueuedItems(groupItems, "Skipped because the batch could not run this item");
      continue;
    }
    previousWave = wave;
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

/** Runs the batch, or joins its runner, and resolves once the batch has finished. */
export function waitForUpgradeBatch(batchId: number): Promise<void> {
  return ensureUpgradeBatchRunner(batchId);
}

/** Final status of each upgrade in the batch, by system. */
export function getUpgradeBatchResults(batchId: number): Array<{ systemId: number; status: string }> {
  return getDb()
    .select({ systemId: upgradeBatchItems.systemId, status: upgradeBatchItems.status })
    .from(upgradeBatchItems)
    .where(and(eq(upgradeBatchItems.batchId, batchId), eq(upgradeBatchItems.kind, "upgrade")))
    .orderBy(asc(upgradeBatchItems.id))
    .all();
}

/**
 * Counts submitted system upgrades, excluding the group's pre- and post-upgrade scripts,
 * and lists them with when the batch started and when its last upgrade ended. The end is
 * the last upgrade's, not the batch's: the batch stays open for the group's post-upgrade
 * scripts, which these counts leave out.
 */
export function getUpgradeBatchProgress(batchId: number) {
  const db = getDb();
  const items = db
    .select({
      systemId: upgradeBatchItems.systemId,
      name: systems.name,
      status: upgradeBatchItems.status,
      completedAt: upgradeBatchItems.completedAt,
    })
    .from(upgradeBatchItems)
    .innerJoin(systems, eq(systems.id, upgradeBatchItems.systemId))
    .where(and(eq(upgradeBatchItems.batchId, batchId), eq(upgradeBatchItems.kind, "upgrade")))
    .orderBy(asc(upgradeBatchItems.id))
    .all();
  if (!items.length) return null;
  const batch = db
    .select({ createdAt: upgradeBatches.createdAt, startedAt: upgradeBatches.startedAt, completedAt: upgradeBatches.completedAt })
    .from(upgradeBatches)
    .where(eq(upgradeBatches.id, batchId))
    .get();
  const finished = items.filter((item) => isTerminal(item.status)).length;
  const lastCompletedAt = items.reduce<string | null>(
    (latest, item) => item.completedAt && (!latest || item.completedAt > latest) ? item.completedAt : latest,
    null,
  );
  return {
    total: items.length,
    finished,
    failed: items.filter((item) => item.status === "failed").length,
    startedAt: batch?.startedAt ?? batch?.createdAt ?? null,
    completedAt: finished === items.length ? lastCompletedAt ?? batch?.completedAt ?? null : null,
    systems: items.map((item) => ({ id: item.systemId, name: item.name, status: item.status })),
  };
}

/** Final status of each group script in the batch. */
export function getUpgradeBatchGroupScriptResults(
  batchId: number,
): Array<{ groupId: number | null; kind: string; status: string }> {
  return getDb()
    .select({ groupId: upgradeBatchItems.groupId, kind: upgradeBatchItems.kind, status: upgradeBatchItems.status })
    .from(upgradeBatchItems)
    .where(
      and(
        eq(upgradeBatchItems.batchId, batchId),
        sql`${upgradeBatchItems.kind} IN ('group_pre', 'group_post')`,
      ),
    )
    .orderBy(asc(upgradeBatchItems.id))
    .all();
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

/** Work accepted for the system: its upgrade in a batch, or a reboot that waits for its turn. */
export function getQueuedOrRunningOperation(systemId: number): ActiveOperation | null {
  return getQueuedUpgrade(systemId) ?? getReservation(systemId);
}

/** The system's upgrade in a batch that has not finished yet. */
export function getQueuedUpgrade(systemId: number): ActiveOperation | null {
  const item = getDb()
    .select({
      status: upgradeBatchItems.status,
      createdAt: upgradeBatchItems.createdAt,
      startedAt: upgradeBatchItems.startedAt,
      operation: upgradeBatches.operation,
    })
    .from(upgradeBatchItems)
    .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
    .where(
      and(
        eq(upgradeBatchItems.systemId, systemId),
        // A group script's target only waits for its turn; the script itself
        // shows as the system's active operation while it runs.
        eq(upgradeBatchItems.kind, "upgrade"),
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
        sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
      ),
    )
    .orderBy(desc(upgradeBatchItems.id))
    .get();
  if (!item) return null;
  return {
    type: item.operation === "full_upgrade_all" ? "full_upgrade_all" : "upgrade_all",
    startedAt: item.startedAt ?? item.createdAt,
    phase: "queued",
  };
}
