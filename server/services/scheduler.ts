import { Cron } from "croner";
import { getConfiguredTimeZone } from "../time-zone";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { systems } from "../db/schema";
import * as bulkMaintenanceService from "./bulk-maintenance-service";
import * as cacheService from "./cache-service";
import * as hiddenUpdateService from "./hidden-update-service";
import * as notificationService from "./notification-service";
import * as scheduleService from "./schedule-service";
import * as scriptService from "./script-service";
import * as systemService from "./system-service";
import * as updateService from "./update-service";
import * as upgradeBatchService from "./upgrade-batch-service";
import { logger } from "../logger";
import type {
  AutoremoveScheduleConfig,
  CustomActionScheduleConfig,
  NotificationScheduleConfig,
  RebootScheduleConfig,
  RefreshScheduleConfig,
  SerializedSchedule,
  UpdateScheduleConfig,
} from "./schedule-service";

let initialTimeout: ReturnType<typeof setTimeout> | null = null;
let schedulerGeneration = 0;
let scheduleCrons: Cron[] = [];

const STARTUP_REFRESH_DELAY_MS = 30_000;
const CONFIG_UNREADABLE_MESSAGE = "the stored configuration cannot be read. Edit the schedule to correct it";

function isRefreshConfig(config: SerializedSchedule["config"]): config is RefreshScheduleConfig {
  return "cron" in config && "cacheDurationHours" in config;
}

function isUpdateConfig(config: SerializedSchedule["config"]): config is UpdateScheduleConfig {
  return "cron" in config &&
    !("cacheDurationHours" in config) &&
    !("notificationIds" in config) &&
    !("scriptId" in config);
}

function isAutoremoveConfig(
  config: SerializedSchedule["config"],
): config is AutoremoveScheduleConfig {
  return isUpdateConfig(config);
}

function isRebootConfig(config: SerializedSchedule["config"]): config is RebootScheduleConfig {
  return isUpdateConfig(config) && "onlyIfRequired" in config;
}

function isCustomActionConfig(
  config: SerializedSchedule["config"],
): config is CustomActionScheduleConfig {
  return "cron" in config && "scriptId" in config;
}

function isNotificationScheduleConfig(
  config: SerializedSchedule["config"],
): config is NotificationScheduleConfig {
  return "cron" in config && "notificationIds" in config;
}

function filterExistingSystemIds(systemIds: number[]): number[] {
  const knownSystemIds = scheduleService.getKnownSystemIds();
  return systemIds.filter((id) => knownSystemIds.has(id));
}

function getScheduleSystemIds(schedule: SerializedSchedule): number[] {
  return filterExistingSystemIds(scheduleService.getScopedSystemIds(schedule.systemIds));
}

/**
 * Whether a check limited to these package managers has something to do on a system. One whose
 * package managers are still to be detected counts, as the check detects them.
 */
function hasPkgManagersToCheck(systemId: number, pkgManagers: string[]): boolean {
  const system = systemService.getSystem(systemId);
  return !!system && (
    systemService.needsPkgManagerDetection(system) ||
    systemService.getActivePkgManagers(system).some((name) => pkgManagers.includes(name))
  );
}

/** Checks the systems, limited to some package managers or not, and sends what is new. */
async function checkSystemsAndNotify(systemIds: number[], onlyPkgManagers?: string[]): Promise<{
  checkedIds: number[];
  failedIds: number[];
}> {
  if (systemIds.length === 0) return { checkedIds: [], failedIds: [] };

  const db = getDb();
  const preCheckState = new Map<
    number,
    { name: string; wasReachable: boolean }
  >();

  for (const id of systemIds) {
    const system = db
      .select({ name: systems.name, isReachable: systems.isReachable })
      .from(systems)
      .where(eq(systems.id, id))
      .get();
    if (system) {
      preCheckState.set(id, {
        name: system.name,
        wasReachable: system.isReachable === 1,
      });
    }
  }

  const results = await Promise.allSettled(
    systemIds.map((id) => updateService.checkUpdates(id, { onlyPkgManagers })),
  );
  const completedChecks = updateService.getLatestCompletedChecks(systemIds);
  const checkedIds = systemIds.filter((id, index) =>
    results[index].status === "fulfilled" && completedChecks.get(id)?.status !== "failed",
  );
  const checkedSet = new Set(checkedIds);
  const failedIds = systemIds.filter((id) => !checkedSet.has(id));

  const checkResults: notificationService.CheckResult[] = [];
  for (const id of systemIds) {
    const pre = preCheckState.get(id);
    if (!pre) continue;

    const system = db
      .select({ isReachable: systems.isReachable })
      .from(systems)
      .where(eq(systems.id, id))
      .get();
    const updates = hiddenUpdateService.getVisibleUpdateSummary(id);

    checkResults.push({
      systemId: id,
      systemName: pre.name,
      updateCount: updates.updateCount,
      securityCount: updates.securityCount,
      keptBackCount: updates.keptBackCount,
      previouslyReachable: pre.wasReachable,
      nowUnreachable: system?.isReachable === -1,
    });
  }

  await notificationService
    .processScheduledResults(checkResults)
    .catch((error) =>
      logger.error("Notification processing error", { error: String(error) }),
    );
  await notificationService
    .processAppUpdateNotifications()
    .catch((error) =>
      logger.error("App update notification processing error", {
        error: String(error),
      }),
    );

  return { checkedIds, failedIds };
}

async function runRefreshSchedule(
  schedule: SerializedSchedule,
  generation: number,
  forceAll = false,
): Promise<void> {
  if (generation !== schedulerGeneration || !isRefreshConfig(schedule.config)) return;

  scheduleService.markScheduleStarted(schedule.id);
  try {
    const { cacheDurationHours, pkgManagers } = schedule.config;
    const scopedIds = getScheduleSystemIds(schedule)
      .filter((id) => !pkgManagers || hasPkgManagersToCheck(id, pkgManagers));
    const refreshIds = forceAll
      ? scopedIds
      : scopedIds.filter((id) => cacheService.areResultsStale(id, cacheDurationHours, pkgManagers));

    logger.debug("Refresh schedule running", {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      count: refreshIds.length,
      forceAll,
    });

    const { checkedIds, failedIds } = await checkSystemsAndNotify(refreshIds, pkgManagers);
    const status =
      failedIds.length === 0
        ? "success"
        : checkedIds.length > 0
          ? "warning"
          : "failed";
    const message =
      refreshIds.length === 0
        ? pkgManagers && scopedIds.length === 0
          ? "No system has the selected package managers"
          : "No stale systems to refresh"
        : `Refreshed ${checkedIds.length} system${checkedIds.length === 1 ? "" : "s"}${
            failedIds.length ? `, ${failedIds.length} failed` : ""
          }`;
    scheduleService.markScheduleFinished(schedule.id, status, message);
  } catch (error) {
    logger.error("Refresh schedule error", {
      scheduleId: schedule.id,
      error: String(error),
    });
    scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
  }
}

function formatReadOnlySkipped(count: number): string {
  return count ? `, skipped ${count} read-only` : "";
}

/** True when a schedule was turned off, deleted, or given other work since its run started. */
function isScheduleOutdated(schedule: SerializedSchedule): boolean {
  const current = scheduleService.getSchedule(schedule.id);
  const work = ({ type, systemIds, config }: SerializedSchedule) => JSON.stringify([type, systemIds, config]);
  return !current?.enabled || work(current) !== work(schedule);
}

async function runUpdateSchedule(
  schedule: SerializedSchedule,
  generation: number,
): Promise<void> {
  if (generation !== schedulerGeneration || !isUpdateConfig(schedule.config)) return;

  const { pkgManagers } = schedule.config;
  scheduleService.markScheduleStarted(schedule.id);
  try {
    // A limit without package managers stands for one that cannot be read.
    if (schedule.configUnreadable || pkgManagers?.length === 0) {
      scheduleService.markScheduleFinished(schedule.id, "failed", `No system upgraded: ${CONFIG_UNREADABLE_MESSAGE}`);
      return;
    }
    // Before the refresh, which fails on a system that is restarting.
    let waited = await upgradeBatchService.waitForRebootsBeforeUpgrade(getScheduleSystemIds(schedule));
    const isOutdated = () => {
      if (!waited || !isScheduleOutdated(schedule)) return false;
      scheduleService.markScheduleFinished(
        schedule.id,
        "warning",
        "No system upgraded: the schedule was changed while it waited for reboots to finish",
      );
      return true;
    };
    if (isOutdated()) return;
    const scopedIds = getScheduleSystemIds(schedule);
    logger.info("Update schedule running", {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      count: scopedIds.length,
    });

    const { checkedIds, failedIds } = await checkSystemsAndNotify(scopedIds);
    // A reboot can have started during the refresh. Nothing may be awaited from here until the
    // batch is created, as later reboots only wait for batches that exist.
    waited = await upgradeBatchService.waitForRebootsBeforeUpgrade(checkedIds) || waited;
    if (isOutdated()) return;
    // Read-only systems are checked like the others but never upgraded. The check also covers
    // package managers that the schedule does not upgrade, so their updates are still reported.
    const upgradeIds = checkedIds.filter((id) =>
      !systemService.isSystemReadOnly(id) && upgradeBatchService.countVisibleUpdates(id, pkgManagers) > 0);

    let upgraded = 0;
    let upgradeWarnings = 0;
    let upgradeFailures = 0;
    let groupScriptFailures = 0;
    let groupScriptWarnings = 0;
    // Runs as a batch, so group and system priorities and group scripts apply
    // as they do for Upgrade All. A system that a batch already upgrades is skipped.
    const batchIds = upgradeIds.filter((id) => !upgradeBatchService.getQueuedUpgrade(id));
    if (batchIds.length > 0) {
      const { batchId } = upgradeBatchService.createUpgradeBatch(
        batchIds.map((systemId) => ({ systemId, pkgManagers })),
        { autoRun: false, scheduled: true },
      );
      await upgradeBatchService.waitForUpgradeBatch(batchId);
      for (const result of upgradeBatchService.getUpgradeBatchResults(batchId)) {
        if (result.status === "success" || result.status === "warning") {
          upgraded += 1;
          if (result.status === "warning") upgradeWarnings += 1;
        } else {
          upgradeFailures += 1;
        }
      }
      // A group script that did not pass can leave the group out of service even
      // when every upgrade succeeded. Each group counts once, since a failed
      // pre-upgrade script also cancels the group's post-upgrade script.
      const failedGroups = new Set<number | null>();
      const warnedGroups = new Set<number | null>();
      for (const result of upgradeBatchService.getUpgradeBatchGroupScriptResults(batchId)) {
        if (result.status === "warning") warnedGroups.add(result.groupId);
        else if (result.status !== "success") failedGroups.add(result.groupId);
      }
      groupScriptFailures = failedGroups.size;
      groupScriptWarnings = Array.from(warnedGroups).filter((groupId) => !failedGroups.has(groupId)).length;
    }

    const status =
      failedIds.length === 0 &&
      upgradeFailures === 0 &&
      upgradeWarnings === 0 &&
      groupScriptFailures === 0 &&
      groupScriptWarnings === 0
        ? "success"
        : upgraded > 0 || checkedIds.length > 0
          ? "warning"
          : "failed";
    const skipped = Math.max(0, checkedIds.length - batchIds.length);
    const message = `Checked ${checkedIds.length} system${checkedIds.length === 1 ? "" : "s"}, upgraded ${upgraded}, skipped ${skipped}${
      failedIds.length || upgradeFailures
        ? `, ${failedIds.length + upgradeFailures} failed`
        : ""
    }${
      groupScriptFailures
        ? `, group scripts failed in ${groupScriptFailures} group${groupScriptFailures === 1 ? "" : "s"}`
        : ""
    }`;
    scheduleService.markScheduleFinished(schedule.id, status, message);
  } catch (error) {
    logger.error("Update schedule error", {
      scheduleId: schedule.id,
      error: String(error),
    });
    scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
  }
}

async function runAutoremoveSchedule(
  schedule: SerializedSchedule,
  generation: number,
): Promise<void> {
  if (generation !== schedulerGeneration || !isAutoremoveConfig(schedule.config)) return;

  const { pkgManagers } = schedule.config;
  scheduleService.markScheduleStarted(schedule.id);
  try {
    // A limit without package managers stands for one that cannot be read.
    if (schedule.configUnreadable || pkgManagers?.length === 0) {
      scheduleService.markScheduleFinished(schedule.id, "failed", `No packages removed: ${CONFIG_UNREADABLE_MESSAGE}`);
      return;
    }
    const scheduledIds = getScheduleSystemIds(schedule);
    const scopedIds = scheduledIds.filter((id) => !systemService.isSystemReadOnly(id));
    const readOnlySkipped = scheduledIds.length - scopedIds.length;
    logger.info("Autoremove schedule running", {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      count: scopedIds.length,
      readOnlySkipped,
    });

    let completed = 0;
    let warnings = 0;
    let failed = 0;
    let skipped = 0;
    for (const id of scopedIds) {
      try {
        if (updateService.getAutoremoveManagers(id, pkgManagers).length === 0) {
          skipped += 1;
          continue;
        }
        const result = await updateService.applyAutoremove(id, { onlyPkgManagers: pkgManagers });
        if (result.success) {
          completed += 1;
          if (result.warning) warnings += 1;
        } else {
          failed += 1;
        }
      } catch (error) {
        failed += 1;
        logger.error("Scheduled autoremove failed", {
          scheduleId: schedule.id,
          systemId: id,
          error: String(error),
        });
      }
    }

    const status =
      failed === 0 && warnings === 0
        ? "success"
        : completed > 0
          ? "warning"
          : "failed";
    scheduleService.markScheduleFinished(
      schedule.id,
      status,
      `Ran autoremove on ${completed} system${completed === 1 ? "" : "s"}${
        failed ? `, ${failed} failed` : ""
      }${warnings ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}${
        skipped ? `, skipped ${skipped} without autoremove${pkgManagers ? " for the selected package managers" : ""}` : ""
      }${
        formatReadOnlySkipped(readOnlySkipped)
      }`,
    );
  } catch (error) {
    logger.error("Autoremove schedule error", {
      scheduleId: schedule.id,
      error: String(error),
    });
    scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
  }
}

/** The reboot schedules whose last run has not finished, also across a restart of the runtime. */
const runningRebootSchedules = new Set<number>();

async function runRebootSchedule(
  schedule: SerializedSchedule,
  generation: number,
): Promise<void> {
  if (generation !== schedulerGeneration || !isRebootConfig(schedule.config)) return;
  // A second run would reboot the systems that are back again, while later ones still restart.
  // The status stays with the run in progress, which reports its own result.
  if (runningRebootSchedules.has(schedule.id)) {
    logger.warn("Reboot schedule skipped, as its last run has not finished", {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
    });
    return;
  }
  runningRebootSchedules.add(schedule.id);

  try {
    scheduleService.markScheduleStarted(schedule.id);
    if (schedule.configUnreadable) {
      scheduleService.markScheduleFinished(schedule.id, "failed", `No system rebooted: ${CONFIG_UNREADABLE_MESSAGE}`);
      return;
    }
    const { onlyIfRequired } = schedule.config;
    // Before the check below, as an upgrade can be what makes a reboot necessary.
    const waited = await upgradeBatchService.waitForBatchesBeforeReboot(getScheduleSystemIds(schedule));
    if (waited && isScheduleOutdated(schedule)) {
      scheduleService.markScheduleFinished(
        schedule.id,
        "warning",
        "No system rebooted: the schedule was changed while it waited for upgrades to finish",
      );
      return;
    }
    const scheduledIds = getScheduleSystemIds(schedule);
    const scopedIds = scheduledIds.filter((id) => !systemService.isSystemReadOnly(id));
    const readOnlySkipped = scheduledIds.length - scopedIds.length;
    logger.info("Reboot schedule running", {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      count: scopedIds.length,
      onlyIfRequired,
    });

    let rebootIds = scopedIds;
    let checkedIds: number[] = [];
    let failedIds: number[] = [];
    if (onlyIfRequired) {
      // Refresh first so the reboot-required flag reflects the current state of each host.
      ({ checkedIds, failedIds } = await checkSystemsAndNotify(scopedIds));
      rebootIds = checkedIds.filter((id) => {
        const system = getDb()
          .select({ needsReboot: systems.needsReboot })
          .from(systems)
          .where(eq(systems.id, id))
          .get();
        return system?.needsReboot === 1;
      });
    }

    // Group and system priorities apply, as they do for a bulk reboot from the dashboard.
    const results = await bulkMaintenanceService.rebootSystems(rebootIds, { scheduled: true });
    const count = (status: bulkMaintenanceService.BulkMaintenanceStatus) =>
      results.filter((result) => result.status === status).length;
    // A warning means that the system got the command but did not come back in time.
    const notBack = count("warning");
    const cancelled = count("cancelled");
    const rebooted = count("success") + notBack;
    const failed = failedIds.length + count("failed");
    const hasProblems = failed + cancelled + notBack > 0;
    const problems = [
      failed ? `, ${failed} failed` : "",
      notBack ? `, ${notBack} not back online` : "",
      cancelled ? `, ${cancelled} cancelled` : "",
    ].join("");

    if (onlyIfRequired) {
      const status = hasProblems ? (checkedIds.length > 0 ? "warning" : "failed") : "success";
      const skipped = checkedIds.length - rebootIds.length;
      scheduleService.markScheduleFinished(
        schedule.id,
        status,
        `Checked ${checkedIds.length} system${checkedIds.length === 1 ? "" : "s"}, sent reboot to ${rebooted}, skipped ${skipped}${problems}${formatReadOnlySkipped(readOnlySkipped)}`,
      );
      return;
    }

    const status = hasProblems ? (rebooted > 0 ? "warning" : "failed") : "success";
    scheduleService.markScheduleFinished(
      schedule.id,
      status,
      `Sent reboot to ${rebooted} system${rebooted === 1 ? "" : "s"}${problems}${formatReadOnlySkipped(readOnlySkipped)}`,
    );
  } catch (error) {
    logger.error("Reboot schedule error", {
      scheduleId: schedule.id,
      error: String(error),
    });
    scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
  } finally {
    runningRebootSchedules.delete(schedule.id);
  }
}

async function runCustomActionSchedule(
  schedule: SerializedSchedule,
  generation: number,
): Promise<void> {
  if (generation !== schedulerGeneration || !isCustomActionConfig(schedule.config)) return;
  scheduleService.markScheduleStarted(schedule.id);

  try {
    if (schedule.configUnreadable) {
      scheduleService.markScheduleFinished(schedule.id, "failed", `No action run: ${CONFIG_UNREADABLE_MESSAGE}`);
      return;
    }
    const { scriptId } = schedule.config;
    const script = scriptService.getScriptById(scriptId);
    if (script?.operation !== "custom_action") {
      scheduleService.markScheduleFinished(schedule.id, "failed", "The custom action no longer exists");
      return;
    }
    const scheduledIds = getScheduleSystemIds(schedule);
    const scopedIds = scheduledIds.filter((id) => !systemService.isSystemReadOnly(id));
    const readOnlySkipped = scheduledIds.length - scopedIds.length;
    // The schedule only runs an action where it is available, as on the system page.
    const actionIds = scopedIds.filter((id) => !!scriptService.getSystemCustomAction(id, scriptId));
    logger.info("Custom action schedule running", {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      scriptId,
      count: actionIds.length,
    });

    let completed = 0;
    let warnings = 0;
    let failed = 0;
    for (const id of actionIds) {
      try {
        const result = await updateService.runCustomAction(id, scriptId, "schedule");
        if (result.success) {
          completed += 1;
          if (result.warning) warnings += 1;
        } else {
          failed += 1;
        }
      } catch (error) {
        failed += 1;
        logger.error("Scheduled custom action failed", {
          scheduleId: schedule.id,
          systemId: id,
          error: String(error),
        });
      }
    }

    const skipped = scopedIds.length - actionIds.length;
    const status =
      failed === 0 && warnings === 0
        ? "success"
        : completed > 0
          ? "warning"
          : "failed";
    scheduleService.markScheduleFinished(
      schedule.id,
      status,
      `Ran ${script.name} on ${completed} system${completed === 1 ? "" : "s"}${
        failed ? `, ${failed} failed` : ""
      }${warnings ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}${
        skipped ? `, skipped ${skipped} without the action` : ""
      }${formatReadOnlySkipped(readOnlySkipped)}`,
    );
  } catch (error) {
    logger.error("Custom action schedule error", {
      scheduleId: schedule.id,
      error: String(error),
    });
    scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
  }
}

async function runNotificationSchedule(
  schedule: SerializedSchedule,
  generation: number,
): Promise<void> {
  if (generation !== schedulerGeneration || !isNotificationScheduleConfig(schedule.config)) return;

  scheduleService.markScheduleStarted(schedule.id);
  try {
    if (schedule.configUnreadable) {
      scheduleService.markScheduleFinished(schedule.id, "failed", `No notifications sent: ${CONFIG_UNREADABLE_MESSAGE}`);
      return;
    }
    const notificationIds = schedule.config.notificationIds;
    logger.info("Notification schedule running", {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      count: notificationIds.length,
    });

    const result = await notificationService.processScheduledNotificationDeliveries(notificationIds);
    const status =
      result.failed === 0
        ? "success"
        : result.sent > 0
          ? "warning"
          : "failed";
    const message = `Sent ${result.sent} notification${result.sent === 1 ? "" : "s"}, skipped ${result.skipped}${
      result.failed ? `, ${result.failed} failed` : ""
    }`;
    scheduleService.markScheduleFinished(schedule.id, status, message);
  } catch (error) {
    logger.error("Notification schedule error", {
      scheduleId: schedule.id,
      error: String(error),
    });
    scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
  }
}

async function runStartupRefreshes(generation: number): Promise<void> {
  if (generation !== schedulerGeneration) return;
  const refreshSchedules = scheduleService.listEnabledSchedulesByType("refresh");
  await Promise.allSettled(
    refreshSchedules.map((schedule) => runRefreshSchedule(schedule, generation, true)),
  );
}

function startRuntime(options: { startupRefresh: boolean }): void {
  const generation = ++schedulerGeneration;
  const refreshSchedules = scheduleService.listEnabledSchedulesByType("refresh");
  const updateSchedules = scheduleService.listEnabledSchedulesByType("update");
  const autoremoveSchedules = scheduleService.listEnabledSchedulesByType("autoremove");
  const rebootSchedules = scheduleService.listEnabledSchedulesByType("reboot");
  const customActionSchedules = scheduleService.listEnabledSchedulesByType("custom_action");
  const notificationSchedules = scheduleService.listEnabledSchedulesByType("notification_digest");
  const timeZone = getConfiguredTimeZone() ?? undefined;

  logger.info("Schedule runtime configured", {
    refreshSchedules: refreshSchedules.length,
    updateSchedules: updateSchedules.length,
    autoremoveSchedules: autoremoveSchedules.length,
    rebootSchedules: rebootSchedules.length,
    customActionSchedules: customActionSchedules.length,
    notificationSchedules: notificationSchedules.length,
  });

  for (const schedule of refreshSchedules) {
    if (!isRefreshConfig(schedule.config)) continue;
    try {
      scheduleCrons.push(
        new Cron(schedule.config.cron, { timezone: timeZone }, () => {
          void runRefreshSchedule(schedule, generation);
        }),
      );
    } catch (error) {
      logger.error("Failed to start refresh schedule", {
        scheduleId: schedule.id,
        error: String(error),
      });
      scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
    }
  }

  for (const schedule of updateSchedules) {
    if (!isUpdateConfig(schedule.config)) continue;
    try {
      scheduleCrons.push(
        new Cron(schedule.config.cron, { timezone: timeZone }, () => {
          void runUpdateSchedule(schedule, generation);
        }),
      );
    } catch (error) {
      logger.error("Failed to start update schedule", {
        scheduleId: schedule.id,
        error: String(error),
      });
      scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
    }
  }

  for (const schedule of autoremoveSchedules) {
    if (!isAutoremoveConfig(schedule.config)) continue;
    try {
      scheduleCrons.push(
        new Cron(schedule.config.cron, { timezone: timeZone }, () => {
          void runAutoremoveSchedule(schedule, generation);
        }),
      );
    } catch (error) {
      logger.error("Failed to start autoremove schedule", {
        scheduleId: schedule.id,
        error: String(error),
      });
      scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
    }
  }

  for (const schedule of rebootSchedules) {
    if (!isRebootConfig(schedule.config)) continue;
    try {
      scheduleCrons.push(
        new Cron(schedule.config.cron, { timezone: timeZone }, () => {
          void runRebootSchedule(schedule, generation);
        }),
      );
    } catch (error) {
      logger.error("Failed to start reboot schedule", {
        scheduleId: schedule.id,
        error: String(error),
      });
      scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
    }
  }

  for (const schedule of customActionSchedules) {
    if (!isCustomActionConfig(schedule.config)) continue;
    try {
      scheduleCrons.push(
        new Cron(schedule.config.cron, { timezone: timeZone }, () => {
          void runCustomActionSchedule(schedule, generation);
        }),
      );
    } catch (error) {
      logger.error("Failed to start custom action schedule", {
        scheduleId: schedule.id,
        error: String(error),
      });
      scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
    }
  }

  for (const schedule of notificationSchedules) {
    if (!isNotificationScheduleConfig(schedule.config)) continue;
    try {
      scheduleCrons.push(
        new Cron(schedule.config.cron, { timezone: timeZone }, () => {
          void runNotificationSchedule(schedule, generation);
        }),
      );
    } catch (error) {
      logger.error("Failed to start notification schedule", {
        scheduleId: schedule.id,
        error: String(error),
      });
      scheduleService.markScheduleFinished(schedule.id, "failed", String(error));
    }
  }

  if (options.startupRefresh) {
    initialTimeout = setTimeout(() => {
      initialTimeout = null;
      void runStartupRefreshes(generation);
    }, STARTUP_REFRESH_DELAY_MS);
  }
}

export function start(): void {
  stop();
  startRuntime({ startupRefresh: true });
}

export function restart(): void {
  stop();
  startRuntime({ startupRefresh: false });
}

export function stop(): void {
  schedulerGeneration += 1;
  if (initialTimeout) {
    clearTimeout(initialTimeout);
    initialTimeout = null;
  }
  for (const cron of scheduleCrons) {
    cron.stop();
  }
  scheduleCrons = [];
}

export const schedulerTesting = {
  runRefreshSchedule: (schedule: SerializedSchedule, forceAll = false) =>
    runRefreshSchedule(schedule, schedulerGeneration, forceAll),
  runUpdateSchedule: (schedule: SerializedSchedule) =>
    runUpdateSchedule(schedule, schedulerGeneration),
  runAutoremoveSchedule: (schedule: SerializedSchedule) =>
    runAutoremoveSchedule(schedule, schedulerGeneration),
  runRebootSchedule: (schedule: SerializedSchedule) =>
    runRebootSchedule(schedule, schedulerGeneration),
  runCustomActionSchedule: (schedule: SerializedSchedule) =>
    runCustomActionSchedule(schedule, schedulerGeneration),
  runNotificationSchedule: (schedule: SerializedSchedule) =>
    runNotificationSchedule(schedule, schedulerGeneration),
};
