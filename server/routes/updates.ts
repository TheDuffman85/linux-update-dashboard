import { Hono, type Context } from "hono";
import * as updateService from "../services/update-service";
import * as hiddenUpdateService from "../services/hidden-update-service";
import * as upgradeBatchService from "../services/upgrade-batch-service";
import * as bulkMaintenanceService from "../services/bulk-maintenance-service";
import * as scriptService from "../services/script-service";
import * as systemService from "../services/system-service";
import { maskSystemsValue } from "../services/output-masking";
import { holdSystemSecrets } from "../services/secret-registry";
import { validatePackageName } from "../ssh/parsers/types";
import { logger } from "../logger";
import { asObject, parseId } from "../utils/request-input";

const updates = new Hono();

// --------------- background job tracking ---------------
interface Job {
  status: "running" | "done" | "failed";
  result?: unknown;
}

const jobs = new Map<string, Job>();

/**
 * Runs `fn` as a job of the given systems. Its result, or the error it failed
 * with, can quote command output, so their sudo passwords are masked in it.
 */
function startJob(systemIds: number[], fn: () => Promise<unknown>): string {
  const id = crypto.randomUUID();
  jobs.set(id, { status: "running" });
  // Held until the result is masked, which happens after the operation ended:
  // the password it sent stays masked even if the credentials changed meanwhile.
  const releaseSecrets = systemIds.map((systemId) => holdSystemSecrets(systemId));
  fn()
    .then((result) => {
      jobs.set(id, { status: "done", result: maskSystemsValue(systemIds, result) });
      setTimeout(() => jobs.delete(id), 300_000);
    })
    .catch((err) => {
      jobs.set(id, { status: "failed", result: maskSystemsValue(systemIds, { error: String(err) }) });
      setTimeout(() => jobs.delete(id), 300_000);
    })
    .finally(() => {
      for (const release of releaseSecrets) release();
    });
  return id;
}

// Poll job status
updates.get("/jobs/:id", (c) => {
  const id = c.req.param("id");
  const job = jobs.get(id);
  if (!job) return c.json({ error: "Job not found" }, 404);
  return c.json(job);
});

// --------------- endpoints ---------------

/** Answers a request to change a read-only system before any job starts. */
function rejectReadOnly(c: Context, systemId: number) {
  if (!systemService.isSystemReadOnly(systemId)) return null;
  return c.json({ error: systemService.READ_ONLY_SYSTEM_MESSAGE, readOnly: true }, 409);
}

// Check single system (async)
updates.post("/systems/:id/check", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const jobId = startJob([id], async () => {
    try {
      await updateService.checkUpdates(id);
      const latestCheck = updateService.getLatestCompletedCheck(id);
      return {
        ...hiddenUpdateService.getVisibleUpdateSummary(id),
        status: latestCheck?.status ?? "success",
        error: latestCheck?.error ?? null,
      };
    } catch (error) {
      if (updateService.isOperationCancelledError(error)) {
        return { status: "cancelled", updateCount: 0 };
      }
      throw error;
    }
  });
  return c.json({ status: "started", jobId });
});

updates.post("/systems/:id/cancel", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const cancelled = updateService.cancelActiveOperation(id);
  if (!cancelled) {
    return c.json({ error: "No running operation for this system" }, 409);
  }
  return c.json({ status: "cancelling" });
});

updates.post("/systems/:id/package-issues/:issueId/solve", async (c) => {
  const id = parseId(c.req.param("id"));
  const issueId = parseId(c.req.param("issueId"));
  if (!id || !issueId) {
    return c.json({ error: "Invalid package manager issue ID" }, 400);
  }
  const readOnly = rejectReadOnly(c, id);
  if (readOnly) return readOnly;
  const jobId = startJob([id], async () => {
    const result = await updateService.solvePackageManagerIssue(id, issueId);
    return {
      status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
      output: result.output,
    };
  });
  return c.json({ status: "started", jobId });
});

/** The distinct IDs of existing systems in a request, or null when the list is not valid. */
function parseSystemIds(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((id): id is number => Number.isSafeInteger(id) && id > 0)) return null;
  const ids = Array.from(new Set(value));
  return ids.every((id) => systemService.getSystem(id)) ? ids : null;
}

const INVALID_SYSTEM_IDS = "systemIds must be a non-empty array of existing system IDs";

/** The systems of a bulk maintenance request, with the machines they were when they were selected. */
async function parseBulkMaintenanceRequest(c: Context): Promise<
  { systemIds: number[]; connectionKeys?: bulkMaintenanceService.ConnectionKeys } | { error: string }
> {
  const body = asObject(await c.req.json().catch(() => null));
  const systemIds = parseSystemIds(body?.systemIds);
  if (!systemIds) return { error: INVALID_SYSTEM_IDS };
  if (body?.connectionKeys === undefined) return { systemIds };
  const keys = asObject(body.connectionKeys);
  const connectionKeys = new Map<number, string>();
  for (const id of systemIds) {
    const key = keys?.[id];
    if (typeof key !== "string") return { error: "connectionKeys must hold the connectionKey of every system in systemIds" };
    connectionKeys.set(id, key);
  }
  return { systemIds, connectionKeys };
}

// Check all systems
updates.post("/systems/check-all", async (c) => {
  // Run in background
  updateService.checkAllSystems().catch((error) => {
    logger.error("Check-all request failed", { error: String(error) });
  });
  return c.json({ status: "checking_all" });
});

/** The updates an Upgrade All item leaves out, or null when the list is malformed. */
function parseExcludedPackages(value: unknown): updateService.ExcludedPackage[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const excluded: updateService.ExcludedPackage[] = [];
  for (const entry of value) {
    const { pkgManager, packageName } = asObject(entry) ?? {};
    if (typeof pkgManager !== "string" || !pkgManager || typeof packageName !== "string" || !packageName) return null;
    excluded.push({ pkgManager, packageName });
  }
  return excluded;
}

/** Whether the package manager a request limits an upgrade to is well-formed. It is optional. */
function isPkgManagerLimit(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value !== "");
}

updates.post("/systems/upgrade-all", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body || !Array.isArray(body.items)) {
    return c.json({ error: "items must be an array" }, 400);
  }
  if (body.fullUpgrade !== undefined && typeof body.fullUpgrade !== "boolean") {
    return c.json({ error: "fullUpgrade must be a boolean" }, 400);
  }
  const items = body.items.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const raw = entry as Record<string, unknown>;
    const systemId = parseId(String(raw.systemId));
    if (!systemId) return null;
    const defaultUpgradeModeOverride = raw.defaultUpgradeModeOverride;
    if (
      defaultUpgradeModeOverride !== undefined &&
      defaultUpgradeModeOverride !== "standard" &&
      defaultUpgradeModeOverride !== "aggressive"
    ) {
      return null;
    }
    const excludedPackages = parseExcludedPackages(raw.excludedPackages);
    if (!excludedPackages) return null;
    const pkgManager = raw.pkgManager;
    if (!isPkgManagerLimit(pkgManager)) return null;
    return {
      systemId,
      defaultUpgradeModeOverride,
      ...(excludedPackages.length ? { excludedPackages } : {}),
      ...(pkgManager ? { pkgManagers: [pkgManager] } : {}),
    };
  });
  if (items.some((item) => item === null)) {
    return c.json({ error: "items must include valid systemId, defaultUpgradeModeOverride, excludedPackages and pkgManager" }, 400);
  }
  try {
    const { batchId } = upgradeBatchService.createUpgradeBatch(items as Array<{
      systemId: number;
      defaultUpgradeModeOverride?: "standard" | "aggressive";
      excludedPackages?: updateService.ExcludedPackage[];
      pkgManagers?: string[];
    }>, { operation: body.fullUpgrade ? "full_upgrade_all" : "upgrade_all" });
    return c.json({ status: "queued", batchId });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to start Upgrade All batch";
    return c.json({ error: message }, message.includes("queued or running") ? 409 : 400);
  }
});

// Remove unused packages on several systems (async)
updates.post("/systems/autoremove-all", async (c) => {
  const request = await parseBulkMaintenanceRequest(c);
  if ("error" in request) return c.json(request, 400);
  const { systemIds, connectionKeys } = request;
  const jobId = startJob(systemIds, async () => ({
    results: await bulkMaintenanceService.autoremoveSystems(systemIds, { connectionKeys }),
  }));
  return c.json({ status: "started", jobId });
});

// Reboot several systems (async)
updates.post("/systems/reboot-all", async (c) => {
  const request = await parseBulkMaintenanceRequest(c);
  if ("error" in request) return c.json(request, 400);
  const { systemIds, connectionKeys } = request;
  const jobId = startJob(systemIds, async () => ({
    results: await bulkMaintenanceService.rebootSystems(systemIds, { connectionKeys }),
  }));
  return c.json({ status: "started", jobId });
});

// Upgrade all packages on a system (async)
updates.post("/systems/:id/upgrade", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const readOnly = rejectReadOnly(c, id);
  if (readOnly) return readOnly;
  const body = await c.req.json().catch(() => null) as { defaultUpgradeModeOverride?: unknown; pkgManager?: unknown } | null;
  const defaultUpgradeModeOverride = body?.defaultUpgradeModeOverride;
  const onlyPkgManager = body?.pkgManager;
  if (!isPkgManagerLimit(onlyPkgManager)) {
    return c.json({ error: "pkgManager must be a non-empty string" }, 400);
  }
  if (
    defaultUpgradeModeOverride !== undefined &&
    defaultUpgradeModeOverride !== "standard" &&
    defaultUpgradeModeOverride !== "aggressive"
  ) {
    return c.json({ error: "defaultUpgradeModeOverride must be 'standard' or 'aggressive'" }, 400);
  }
  const jobId = startJob([id], async () => {
    const result = await updateService.applyUpgradeAll(id, {
      defaultUpgradeModeOverride,
      onlyPkgManagers: onlyPkgManager === undefined ? undefined : [onlyPkgManager],
    });
    return {
      status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
      output: result.output,
    };
  });
  return c.json({ status: "started", jobId });
});

// Run a post-upgrade script that did not finish (async)
updates.post("/systems/:id/post-upgrade-script/run", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const readOnly = rejectReadOnly(c, id);
  if (readOnly) return readOnly;
  if (updateService.getActiveOperation(id) || upgradeBatchService.getQueuedOrRunningOperation(id)) {
    return c.json({ error: "An operation is already queued or running on this system" }, 409);
  }
  const jobId = startJob([id], async () => {
    const result = await updateService.runPendingPostUpgradeScript(id);
    return {
      status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
      output: result.output,
    };
  });
  return c.json({ status: "started", jobId });
});

// Run a group's post-upgrade script that did not finish (async)
updates.post("/systems/dashboard-groups/:id/post-upgrade-script/run", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid group ID" }, 400);
  const group = systemService.getDashboardGroup(id);
  if (!group) return c.json({ error: "Dashboard group not found" }, 404);
  if (!systemService.getDashboardGroupScript(group, "post")) {
    return c.json({ error: "This group has no post-upgrade script" }, 400);
  }
  // One system, or each system the script is still owed to when it runs on all of them.
  const targetIds = upgradeBatchService.getGroupPostUpgradeTargets(id);
  if (targetIds.length === 0) {
    return c.json({ error: "This group has no system to run its post-upgrade script on" }, 400);
  }
  for (const targetId of targetIds) {
    const readOnly = rejectReadOnly(c, targetId);
    if (readOnly) return readOnly;
  }
  if (upgradeBatchService.isGroupUpgradeActive(id)) {
    return c.json({ error: "An upgrade of this group is still queued or running" }, 409);
  }
  // The keys of the lost work the operator saw and confirmed as ended. Anything lost
  // since then is sent back, so the dashboard can ask again.
  const body = await c.req.json().catch(() => null) as { confirmedLostWork?: unknown } | null;
  const confirmedLostWork = Array.isArray(body?.confirmedLostWork)
    ? body.confirmedLostWork.filter((key): key is string => typeof key === "string")
    : [];
  const unconfirmed = upgradeBatchService.getUnconfirmedLostWork(id, confirmedLostWork);
  if (unconfirmed.length > 0) {
    return c.json({
      error: new upgradeBatchService.UnconfirmedLostWorkError(unconfirmed).message,
      upgradeUnknownSystems: unconfirmed,
    }, 409);
  }
  if (targetIds.some((targetId) =>
    updateService.getActiveOperation(targetId) || upgradeBatchService.getQueuedOrRunningOperation(targetId))) {
    return c.json({ error: "An operation is already queued or running on a system that runs the script" }, 409);
  }
  const jobId = startJob(targetIds, async () => {
    try {
      const result = await upgradeBatchService.runPendingGroupPostUpgradeScript(id, { confirmedLostWork });
      return {
        status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
        output: result.output,
      };
    } catch (error) {
      return { status: "failed", output: error instanceof Error ? error.message : String(error) };
    }
  });
  return c.json({ status: "started", jobId, systemId: targetIds[0], systemIds: targetIds });
});

// Run a custom action that the system offers (async)
updates.post("/systems/:id/custom-actions/:actionId/run", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const actionId = parseId(c.req.param("actionId"));
  if (!actionId) return c.json({ error: "Invalid custom action ID" }, 400);
  const readOnly = rejectReadOnly(c, id);
  if (readOnly) return readOnly;
  const scriptId = `custom:${actionId}`;
  if (!scriptService.getSystemCustomAction(id, scriptId)) {
    return c.json({ error: "This custom action is not available on this system" }, 404);
  }
  if (updateService.getActiveOperation(id) || upgradeBatchService.getQueuedOrRunningOperation(id)) {
    return c.json({ error: "An operation is already queued or running on this system" }, 409);
  }
  const jobId = startJob([id], async () => {
    const result = await updateService.runCustomAction(id, scriptId);
    return {
      status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
      output: result.output,
    };
  });
  return c.json({ status: "started", jobId });
});

// Remove unused packages on a system (async)
updates.post("/systems/:id/autoremove", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const readOnly = rejectReadOnly(c, id);
  if (readOnly) return readOnly;
  if (updateService.getAutoremoveSupport(id).supportedManagers.length === 0) {
    return c.json({ error: "Autoremove is not supported for this system" }, 400);
  }
  const jobId = startJob([id], async () => {
    const result = await updateService.applyAutoremove(id);
    return {
      status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
      output: result.output,
    };
  });
  return c.json({ status: "started", jobId });
});

// Full upgrade all packages on a system (async)
updates.post("/systems/:id/full-upgrade", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const readOnly = rejectReadOnly(c, id);
  if (readOnly) return readOnly;
  if (!updateService.supportsFullUpgrade(id)) {
    return c.json({ error: "Full upgrade is not supported for this system" }, 400);
  }
  const jobId = startJob([id], async () => {
    const result = await updateService.applyFullUpgradeAll(id);
    return {
      status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
      output: result.output,
    };
  });
  return c.json({ status: "started", jobId });
});

// Upgrade single package (async)
updates.post("/systems/:id/upgrade/:packageName", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const readOnly = rejectReadOnly(c, id);
  if (readOnly) return readOnly;
  const packageName = c.req.param("packageName");
  try {
    validatePackageName(packageName);
  } catch {
    return c.json({ error: "Invalid package name" }, 400);
  }
  try {
    updateService.validateSelectedPackageUpgradeRequest(id, [packageName]);
  } catch (error) {
    return c.json({ error: String(error instanceof Error ? error.message : error) }, 400);
  }
  const jobId = startJob([id], async () => {
    const result = await updateService.applyUpgradePackage(id, packageName);
    return {
      status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
      package: packageName,
      output: result.output,
    };
  });
  return c.json({ status: "started", jobId });
});

// Upgrade selected packages on a system (async)
updates.post("/systems/:id/upgrade-packages", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const readOnly = rejectReadOnly(c, id);
  if (readOnly) return readOnly;

  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  if (!Array.isArray(body.packageNames) || !body.packageNames.every((value) => typeof value === "string")) {
    return c.json({ error: "packageNames must be a non-empty array of strings" }, 400);
  }

  const onlyPkgManager = body.pkgManager;
  if (!isPkgManagerLimit(onlyPkgManager)) {
    return c.json({ error: "pkgManager must be a non-empty string" }, 400);
  }

  let normalizedPackageNames: string[];
  try {
    ({ packageNames: normalizedPackageNames } = updateService.validateSelectedPackageUpgradeRequest(
      id,
      body.packageNames as string[],
      onlyPkgManager,
    ));
  } catch (error) {
    return c.json({ error: String(error instanceof Error ? error.message : error) }, 400);
  }

  const jobId = startJob([id], async () => {
    const result = await updateService.applyUpgradePackages(id, normalizedPackageNames, { onlyPkgManager });
    return {
      status: result.cancelled ? "cancelled" : result.warning ? "warning" : result.success ? "success" : "failed",
      packageCount: normalizedPackageNames.length,
      packages: normalizedPackageNames,
      output: result.output,
    };
  });
  return c.json({ status: "started", jobId });
});

/**
 * The systems a refresh is limited to, or "all" for a request without a body or with `{}`.
 * Null for any other body, so a broken request for one system never checks all of them.
 */
function parseRefreshScope(text: string): number[] | "all" | null {
  if (!text.trim()) return "all";
  let body: Record<string, unknown> | null;
  try {
    body = asObject(JSON.parse(text));
  } catch {
    return null;
  }
  if (!body) return null;
  return Object.keys(body).length === 0 ? "all" : parseSystemIds(body.systemIds);
}

// Refresh all cache, or with `systemIds` only those systems. The known updates stay until
// each check replaces them: clearing them here would show every system as up to date while
// it is being checked.
updates.post("/cache/refresh", async (c) => {
  const scope = parseRefreshScope(await c.req.text());
  if (!scope) return c.json({ error: INVALID_SYSTEM_IDS }, 400);
  (scope === "all" ? updateService.checkAllSystems() : updateService.checkSystems(scope)).catch((error) => {
    logger.error("Cache refresh failed", { error: String(error) });
  });
  return c.json({ status: "refreshing" });
});

export default updates;
