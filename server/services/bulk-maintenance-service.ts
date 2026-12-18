import { getReservation, reserveSystem, waitForReservationEnd } from "./active-operation-store";
import { logger } from "../logger";
import * as systemService from "./system-service";
import * as updateService from "./update-service";
import * as upgradeBatchService from "./upgrade-batch-service";

export type BulkMaintenanceStatus = "success" | "warning" | "failed" | "cancelled";

export interface BulkMaintenanceResult {
  systemId: number;
  status: BulkMaintenanceStatus;
  output: string;
}

async function runOnSystem(
  systemId: number,
  action: () => Promise<Omit<BulkMaintenanceResult, "systemId">>,
): Promise<BulkMaintenanceResult> {
  try {
    return { systemId, ...(await action()) };
  } catch (error) {
    logger.error("Bulk maintenance failed on a system", { systemId, error: String(error) });
    return { systemId, status: "failed", output: error instanceof Error ? error.message : String(error) };
  }
}

function failedResult(systemId: number, output: string): BulkMaintenanceResult {
  return { systemId, status: "failed", output };
}

/** Work is never queued behind an operation that got to a system first. */
function isBusy(systemId: number): boolean {
  return !!(updateService.getActiveOperation(systemId) ?? upgradeBatchService.getQueuedOrRunningOperation(systemId));
}

const SELECTED_TARGET_CHANGED_MESSAGE =
  "Left out: the connection settings of the system or its jump host changed after it was selected";

/** The `getConnectionKey` of each system from when it was selected, by system ID. */
export type ConnectionKeys = ReadonlyMap<number, string>;

/** True when the system is now another machine than the selected one. Without keys, nothing is compared. */
function isOtherMachine(systemId: number, connectionKeys: ConnectionKeys | undefined): boolean {
  if (!connectionKeys) return false;
  const system = systemService.getSystem(systemId);
  return !system || systemService.getConnectionKey(system) !== connectionKeys.get(systemId);
}

/** Removes unused packages on all of the systems at once. */
export function autoremoveSystems(
  systemIds: number[],
  { connectionKeys }: { connectionKeys?: ConnectionKeys } = {},
): Promise<BulkMaintenanceResult[]> {
  return Promise.all(systemIds.map((id) => {
    if (isOtherMachine(id, connectionKeys)) return failedResult(id, SELECTED_TARGET_CHANGED_MESSAGE);
    if (isBusy(id)) return failedResult(id, updateService.SYSTEM_BUSY_MESSAGE);
    return runOnSystem(id, async () => {
      const result = await updateService.applyAutoremove(id);
      return {
        status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
        output: result.output,
      };
    });
  }));
}

/** A server can take minutes to start, as physical ones test their hardware first. */
const REBOOT_WAIT = { intervalMs: 10_000, timeoutMs: 10 * 60_000 };

const REBOOT_NOT_BACK_MESSAGE = "The reboot command was sent, but the system did not come back online in time";

/** Where a system comes in the run, as for Upgrade All. Lower priorities come first. */
export interface RebootPlanEntry {
  id: number;
  /** Null for Ungrouped. */
  groupId: number | null;
  groupPriority: number;
  /** Its priority within the group. */
  priority: number;
  /** The hosts it is reached through. */
  jumpHosts: number[];
}

/** The systems of a run that are not finished yet. */
export interface RebootProgress {
  pending: RebootPlanEntry[];
  /** Connecting to it, or sending its reboot command. */
  sending: RebootPlanEntry[];
  /** Got its reboot command and is not back yet. */
  restarting: RebootPlanEntry[];
}

/** True when the priorities put `entry` in a later step than `other`. */
function comesAfter(entry: RebootPlanEntry, other: RebootPlanEntry): boolean {
  if (entry.groupPriority !== other.groupPriority) return entry.groupPriority > other.groupPriority;
  return entry.groupId === other.groupId && entry.priority > other.priority;
}

function isBehind(entry: RebootPlanEntry, host: RebootPlanEntry): boolean {
  return entry.id !== host.id && entry.jumpHosts.includes(host.id);
}

/**
 * The systems to reboot now. The group and system priorities work as for Upgrade All: a step
 * starts once the one before it is finished, and groups with the same priority do not wait for
 * each other. A jump host also stays up while a system behind it is sent its reboot command,
 * and systems behind it wait until it is back.
 */
export function getNextReboots({ pending, sending, restarting }: RebootProgress): RebootPlanEntry[] {
  const unfinished = [...pending, ...sending, ...restarting];
  const due = pending.filter((entry) => !unfinished.some((other) => comesAfter(entry, other)));
  const ready = due.filter((entry) =>
    ![...due, ...sending].some((other) => isBehind(other, entry)) &&
    ![...sending, ...restarting].some((other) => isBehind(entry, other)));
  // With nothing left to wait for, hosts that jump through each other hold back one another.
  return ready.length > 0 || sending.length + restarting.length > 0 ? ready : due;
}

/** A bulk reboot that is not finished. */
interface RebootRun {
  progress: RebootProgress;
  /** Ends a pending system without a reboot. */
  leaveOut: (entry: RebootPlanEntry, output: string) => void;
}

/** Every bulk reboot in progress, from the dashboard, the API and schedules. */
const rebootRuns = new Set<RebootRun>();

/** True when the priorities forbid that both are offline at the same time. */
function isOtherStepOfGroup(entry: RebootPlanEntry, other: RebootPlanEntry): boolean {
  return entry.groupId === other.groupId && entry.priority !== other.priority;
}

/**
 * Priorities only order the systems of one run. Across runs, a system waits while another run
 * has one of a different priority in its group offline, or one on the same jump host route.
 * It only ever waits for reboots that were sent or are being sent, which end by themselves, so
 * runs cannot wait for each other forever.
 */
function isHeldBackByOtherRun(entry: RebootPlanEntry, run: RebootRun): boolean {
  return Array.from(rebootRuns).some((otherRun) => otherRun !== run &&
    [...otherRun.progress.sending, ...otherRun.progress.restarting].some((other) =>
      isOtherStepOfGroup(entry, other) || isBehind(entry, other) || isBehind(other, entry)));
}

function planReboot(systemId: number): RebootPlanEntry {
  const system = systemService.getSystem(systemId)!;
  const group = system.dashboardGroupId ? systemService.getDashboardGroup(system.dashboardGroupId) : null;
  return {
    id: systemId,
    groupId: group?.id ?? null,
    groupPriority: group?.updatePriority ?? systemService.getUngroupedDashboardGroupUpdatePriority(),
    priority: system.updatePriority ?? 1,
    jumpHosts: systemService.getProxyJumpChain(system).map((hop) => hop.id),
  };
}

interface RebootSystemsOptions {
  /**
   * A schedule waits for a check that a system is busy with, and for upgrade batches of its
   * group, instead of refusing the system. Only one that another bulk reboot holds is refused.
   */
  scheduled?: boolean;
  /** A system whose key differs by now is refused, as it is not the machine that was selected. */
  connectionKeys?: ConnectionKeys;
  wait?: { intervalMs: number; timeoutMs: number };
}

/**
 * Reboots the systems in the order of their priorities, see `getNextReboots`, and waits until
 * they are back online. If one does not come back, the later priorities of its group are left
 * alone, so a group never loses more systems than its priorities allow. This also holds
 * when several runs reboot systems of the same group, see `isHeldBackByOtherRun`.
 *
 * Every system to reboot is reserved right away and until it is back, so nothing else reboots
 * it and scheduled upgrades can wait for it, see `waitForRebootsBeforeUpgrade`. A
 * system that is refused or read-only now is left out, even if that changes meanwhile, and one
 * whose connection settings change while it waits is not rebooted.
 */
export async function rebootSystems(
  systemIds: number[],
  { scheduled = false, connectionKeys, wait = REBOOT_WAIT }: RebootSystemsOptions = {},
): Promise<BulkMaintenanceResult[]> {
  // Nothing is awaited until all systems are reserved, so two requests cannot both get one.
  const isRefused = (id: number) => scheduled ? getReservation(id) !== null : isBusy(id);
  const eligibleIds = systemIds.filter((id) =>
    systemService.getSystem(id) && !systemService.isSystemReadOnly(id) && !isOtherMachine(id, connectionKeys) && !isRefused(id));
  const results = new Map(systemIds.map((id) => [id, failedResult(
    id,
    systemService.isSystemReadOnly(id) ? systemService.READ_ONLY_SYSTEM_MESSAGE
      : isOtherMachine(id, connectionKeys) ? SELECTED_TARGET_CHANGED_MESSAGE
      : updateService.SYSTEM_BUSY_MESSAGE,
  )]));
  const startedAt = new Date().toISOString().replace("T", " ").replace("Z", "");
  const routes = new Map(eligibleIds.map((id) => [id, systemService.connectionRouteKey(systemService.getSystem(id)!)]));
  const releases = new Map(eligibleIds.map((id) =>
    [id, reserveSystem(id, { type: "reboot", startedAt, phase: "queued" })]));

  const progress: RebootProgress = { pending: eligibleIds.map(planReboot), sending: [], restarting: [] };
  const move = (entry: RebootPlanEntry, to: keyof RebootProgress | null) => {
    for (const stage of ["pending", "sending", "restarting"] as const) {
      progress[stage] = progress[stage].filter((other) => other !== entry);
    }
    if (to) progress[to].push(entry);
    else releases.get(entry.id)!();
  };

  const thisRun: RebootRun = {
    progress,
    leaveOut: (entry, output) => {
      results.set(entry.id, { systemId: entry.id, status: "cancelled", output });
      move(entry, null);
    },
  };

  const running = new Set<Promise<void>>();
  const run = (task: Promise<void>) => {
    const tracked = task.finally(() => running.delete(tracked));
    running.add(tracked);
  };

  const send = async (entry: RebootPlanEntry) => {
    const { id } = entry;
    let bootMarker = updateService.UNKNOWN_BOOT_MARKER;
    // A check or a scheduled upgrade may have started while the system waited. `rebootSystem`
    // itself waits until a running operation ends.
    if (scheduled || (!updateService.getActiveOperation(id) && !upgradeBatchService.getQueuedUpgrade(id))) {
      results.set(id, await runOnSystem(id, async () => {
        // One can start while systems with earlier priorities restart.
        if (scheduled) await upgradeBatchService.waitForBatchesBeforeReboot([id]);
        const { success, cancelled, message } = await updateService.rebootSystem(id, {
          reservedRoute: routes.get(id)!,
          onBootMarker: (marker) => { bootMarker = marker; },
        });
        return { status: cancelled ? "cancelled" : success ? "success" : "failed", output: message };
      }));
    }
    if (results.get(id)!.status !== "success") {
      move(entry, null);
      return;
    }
    releases.set(id, reserveSystem(id, { type: "reboot", startedAt, phase: "reconnecting" }));
    move(entry, "restarting");
    run(waitUntilBack(entry, bootMarker));
  };

  const waitUntilBack = async (entry: RebootPlanEntry, bootMarker: updateService.BootMarker) => {
    const { id } = entry;
    const isBack = await updateService.waitForReboot(id, { route: routes.get(id)!, bootMarker, ...wait })
      .catch((error) => {
        logger.error("Could not check whether a system is back online", { systemId: id, error: String(error) });
        return false;
      });
    if (!isBack) {
      const name = systemService.getSystem(id)?.name ?? `#${id}`;
      logger.warn("System did not come back online after a bulk reboot", { systemId: id, systemName: name });
      results.set(id, { systemId: id, status: "warning", output: REBOOT_NOT_BACK_MESSAGE });
      for (const run of rebootRuns) {
        for (const other of run.progress.pending.filter((other) => isOtherStepOfGroup(other, entry))) {
          run.leaveOut(other, `Not rebooted: ${name}, which has another priority in the same group, did not come back online`);
        }
      }
    }
    move(entry, null);
  };

  rebootRuns.add(thisRun);
  try {
    while (progress.pending.length > 0 || running.size > 0) {
      for (const entry of getNextReboots(progress).filter((entry) => !isHeldBackByOtherRun(entry, thisRun))) {
        move(entry, "sending");
        run(send(entry));
      }
      // The end of a reservation is what another run reports when one of its systems is finished.
      await Promise.race([...running, waitForReservationEnd()]);
    }
  } finally {
    rebootRuns.delete(thisRun);
    for (const release of releases.values()) release();
  }
  return Array.from(results.values());
}
