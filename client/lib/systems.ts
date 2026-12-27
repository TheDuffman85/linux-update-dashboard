import { useCallback, useEffect, useRef } from "react";
import { queryOptions, useQueries, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, pollJob } from "./client";
import type { PackageManagerConfigs, PackageManagerSecretRefs } from "./package-manager-configs";
import type { HostKeyStatus } from "./host-key-status";
import { CUSTOM_LINKS_QUERY_KEY, type SystemCustomLink, type SystemCustomLinkChoices } from "./custom-links";
import type { ServiceRestartInfo, ServiceRestartScanProblem } from "../../shared/service-restart";
import type { DashboardGroupColor } from "../../shared/dashboard-group-colors";
import type { ContainerDetectionWarning } from "../../shared/containers";
import type { ManagerCounts } from "../../shared/manager-counts";

export interface ActiveOperation {
  type: "check" | "autoremove" | "upgrade_all" | "full_upgrade_all" | "upgrade_package" | "reboot" | "restart_services" | "package_manager_repair" | "post_upgrade" | "group_pre_upgrade" | "group_post_upgrade" | "custom_action";
  /** The custom action that runs, for `custom_action`, or the group script for a group script. */
  scriptId?: string;
  startedAt: string;
  phase?: "queued" | "reconnecting" | "rechecking";
  packageName?: string;
  /** For a group script, the group's name. */
  packageNames?: string[];
  cancelRequested?: boolean;
}

export interface LastCheckSummary {
  status: "success" | "warning" | "failed";
  error: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface System {
  id: number;
  sortOrder: number;
  name: string;
  hostname: string;
  port: number;
  credentialId: number | null;
  proxyJumpSystemId: number | null;
  authType: string;
  username: string;
  hostKeyVerificationEnabled: number;
  approvedHostKey: string | null;
  trustedHostKeyAlgorithm: string | null;
  trustedHostKeyFingerprintSha256: string | null;
  hostKeyTrustedAt: string | null;
  hostKeyStatus: HostKeyStatus;
  proxyJumpChain: Array<{ id: number; name: string }>;
  /** Names the machine that the connection settings lead to. Only the dashboard's list has it. */
  connectionKey?: string;
  pkgManager: string | null;
  detectedPkgManagers: string[] | null;
  /** 1 when a detection script changed since, so the next check detects them again. */
  pkgManagersDetectionStale?: number;
  disabledPkgManagers: string[] | null;
  pkgManagerConfigs: PackageManagerConfigs | null;
  pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
  autoHideKeptBackUpdates: number;
  osId: string | null;
  osIdLike: string | null;
  osName: string | null;
  osVersion: string | null;
  osVersionCodename: string | null;
  osLifecycleStatus: "supported" | "support_ending" | "support_ended" | "approaching_eol" | "eol" | "unknown" | "disabled";
  osLifecycleEolDate: string | null;
  osLifecycleDaysUntilEol: number | null;
  osLifecycleSupportEndDate: string | null;
  osLifecycleDaysUntilSupportEnd: number | null;
  osLifecycleLabel: string;
  osLifecycleDismissedKey: string | null;
  osLifecycleDismissedAt: string | null;
  osLifecycleBannerDismissed: boolean;
  kernel: string | null;
  hostnameRemote: string | null;
  uptime: string | null;
  uptimeSeconds: number | null;
  arch: string | null;
  cpuCores: string | null;
  memory: string | null;
  disk: string | null;
  bootId: string | null;
  rebootDismissedBootId: string | null;
  rebootDismissedUptimeSeconds: number | null;
  rebootDismissedAt: string | null;
  rootUserBannerDismissed: number;
  rootUserBannerDismissedHostKeyFingerprintSha256: string | null;
  excludeFromUpgradeAll: number;
  dashboardGroupId: number | null;
  dashboardOrder: number;
  updatePriority: number;
  hidden: number;
  repositorySourceEditingEnabled: number;
  /** 1 when the dashboard only checks the system and never changes it. */
  readOnly: number;
  needsReboot: number;
  /** Latest scan for services running replaced files; null when not collected. */
  serviceRestartInfo: ServiceRestartInfo | null;
  /** Flagged services not on the skip list; without a known init system, affected programs. */
  serviceRestartCount: number;
  /** The system's own skip list; null uses the defaults. */
  serviceRestartSkipPatterns: string[] | null;
  /** 1 when each refresh scans for services that need a restart. */
  serviceRestartEnabled: number;
  /** 1 when the scan also asks needrestart, if installed. */
  serviceRestartNeedrestart: number;
  /** True when the system restarts services with a custom script instead of the built-in one. */
  serviceRestartCustomScript?: boolean;
  /** 1 when the notice that offers the scan was dismissed for this system. */
  serviceRestartBannerDismissed: number;
  /** The scan problem whose warning was dismissed; null when none was. */
  serviceRestartWarningDismissed: ServiceRestartScanProblem | null;
  postUpgradePendingAt: string | null;
  isReachable: number;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
  updateCount: number;
  securityCount: number;
  keptBackCount: number;
  /** The updates per package manager that has any. Only the dashboard's list has it. */
  updateCountsByManager?: ManagerCounts;
  lastCheck: LastCheckSummary | null;
  cacheAge: string | null;
  cacheTimestamp?: string | null;
  /** When each active package manager was last checked. Null for those that never were. */
  pkgManagerCheckedAt?: Record<string, string | null>;
  isStale?: boolean;
  activeOperation?: ActiveOperation | null;
  supportsFullUpgrade?: boolean;
  autoremoveSupport?: {
    supportedManagers: string[];
    skippedManagers: string[];
  };
  packageIssueCount?: number;
  scriptOverrides: Record<string, string>;
  /** Whether a pre- or post-upgrade script applies, from an assignment or the default. */
  upgradeScripts?: { pre: boolean; post: boolean };
  /** Custom actions the system offers in its menu. */
  customActions?: CustomActionSummary[];
  /** Custom links the system offers, filled in with its values. */
  customLinks?: SystemCustomLink[];
  /** Active managers with a package details script: the built-in ones and custom ones that have one. */
  packageInfoManagers?: string[];
  /** Changes whenever the server drops this system's cached package details. */
  packageInfoVersion?: string;
  /** Changes whenever the installed packages do; see useInstalledPackages. */
  installedPackagesVersion?: string;
}

export interface DashboardGroup {
  id: number;
  name: string;
  sortOrder: number;
  updatePriority: number;
  /** The color the group is marked with on the dashboard, or null for none. */
  color?: DashboardGroupColor | null;
  /** Runs once on `preUpgradeSystemId` before a batch upgrades the group's systems. */
  preUpgradeScriptId?: string | null;
  preUpgradeSystemId?: number | null;
  /** 1 when the pre-upgrade script runs on each of the group's systems in the batch instead. */
  preUpgradeAllSystems?: number;
  /** Runs once on `postUpgradeSystemId` after the group's upgrades in a batch. */
  postUpgradeScriptId?: string | null;
  postUpgradeSystemId?: number | null;
  /** 1 when the post-upgrade script runs on each of the group's systems in the batch instead. */
  postUpgradeAllSystems?: number;
  /** Set while the group's post-upgrade script still has to run. */
  postUpgradePendingAt?: string | null;
  /** The systems of the batches that still need it; running it from the dashboard covers only these. */
  postUpgradePendingSystems?: string[];
  /**
   * Systems whose upgrade may still be running because the dashboard lost track of
   * it. No batch runs the post-upgrade script until it runs from the dashboard or
   * the warning is dismissed.
   */
  upgradeUnknownSystems?: DashboardGroupLostWork[];
  createdAt: string;
  updatedAt: string;
}

/** Work on a group's system that the dashboard lost track of, so it may still be running. */
export interface DashboardGroupLostWork {
  systemId: number;
  name: string;
  kind: "upgrade" | "script";
  /** Sent back when the operator confirms that this work has ended. */
  key: string;
}

/** A group script, run once on `systemId` or with `allSystems` on each of the group's systems in a batch. */
export type DashboardGroupScriptAssignment =
  | { scriptId: string; systemId: number; allSystems?: false }
  | { scriptId: string; allSystems: true; systemId?: undefined };

export interface DashboardGroupConfig {
  groups: DashboardGroup[];
  ungroupedSortOrder: number;
  ungroupedUpdatePriority: number;
}

export interface CachedUpdate {
  id: number;
  systemId: number;
  pkgManager: string;
  packageName: string;
  currentVersion: string | null;
  newVersion: string | null;
  /** Shown instead of the versions, which are image IDs for containers. */
  currentVersionLabel?: string | null;
  newVersionLabel?: string | null;
  architecture: string | null;
  repository: string | null;
  isSecurity: number;
  isKeptBack: number;
  cachedAt: string;
}

export interface InstalledPackage {
  id: number;
  systemId: number;
  pkgManager: string;
  packageName: string;
  currentVersion: string;
  architecture: string | null;
  repository: string | null;
  /** One-line description from the last inventory listing, when the manager provides one. */
  summary: string | null;
  cachedAt: string;
}

export interface PackageInfoDetails {
  name: string | null;
  version: string | null;
  architecture: string | null;
  summary: string | null;
  description: string | null;
  /** Always an http(s) URL when set. */
  homepage: string | null;
  license: string | null;
  maintainer: string | null;
  installedSize: string | null;
  downloadSize: string | null;
  repository: string | null;
}

export interface PackageInfo {
  pkgManager: string;
  packageName: string;
  details: PackageInfoDetails;
  raw: string;
  fetchedAt: string;
}

/** The current version to show. */
export function shownCurrentVersion(update: Pick<CachedUpdate, "currentVersion" | "currentVersionLabel">): string {
  return update.currentVersionLabel || update.currentVersion || "";
}

/** The new version to show. Requests that identify the update need `newVersion` itself. */
export function shownNewVersion(update: Pick<CachedUpdate, "newVersion" | "newVersionLabel">): string {
  return update.newVersionLabel || update.newVersion || "";
}

/** Lookup key for the inventory summary of a package. */
export function packageSummaryKey(pkgManager: string, packageName: string): string {
  return `${pkgManager}\0${packageName}`;
}

export function buildPackageSummaryMap(installedPackages: InstalledPackage[]): Map<string, string> {
  const summaries = new Map<string, string>();
  for (const pkg of installedPackages) {
    if (!pkg.summary) continue;
    const key = packageSummaryKey(pkg.pkgManager, pkg.packageName);
    // Multi-arch rows share a name; the first summary is as good as any.
    if (!summaries.has(key)) summaries.set(key, pkg.summary);
  }
  return summaries;
}

export interface HiddenUpdate {
  id: number;
  systemId: number;
  pkgManager: string;
  packageName: string;
  currentVersion: string | null;
  newVersion: string | null;
  /** Shown instead of the versions, which are image IDs for containers. */
  currentVersionLabel?: string | null;
  newVersionLabel?: string | null;
  architecture: string | null;
  repository: string | null;
  isSecurity: number;
  isKeptBack: number;
  hideReason: "manual" | "kept_back";
  active: number;
  lastMatchedAt: string;
  inactiveSince: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PackageManagerIssue {
  id: number;
  systemId: number;
  pkgManager: string;
  issueKey: string;
  title: string;
  message: string;
  repairCommand: string | null;
  active: number;
  dismissedBootId: string | null;
  dismissedUptimeSeconds: number | null;
  dismissedAt: string | null;
  detectedAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ActivityStepStatus = "success" | "warning" | "failed" | "started" | "cancelled";

export interface ActivityStep {
  label: string | null;
  pkgManager: string;
  command: string;
  output: string | null;
  error: string | null;
  status: ActivityStepStatus;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface HistoryEntry {
  id: number;
  systemId: number;
  action: string;
  pkgManager: string;
  packageCount: number | null;
  packages: string | null;
  packagesList: string[];
  command: string | null;
  steps: ActivityStep[] | null;
  status: string;
  output: string | null;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface PotentialCommandEntry {
  id: string;
  category: "detection" | "system_info" | "check" | "list_installed_packages" | "package_info" | "repair_issue" | "autoremove" | "upgrade_all" | "full_upgrade_all" | "upgrade_selected" | "reboot" | "restart_services" | "pre_upgrade" | "post_upgrade" | "custom_action";
  label: string;
  purpose: string;
  pkgManager: string | null;
  command: string;
  sourceCommand?: string;
  sudoersSafety?: "exact" | "package_placeholder" | "read_only_wildcard" | "unsafe";
  requiresWildcard?: boolean;
  requiresPasswordLauncher?: boolean;
  warnings?: string[];
}

export interface CommandReferenceWarning {
  id: string;
  category: PotentialCommandEntry["category"];
  label: string;
  pkgManager: string | null;
  message: string;
  command?: string;
}

export interface CommandReference {
  exact: PotentialCommandEntry[];
  sudoers: PotentialCommandEntry[];
  warnings: CommandReferenceWarning[];
}

export interface SudoersPreviewWarning extends CommandReferenceWarning {}

export interface SudoersPreview {
  username: string;
  filePath: string;
  required: boolean;
  resolution: "resolved" | "fallback";
  resolutionError: string | null;
  content: string;
  warnings: SudoersPreviewWarning[];
}

export type RepositorySourceFormat = "apt-list" | "deb822" | "ini" | "plain";

export type RepositorySourceEditBlockedReason =
  | "disabled"
  | "unsupported"
  | "unreadable"
  | "truncated"
  | "redacted"
  | "encoding"
  | "too_large"
  | "path";

export interface RepositorySourceFile {
  path: string;
  format: RepositorySourceFormat;
  pkgManagers: string[];
  readable: boolean;
  content: string | null;
  truncated: boolean;
  redacted: boolean;
  sha256: string | null;
  editable: boolean;
  editBlockedReason: RepositorySourceEditBlockedReason | null;
}

export interface RepositorySources {
  pkgManagers: string[];
  unsupportedPkgManagers: string[];
  editingEnabled: boolean;
  files: RepositorySourceFile[];
  fetchedAt: string;
}

export interface SaveRepositorySourceResult {
  file: RepositorySourceFile;
  changed: boolean;
  diff: string;
}

export interface ApprovedHostKeyApproval {
  systemId?: number;
  role: "jump" | "target";
  host: string;
  port: number;
  algorithm: string;
  fingerprintSha256: string;
  rawKey: string;
}

export function getApprovedHostKeyInvalidationSystemIds(
  approvedHostKeys: ApprovedHostKeyApproval[] | undefined,
): number[] {
  const systemIds = new Set<number>();
  for (const approvedHostKey of approvedHostKeys ?? []) {
    if (typeof approvedHostKey.systemId === "number") {
      systemIds.add(approvedHostKey.systemId);
    }
  }
  return [...systemIds];
}

export interface SystemDetailResponse {
  system: System;
  updates: CachedUpdate[];
  /** Left out by fetchSystemDetail; useInstalledPackages loads them. */
  installedPackages?: InstalledPackage[];
  hiddenUpdates: HiddenUpdate[];
  packageIssues: PackageManagerIssue[];
  history: HistoryEntry[];
  commandReference: CommandReference;
}

export function useSystems() {
  return useQuery({
    queryKey: ["systems"],
    queryFn: () =>
      apiFetch<{ systems: System[] }>("/systems").then((r) => r.systems),
    refetchInterval: (query) => {
      const hasActiveOps = query.state.data?.some((s) => s.activeOperation);
      return hasActiveOps ? 3000 : 30_000;
    },
  });
}

export function useVisibleSystems() {
  return useQuery({
    queryKey: ["systems", "visible"],
    queryFn: () =>
      apiFetch<{ systems: System[] }>("/systems?scope=visible").then((r) => r.systems),
    refetchInterval: (query) => {
      const hasActiveOps = query.state.data?.some((s) => s.activeOperation);
      return hasActiveOps ? 3000 : 30_000;
    },
  });
}

// Polled every few seconds during an operation, so it leaves out the installed
// packages, which can run into the thousands; useInstalledPackages loads them.
function fetchSystemDetail(id: number) {
  return apiFetch<SystemDetailResponse>(`/systems/${id}?installedPackages=0`);
}

/**
 * The system's installed packages, fetched again only when their version from
 * the system detail changes rather than on every poll of it.
 */
export function useInstalledPackages(id: number, version: string | undefined) {
  return useQuery({
    // Outside the ["system", id] prefix: the version, not invalidations, decides refetches.
    queryKey: ["installed-packages", id, version ?? null],
    enabled: version !== undefined,
    queryFn: () =>
      apiFetch<{ installedPackages: InstalledPackage[] }>(`/systems/${id}/installed-packages`)
        .then((response) => response.installedPackages),
    staleTime: Infinity,
    // Keep showing the previous list of this system while a new version loads.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === id ? previous : undefined,
  });
}

/** Whether a request failed because what it asked for does not exist (any more). */
export function isNotFoundError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

function systemDetailQuery(id: number) {
  return queryOptions({
    queryKey: ["system", id],
    queryFn: () => fetchSystemDetail(id),
    // A missing system stays missing: say so at once instead of retrying.
    retry: (failureCount, error) => !isNotFoundError(error) && failureCount < 1,
    refetchInterval: (query) => {
      const op = query.state.data?.system?.activeOperation;
      return op ? 3000 : 30_000;
    },
  });
}

export function useSystem(id: number, options?: { enabled?: boolean }) {
  return useQuery({ ...systemDetailQuery(id), enabled: options?.enabled ?? true });
}

/** The available updates of several systems, by system. Those still loading are left out. */
export function useAvailableUpdates(systemIds: number[]): Map<number, CachedUpdate[]> {
  return useQueries({
    queries: systemIds.map(systemDetailQuery),
    combine: (results) => new Map(results.flatMap(({ data }, index) =>
      data ? [[systemIds[index], data.updates] as const] : []
    )),
  });
}

/**
 * Fetches a system's current, complete record. The dashboard's systems lack the
 * fields the system form needs, so it loads one this way before editing it.
 */
export function useFetchSystem() {
  const qc = useQueryClient();
  return useCallback(
    async (id: number): Promise<System> =>
      (await qc.fetchQuery({ queryKey: ["system", id], queryFn: () => fetchSystemDetail(id), staleTime: 0 })).system,
    [qc],
  );
}

export function useSudoersPreview(id: number, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["system", id, "sudoers-preview"],
    enabled: options?.enabled ?? true,
    queryFn: () => apiFetch<SudoersPreview>(`/systems/${id}/sudoers-preview`),
  });
}

export function useRepositorySources(id: number, options?: { enabled?: boolean }) {
  return useQuery({
    // Kept outside the ["system", id] prefix so system invalidations do not
    // trigger another SSH read.
    queryKey: ["repository-sources", id],
    enabled: options?.enabled ?? true,
    queryFn: () => apiFetch<RepositorySources>(`/systems/${id}/repository-sources`),
    // Each fetch opens an SSH session: read fresh when the modal opens, then
    // only on demand.
    staleTime: Infinity,
    refetchOnMount: "always",
    retry: false,
  });
}

export interface PackageInfoTarget {
  pkgManager: string;
  packageName: string;
}

export function packageInfoQueryKey(
  systemId: number,
  target: PackageInfoTarget | null,
  detailsVersion: string | null = null,
) {
  // Outside the ["system", id] prefix so system refreshes do not start SSH lookups.
  // The server's details version (System.packageInfoVersion) is part of the key
  // instead: it changes whenever the server drops this system's cached details.
  return ["package-info", systemId, target?.pkgManager ?? null, target?.packageName ?? null, detailsVersion] as const;
}

export function fetchPackageInfo(
  systemId: number,
  target: PackageInfoTarget,
  options: { refresh?: boolean } = {},
): Promise<PackageInfo> {
  const params = new URLSearchParams({ pkgManager: target.pkgManager, package: target.packageName });
  if (options.refresh) params.set("refresh", "1");
  return apiFetch<PackageInfo>(`/systems/${systemId}/package-info?${params.toString()}`);
}

export function usePackageInfo(
  systemId: number,
  target: PackageInfoTarget | null,
  detailsVersion: string | null = null,
) {
  return useQuery({
    queryKey: packageInfoQueryKey(systemId, target, detailsVersion),
    enabled: target !== null,
    queryFn: () => fetchPackageInfo(systemId, target!),
    // Each fetch can open an SSH session; the server also caches lookups.
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
}

export function useSaveRepositorySource(systemId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { path: string; content: string; baseSha256: string; dryRun?: boolean }) =>
      apiFetch<SaveRepositorySourceResult>(`/systems/${systemId}/repository-sources`, {
        method: "PUT",
        body: JSON.stringify(data),
      }),
    onSuccess: async (result, vars) => {
      if (vars.dryRun) return;
      qc.setQueryData<RepositorySources>(["repository-sources", systemId], (previous) =>
        previous
          ? {
              ...previous,
              files: previous.files.map((file) => (file.path === result.file.path ? result.file : file)),
            }
          : previous,
      );
      // The edit is recorded in the activity history.
      await qc.invalidateQueries({ queryKey: ["system", systemId] });
    },
  });
}

export function useCreateSystem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      name: string;
      hostname: string;
      port: number;
      credentialId: number;
      proxyJumpSystemId?: number | null;
      hostKeyVerificationEnabled?: boolean;
      validatedConfigToken?: string;
      sudoPassword?: string;
      disabledPkgManagers?: string[];
      detectedPkgManagers?: string[];
      /** The revision the detection result came with; lets saving it clear a pending re-detection. */
      detectionRevision?: string;
      /** Has the next update check detect the managers again. */
      redetectPkgManagers?: boolean;
      pkgManagerConfigs?: PackageManagerConfigs | null;
      pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
      autoHideKeptBackUpdates?: boolean;
      excludeFromUpgradeAll?: boolean;
      hidden?: boolean;
      repositorySourceEditingEnabled?: boolean;
      serviceRestartEnabled?: boolean;
      serviceRestartNeedrestart?: boolean;
      readOnly?: boolean;
      scriptOverrides?: Record<string, string | null | undefined>;
      /** The custom links to offer, and their order; left out, those of the system it duplicates. */
      customLinks?: SystemCustomLinkChoices;
      sourceSystemId?: number;
      /** The dashboard group to add the system to; Ungrouped when left out. */
      dashboardGroupId?: number;
      checkForUpdates?: boolean;
    }) => apiFetch<{ id: number }>("/systems", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["credentials"] });
      await qc.invalidateQueries({ queryKey: CUSTOM_LINKS_QUERY_KEY });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useUpdateSystem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...data }: {
      id: number;
      name: string;
      hostname: string;
      port: number;
      credentialId: number;
      proxyJumpSystemId?: number | null;
      hostKeyVerificationEnabled?: boolean;
      validatedConfigToken?: string;
      sudoPassword?: string;
      disabledPkgManagers?: string[];
      detectedPkgManagers?: string[];
      /** The revision the detection result came with; lets saving it clear a pending re-detection. */
      detectionRevision?: string;
      /** Has the next update check detect the managers again. */
      redetectPkgManagers?: boolean;
      pkgManagerConfigs?: PackageManagerConfigs | null;
      pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
      removedPkgManagers?: string[];
      autoHideKeptBackUpdates?: boolean;
      excludeFromUpgradeAll?: boolean;
      hidden?: boolean;
      repositorySourceEditingEnabled?: boolean;
      serviceRestartEnabled?: boolean;
      serviceRestartNeedrestart?: boolean;
      readOnly?: boolean;
      /** The script overrides to change, with null for one to remove; the others stay. */
      scriptOverrideChanges?: Record<string, string | null>;
      /** The custom links to offer, and their order; left out, they stay. */
      customLinks?: SystemCustomLinkChoices;
    }) => apiFetch(`/systems/${id}`, { method: "PUT", body: JSON.stringify(data) }),
    onSuccess: async (_data, vars) => {
      // They list which systems use them, also as a secret or registry login.
      await qc.invalidateQueries({ queryKey: ["credentials"] });
      await qc.invalidateQueries({ queryKey: CUSTOM_LINKS_QUERY_KEY });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
      await qc.invalidateQueries({ queryKey: ["system", vars.id] });
      // Which repository source files are editable is decided by the server.
      await qc.invalidateQueries({ queryKey: ["repository-sources", vars.id] });
      // The host, credential, or jump host may have changed, and other systems can
      // connect through this one, so drop every system's cached package details.
      qc.removeQueries({ queryKey: ["package-info"] });
    },
  });
}

/**
 * Saves which package managers a system uses and their settings, and changes to its scripts
 * and custom links. A field left out stays.
 */
export function useUpdateSystemPackageManagers() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...data }: {
      id: number;
      disabledPkgManagers?: string[];
      detectedPkgManagers?: string[];
      /** The revision the detection result came with; lets saving it clear a pending re-detection. */
      detectionRevision?: string;
      /** Has the next update check detect the managers again. */
      redetectPkgManagers?: boolean;
      pkgManagerConfigs?: PackageManagerConfigs | null;
      pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
      /** Managers whose settings, secret assignments, disabled mark and script overrides are dropped. */
      removedPkgManagers?: string[];
      /** The script overrides to change, with null for one to remove; the others stay. */
      scriptOverrideChanges?: Record<string, string | null>;
      /** The custom links to offer, and their order; left out, they stay. */
      customLinks?: SystemCustomLinkChoices;
    }) => apiFetch(`/systems/${id}/package-managers`, { method: "PUT", body: JSON.stringify(data) }),
    onSuccess: async (_data, vars) => {
      await qc.invalidateQueries({ queryKey: ["credentials"] });
      await qc.invalidateQueries({ queryKey: CUSTOM_LINKS_QUERY_KEY });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
      await qc.invalidateQueries({ queryKey: ["system", vars.id] });
      // The repository sources and package details shown follow the active managers.
      await qc.invalidateQueries({ queryKey: ["repository-sources", vars.id] });
      qc.removeQueries({ queryKey: ["package-info"] });
    },
  });
}

/**
 * Polls like the dashboard's systems, so a warning a batch leaves on a group shows up
 * without a reload, and fetches once more when the last operation ends.
 */
export function useDashboardGroups(hasActiveOps = false) {
  const qc = useQueryClient();
  const wasActive = useRef(hasActiveOps);
  useEffect(() => {
    if (wasActive.current && !hasActiveOps) {
      void qc.invalidateQueries({ queryKey: ["dashboard-groups"] });
    }
    wasActive.current = hasActiveOps;
  }, [hasActiveOps, qc]);
  return useQuery({
    queryKey: ["dashboard-groups"],
    queryFn: () => apiFetch<DashboardGroupConfig>("/systems/dashboard-groups"),
    refetchInterval: hasActiveOps ? 3000 : 30_000,
  });
}

function invalidateDashboardGroupQueries(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: ["dashboard-groups"] });
  void qc.invalidateQueries({ queryKey: ["systems"] });
  void qc.invalidateQueries({ queryKey: ["system"] });
  void qc.invalidateQueries({ queryKey: ["dashboard"] });
}

export function useCreateDashboardGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      apiFetch<{ id: number }>("/systems/dashboard-groups", {
        method: "POST",
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useUpdateDashboardGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      groupId,
      name,
      color,
    }: {
      groupId: number;
      name: string;
      /** Null clears the color; leaving it out keeps the current one. */
      color?: DashboardGroupColor | null;
    }) =>
      apiFetch(`/systems/dashboard-groups/${groupId}`, {
        method: "PUT",
        body: JSON.stringify(color === undefined ? { name } : { name, color }),
      }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useUpdateDashboardGroupPriority() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      groupId,
      updatePriority,
    }: {
      groupId: number | null;
      updatePriority: number;
    }) =>
      apiFetch("/systems/dashboard-groups/update-priority", {
        method: "PUT",
        body: JSON.stringify({ groupId, updatePriority }),
      }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useUpdateSystemPriority() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      systemId,
      updatePriority,
    }: {
      systemId: number;
      updatePriority: number;
    }) =>
      apiFetch(`/systems/${systemId}/update-priority`, {
        method: "PUT",
        body: JSON.stringify({ updatePriority }),
      }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useUpdateDashboardGroupScripts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      groupId,
      preUpgrade,
      postUpgrade,
    }: {
      groupId: number;
      preUpgrade: DashboardGroupScriptAssignment | null;
      postUpgrade: DashboardGroupScriptAssignment | null;
    }) =>
      apiFetch(`/systems/dashboard-groups/${groupId}/scripts`, {
        method: "PUT",
        body: JSON.stringify({ preUpgrade, postUpgrade }),
      }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useRunGroupPostUpgradeScript() {
  const qc = useQueryClient();
  return useMutation({
    /**
     * `confirmedLostWork` holds the keys of the lost work the operator confirmed as
     * ended. The server refuses with 409 and the current list when anything else is lost.
     */
    mutationFn: async ({ groupId, confirmedLostWork }: { groupId: number; confirmedLostWork: string[] }) => {
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(
        `/systems/dashboard-groups/${groupId}/post-upgrade-script/run`,
        { method: "POST", body: JSON.stringify({ confirmedLostWork }) },
      );
      return pollJob<{ status: string; output: string }>(jobId, 3000);
    },
    onSettled: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useDismissGroupPostUpgradePending() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (groupId: number) =>
      apiFetch(`/systems/dashboard-groups/${groupId}/dismiss-post-upgrade-pending`, { method: "POST" }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useDeleteDashboardGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (groupId: number) =>
      apiFetch(`/systems/dashboard-groups/${groupId}`, { method: "DELETE" }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useReorderDashboardGroups() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (groupKeys: Array<number | "ungrouped">) =>
      apiFetch("/systems/dashboard-groups/reorder", {
        method: "PUT",
        body: JSON.stringify({ groupKeys }),
      }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

export function useUpdateSystemDashboardGroups() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (items: Array<{ systemId: number; groupId: number | null; dashboardOrder: number }>) =>
      apiFetch("/systems/dashboard-groups/systems", {
        method: "PUT",
        body: JSON.stringify({ items }),
      }),
    onSuccess: () => invalidateDashboardGroupQueries(qc),
  });
}

/** Saves the default upgrade mode of the systems, and returns those it could not be saved for. */
export function useUpdateSystemUpgradeMode() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ systemIds, fullUpgrade }: { systemIds: number[]; fullUpgrade: boolean }) => {
      const results = await Promise.allSettled(systemIds.map((systemId) =>
        apiFetch(`/systems/${systemId}/upgrade-mode`, {
          method: "PUT",
          body: JSON.stringify({ fullUpgrade }),
        })
      ));
      return results.flatMap((result, index) =>
        result.status === "rejected"
          ? [{
              systemId: systemIds[index],
              message: result.reason instanceof Error ? result.reason.message : String(result.reason),
            }]
          : []
      );
    },
    onSuccess: async (_failures, { systemIds }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["systems"] }),
        qc.invalidateQueries({ queryKey: ["dashboard"] }),
        ...systemIds.map((systemId) => qc.invalidateQueries({ queryKey: ["system", systemId] })),
      ]);
    },
  });
}

export function useUpdateSystemUpgradeAllExclusion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      systemId,
      excluded,
    }: {
      systemId: number;
      excluded: boolean;
    }) =>
      apiFetch(`/systems/${systemId}/upgrade-all-exclusion`, {
        method: "PUT",
        body: JSON.stringify({ excluded }),
      }),
    onSuccess: async (_data, vars) => {
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
      await qc.invalidateQueries({ queryKey: ["system", vars.systemId] });
    },
  });
}

export function useDeleteSystem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/systems/${id}`, { method: "DELETE" }),
    onSuccess: async (_data, id) => {
      qc.removeQueries({ queryKey: ["package-info"] });
      // Back must not lead to the deleted system's cached page.
      qc.removeQueries({ queryKey: ["system", id] });
      qc.removeQueries({ queryKey: ["repository-sources", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useRebootSystem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ success: boolean; message: string; blocked?: boolean }>(`/systems/${id}/reboot`, { method: "POST" }),
    onSuccess: async (_data, id) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
    },
  });
}

export interface RestartServicesResult {
  success: boolean;
  status: "success" | "warning" | "failed" | "cancelled";
  message: string;
  restarted: string[];
  failed: string[];
}

export function useRestartServices() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, services }: { id: number; services: string[] }) =>
      apiFetch<RestartServicesResult>(`/systems/${id}/restart-services`, {
        method: "POST",
        body: JSON.stringify({ services }),
      }),
    onSettled: async (_data, _error, { id }) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useSetServiceRestartEnabled() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      apiFetch<{ enabled: boolean }>(`/systems/${id}/service-restart`, {
        method: "PUT",
        body: JSON.stringify({ enabled }),
      }),
    onSuccess: async (_data, { id }) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

// The page saves banner dismissals late, so they can be undone. `keepalive` lets
// one that is saved while the page closes still reach the server.
export function useDismissServiceRestartWarning() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, problem }: { id: number; problem: ServiceRestartScanProblem }) =>
      apiFetch<{ status: string }>(`/systems/${id}/dismiss-service-restart-warning`, {
        method: "POST",
        keepalive: true,
        body: JSON.stringify({ problem }),
      }),
    onSuccess: async (_data, { id }) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
    },
  });
}

export function useDismissServiceRestartBanner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ status: string }>(`/systems/${id}/dismiss-service-restart-banner`, { method: "POST", keepalive: true }),
    onSuccess: async (_data, id) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
    },
  });
}

export function useUpdateServiceRestartSkipPatterns() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patterns }: { id: number; patterns: string[] | null }) =>
      apiFetch<{ patterns: string[] | null }>(`/systems/${id}/service-restart-skip-patterns`, {
        method: "PUT",
        body: JSON.stringify({ patterns }),
      }),
    onSuccess: async (_data, { id }) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useDismissNeedsReboot() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ status: string }>(`/systems/${id}/dismiss-needs-reboot`, { method: "POST", keepalive: true }),
    onSuccess: async (_data, id) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export interface CustomActionSummary {
  /** The number of the custom script, as in `custom:<id>`. */
  id: number;
  name: string;
  description: string | null;
}

export function useRunCustomAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ systemId, actionId }: { systemId: number; actionId: number }) => {
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(
        `/systems/${systemId}/custom-actions/${actionId}/run`,
        { method: "POST" },
      );
      return pollJob<{ status: string; output: string }>(jobId, 3000);
    },
    onSettled: async (_data, _error, { systemId }) => {
      await qc.invalidateQueries({ queryKey: ["system", systemId] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useRunPostUpgradeScript() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: number) => {
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(
        `/systems/${id}/post-upgrade-script/run`,
        { method: "POST" },
      );
      return pollJob<{ status: string; output: string }>(jobId, 3000);
    },
    onSettled: async (_data, _error, id) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useDismissPostUpgradePending() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ status: string }>(`/systems/${id}/dismiss-post-upgrade-pending`, { method: "POST", keepalive: true }),
    onSuccess: async (_data, id) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
    },
  });
}

export function useDismissRootUserBanner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ status: string }>(`/systems/${id}/dismiss-root-user-banner`, { method: "POST", keepalive: true }),
    onSuccess: async (_data, id) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
    },
  });
}

export function useDismissOsLifecycleWarning() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ status: string }>(`/systems/${id}/dismiss-os-lifecycle-warning`, { method: "POST", keepalive: true }),
    onSuccess: async (_data, id) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useSolvePackageIssue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ systemId, issueId }: { systemId: number; issueId: number }) => {
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(
        `/systems/${systemId}/package-issues/${issueId}/solve`,
        { method: "POST" },
      );
      return pollJob<{ status: string; output: string }>(jobId, 3000);
    },
    onSettled: async (_data, _error, vars) => {
      if (!vars) return;
      await qc.invalidateQueries({ queryKey: ["system", vars.systemId] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useDismissPackageIssue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ systemId, issueId }: { systemId: number; issueId: number }) =>
      apiFetch<{ status: string }>(
        `/systems/${systemId}/package-issues/${issueId}/dismiss`,
        { method: "POST", keepalive: true },
      ),
    onSuccess: async (_data, vars) => {
      await qc.invalidateQueries({ queryKey: ["system", vars.systemId] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useTestConnection() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      hostname: string;
      port: number;
      credentialId: number;
      proxyJumpSystemId?: number | null;
      hostKeyVerificationEnabled?: boolean;
      /** From an earlier test of the same connection: a host key approved there is not asked for again. */
      validatedConfigToken?: string;
      trustChallengeToken?: string;
      approvedHostKeys?: ApprovedHostKeyApproval[];
      systemId?: number;
      sourceSystemId?: number;
      /** Unsaved settings to detect the package managers with. */
      pkgManagerConfigs?: PackageManagerConfigs;
    }) =>
      apiFetch<{
        success: boolean;
        message: string;
        debugRef?: string;
        serverBanner?: string;
        detectedManagers?: string[];
        detectionWarnings?: ContainerDetectionWarning[];
        detectionRevision?: string;
        validatedConfigToken?: string;
        /**
         * What became of the system's approved host key: stored, or waiting in the token to be
         * saved with the system. Missing if an approval was lost, as when the login failed.
         */
        hostKeyApproval?: "stored" | "pending";
        trustChallengeToken?: string;
        hostKeyChallenges?: Array<{
          systemId?: number;
          role: "jump" | "target";
          host: string;
          port: number;
          algorithm: string;
          fingerprintSha256: string;
          rawKey: string;
        }>;
      }>(
        "/systems/test-connection",
        { method: "POST", body: JSON.stringify(data) }
      ),
    onSuccess: async (_data, vars) => {
      const systemIds = getApprovedHostKeyInvalidationSystemIds(vars.approvedHostKeys);
      if (!systemIds.length) return;

      await Promise.all(systemIds.map((id) =>
        qc.invalidateQueries({ queryKey: ["system", id] })
      ));
      await qc.invalidateQueries({ queryKey: ["systems"] });
    },
  });
}

export function useRevokeHostKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ status: string }>(`/systems/${id}/revoke-host-key`, {
        method: "POST",
      }),
    onSuccess: async (_data, id) => {
      await qc.invalidateQueries({ queryKey: ["system", id] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
    },
  });
}
