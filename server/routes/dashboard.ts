import { Hono } from "hono";
import * as systemService from "../services/system-service";
import { withoutGloballyDisabledPkgManagers } from "../services/active-pkg-managers";
import * as cacheService from "../services/cache-service";
import * as updateService from "../services/update-service";
import * as upgradeBatchService from "../services/upgrade-batch-service";
import * as packageIssueService from "../services/package-manager-issue-service";
import * as customLinkService from "../services/custom-link-service";
import { isCustomLinksEnabled } from "../services/settings-service";
import { deriveDisplayedHostKeyStatus } from "../services/host-key-status";
import { parseServiceRestartInfo } from "../../shared/service-restart";
import { parsePackageManagerConfigs, type PackageManagerConfigs } from "../package-manager-configs";

const dashboard = new Hono();

function hasCheckIssue(lastCheck: updateService.LastCheckSummary | null | undefined): boolean {
  return lastCheck?.status === "failed" || lastCheck?.status === "warning";
}

function withLifecycle<T extends {
  osId?: string | null;
  osIdLike?: string | null;
  osName?: string | null;
  osVersion?: string | null;
  osVersionCodename?: string | null;
  osLifecycleDismissedKey?: string | null;
}>(system: T) {
  return {
    ...system,
    ...systemService.getOsLifecycle(system),
  };
}

function hasLifecycleWarning(system: { osLifecycleStatus?: string | null }): boolean {
  return (
    system.osLifecycleStatus === "eol" ||
    system.osLifecycleStatus === "approaching_eol" ||
    system.osLifecycleStatus === "support_ending" ||
    system.osLifecycleStatus === "support_ended"
  );
}

type DashboardSystemRow = ReturnType<typeof systemService.listSystemsWithUpdateCounts>[number];

// The columns /systems sends. An allowlist, so a new column, and above all a
// stored credential or host key, stays on the server until it is added here.
// Package manager settings are sent apart, by dashboardPackageManagerConfigs.
const DASHBOARD_SYSTEM_FIELDS = [
  "id", "sortOrder", "name", "hostname", "port", "credentialId", "proxyJumpSystemId",
  "authType", "username", "hostKeyVerificationEnabled", "trustedHostKeyAlgorithm",
  "trustedHostKeyFingerprintSha256", "hostKeyTrustedAt", "pkgManager", "detectedPkgManagers",
  "disabledPkgManagers", "pkgManagerSecretRefs", "autoHideKeptBackUpdates",
  "osId", "osIdLike", "osName", "osVersion", "osVersionCodename", "kernel", "hostnameRemote",
  "uptime", "uptimeSeconds", "arch", "cpuCores", "memory", "disk", "bootId",
  "rebootDismissedBootId", "rebootDismissedUptimeSeconds", "rebootDismissedAt",
  "osLifecycleDismissedKey", "osLifecycleDismissedAt", "rootUserBannerDismissed",
  "rootUserBannerDismissedHostKeyFingerprintSha256", "repositorySourceEditingEnabled",
  "excludeFromUpgradeAll", "readOnly", "dashboardGroupId", "dashboardOrder", "updatePriority",
  "hidden", "needsReboot", "serviceRestartCount", "serviceRestartSkipPatterns",
  "serviceRestartEnabled", "serviceRestartNeedrestart", "serviceRestartBannerDismissed",
  "serviceRestartWarningDismissed", "postUpgradePendingAt", "systemInfoUpdatedAt", "isReachable",
  "lastSeenAt", "createdAt", "updatedAt", "updateCount", "securityCount", "keptBackCount",
  "updateCountsByManager",
] as const satisfies ReadonlyArray<keyof DashboardSystemRow>;

function pickDashboardSystemFields(system: DashboardSystemRow) {
  const picked = {} as Pick<DashboardSystemRow, (typeof DASHBOARD_SYSTEM_FIELDS)[number]>;
  for (const field of DASHBOARD_SYSTEM_FIELDS) {
    (picked as Record<string, unknown>)[field] = system[field];
  }
  return picked;
}

// The raw settings can hold a custom manager's values, a secret saved as plain text before
// its field became a secret among them. The dashboard only reads the default upgrade modes.
// Sent as a JSON string, as the stored column always was.
function dashboardPackageManagerConfigs(value: string | null): string | null {
  const configs = parsePackageManagerConfigs(value);
  const picked: PackageManagerConfigs = {};
  if (configs?.apt?.defaultUpgradeMode) picked.apt = { defaultUpgradeMode: configs.apt.defaultUpgradeMode };
  if (configs?.dnf?.defaultUpgradeMode) picked.dnf = { defaultUpgradeMode: configs.dnf.defaultUpgradeMode };
  return Object.keys(picked).length > 0 ? JSON.stringify(picked) : null;
}

// Systems come in dashboard order. Hidden systems are left out unless asked for.
function listDashboardSystems(options: { includeHidden?: boolean } = {}) {
  return options.includeHidden
    ? systemService.listSystemsWithUpdateCounts()
    : systemService.listVisibleSystemsWithUpdateCounts();
}

dashboard.get("/stats", (c) => {
  const allSystems = listDashboardSystems();
  const lastChecks = updateService.getLatestCompletedChecks(
    allSystems.map((system) => system.id),
  );

  const systemsWithMeta = allSystems.map((s) => withLifecycle({
    ...s,
    lastCheck: lastChecks.get(s.id) ?? null,
    cacheAge: cacheService.getCacheAge(s.id),
    cacheTimestamp: cacheService.getCacheTimestamp(s.id),
    pkgManagerCheckedAt: cacheService.getPkgManagerCheckedAt(s.id),
    isStale: cacheService.isCacheStale(s.id),
    activeOperation: updateService.getActiveOperation(s.id) ?? upgradeBatchService.getQueuedOrRunningOperation(s.id),
  }));

  const total = systemsWithMeta.length;
  // Patch status, not support status: only EOL keeps a patched system out of this count.
  // A package manager that was never checked may have updates that nobody knows of yet.
  const upToDate = systemsWithMeta.filter(
    (s) =>
      s.updateCount === 0 &&
      s.isReachable === 1 &&
      !hasCheckIssue(s.lastCheck) &&
      s.osLifecycleStatus !== "eol" &&
      !Object.values(s.pkgManagerCheckedAt).includes(null)
  ).length;
  const needsUpdates = systemsWithMeta.filter(
    (s) => s.updateCount > 0 && !hasCheckIssue(s.lastCheck)
  ).length;
  const unreachable = systemsWithMeta.filter(
    (s) => s.isReachable === -1
  ).length;
  const checkIssues = systemsWithMeta.filter((s) => hasCheckIssue(s.lastCheck)).length;
  const totalUpdates = systemsWithMeta.reduce(
    (sum, s) => sum + s.updateCount,
    0
  );
  const needsReboot = systemsWithMeta.filter(
    (s) => s.needsReboot === 1
  ).length;
  const servicesNeedRestart = systemsWithMeta.filter(
    (s) => (s.serviceRestartCount ?? 0) > 0
  ).length;
  const lifecycleWarnings = systemsWithMeta.filter(hasLifecycleWarning).length;

  return c.json({
    stats: {
      total,
      upToDate,
      needsUpdates,
      unreachable,
      checkIssues,
      totalUpdates,
      needsReboot,
      servicesNeedRestart,
      lifecycleWarnings,
    },
  });
});

dashboard.get("/upgrade-batches/:id/progress", (c) => {
  const batchId = Number(c.req.param("id"));
  if (!Number.isSafeInteger(batchId) || batchId <= 0) return c.json({ error: "Invalid batch ID" }, 400);
  const progress = upgradeBatchService.getUpgradeBatchProgress(batchId);
  if (!progress) return c.json({ error: "Upgrade batch not found" }, 404);
  return c.json(progress);
});

dashboard.get("/systems", (c) => {
  // `scope=all` adds hidden systems, so the dashboard search can find them.
  const allSystems = listDashboardSystems({ includeHidden: c.req.query("scope") === "all" });
  const systemIds = allSystems.map((system) => system.id);
  const lastChecks = updateService.getLatestCompletedChecks(systemIds);
  const issueCounts = packageIssueService.getVisiblePackageManagerIssueCounts(systemIds);
  const customLinks = isCustomLinksEnabled()
    ? customLinkService.listSystemsCustomLinks(allSystems)
    : new Map<number, never[]>();

  const systemsWithMeta = allSystems.map((s) => withLifecycle({
    ...pickDashboardSystemFields(withoutGloballyDisabledPkgManagers(s)),
    pkgManagerConfigs: dashboardPackageManagerConfigs(s.pkgManagerConfigs),
    serviceRestartInfo: parseServiceRestartInfo(s.serviceRestartInfo),
    // The same status, jump host and issue count as GET /api/systems, for the cards and the search.
    hostKeyStatus: deriveDisplayedHostKeyStatus(s as Record<string, unknown>, lastChecks.get(s.id) ?? null),
    proxyJumpChain: systemService.getProxyJumpChain({ proxyJumpSystemId: s.proxyJumpSystemId }),
    connectionKey: systemService.getConnectionKey(s),
    packageIssueCount: issueCounts.get(s.id) ?? 0,
    // Tells the dashboard which systems its Autoremove action can offer.
    autoremoveSupport: updateService.getAutoremoveSupport(s.id),
    customLinks: customLinks.get(s.id) ?? [],
    lastCheck: lastChecks.get(s.id) ?? null,
    cacheAge: cacheService.getCacheAge(s.id),
    cacheTimestamp: cacheService.getCacheTimestamp(s.id),
    pkgManagerCheckedAt: cacheService.getPkgManagerCheckedAt(s.id),
    isStale: cacheService.isCacheStale(s.id),
    activeOperation: updateService.getActiveOperation(s.id) ?? upgradeBatchService.getQueuedOrRunningOperation(s.id),
  }));

  return c.json({ systems: systemsWithMeta });
});

export default dashboard;
