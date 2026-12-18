import { useState, useEffect, useMemo, useRef } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";
import { Layout } from "../components/Layout";
import { SearchField } from "../components/SearchField";
import { AgoLabel } from "../components/AgoLabel";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DashboardSummary } from "../components/dashboard/DashboardSummary";
import { DashboardSystemGroups, MaintenanceActions } from "../components/dashboard/DashboardSystemGroups";
import { GroupScriptsDialog } from "../components/dashboard/GroupScriptsModal";
import { UpgradeBatchBanner } from "../components/dashboard/UpgradeBatchBanner";
import { UpgradeSystemRow, type UpgradeSelection } from "../components/dashboard/UpgradeSystemRow";
import { FULL_SYSTEM_ACTIONS, SystemActionModals, type SystemAction } from "../components/systems/SystemActions";
import { ActivityIcon, AvailableUpdatesIcon, InstalledPackagesIcon, SYSTEM_SECTION_IDS } from "../components/SystemSectionIcons";
import { CustomLinksMenu } from "../components/systems/CustomLinksMenu";
import { useDashboardLinkLookup, useDashboardStats, useDashboardSystems } from "../lib/dashboard";
import { useCheckUpdates, useRefreshCache, useTrackedUpgradeBatch, useUpgradeAllBatch, type CheckUpdatesResult, type ExcludedPackage } from "../lib/updates";
import {
  useCreateDashboardGroup,
  useDashboardGroups,
  useDeleteDashboardGroup,
  useDismissGroupPostUpgradePending,
  useFetchSystem,
  useReorderDashboardGroups,
  useRebootSystem,
  useRunGroupPostUpgradeScript,
  useUpdateSystemDashboardGroups,
  useUpdateDashboardGroup,
  useUpdateDashboardGroupPriority,
  useUpdateSystemPriority,
  useUpdateSystemUpgradeAllExclusion,
  useUpdateSystemUpgradeMode,
} from "../lib/systems";
import type { DashboardGroup, DashboardGroupLostWork, System } from "../lib/systems";
import { ApiError } from "../lib/client";
import { useToast } from "../context/ToastContext";
import { useAuth } from "../context/AuthContext";
import { useUpgrade } from "../context/UpgradeContext";
import { useI18n } from "../lib/i18n";
import {
  dashboardSearchIncludesHidden,
  filterDashboardSystems,
  toggleDashboardStatusFilter,
} from "../lib/dashboard-search";
import { getLifecycleBadge } from "../lib/system-search";
import { getHostKeyStatusBadgeLabel } from "../lib/host-key-status";
import {
  DASHBOARD_GROUP_COLORS,
  dashboardGroupColorDisplay,
  dashboardGroupColorLabel,
  isDashboardGroupCustomColor,
} from "../lib/dashboard-group-colors";
import { deriveSystemUpdateState, getSystemStatusDotClass, hasGroupRecoveryWarning, isPostAutoremoveRecheck, isPostUpgradeRecheck, shouldClearLocalUpgrade } from "../lib/system-status";

/**
 * The systems the dashboard shows. Hidden systems are left out, except in Edit
 * mode, which arranges them too (they keep a group, position, and upgrade
 * priority), and for searches that look for them.
 */
export function selectDashboardSystems<T extends Pick<System, "hidden">>(
  systems: T[],
  { editMode, search }: { editMode: boolean; search: string },
): T[] {
  // Searching turns Edit mode off, as in DashboardSystemGroups.
  const editing = editMode && !search.trim();
  return editing || dashboardSearchIncludesHidden(search)
    ? systems
    : systems.filter((system) => system.hidden !== 1);
}

function compareDashboardOrder(a: System, b: System): number {
  const orderDiff = (a.dashboardOrder ?? 0) - (b.dashboardOrder ?? 0);
  if (orderDiff !== 0) return orderDiff;
  return a.name.localeCompare(b.name) || a.id - b.id;
}

export function compareUpgradeModalSystems(a: System, b: System): number {
  return (
    (a.updatePriority ?? 1) - (b.updatePriority ?? 1) ||
    compareDashboardOrder(a, b)
  );
}

type UpgradeModalGroup = {
  key: string;
  id: number | null;
  name: string;
  updatePriority: number;
  systems: System[];
};

export function compareUpgradeModalGroups(
  a: Pick<UpgradeModalGroup, "id" | "name" | "updatePriority">,
  b: Pick<UpgradeModalGroup, "id" | "name" | "updatePriority">,
  dashboardGroupSortById: ReadonlyMap<number, number>,
  ungroupedSortOrder: number,
): number {
  const aDashboardOrder =
    a.id === null
      ? ungroupedSortOrder
      : dashboardGroupSortById.get(a.id) ?? Number.MAX_SAFE_INTEGER;
  const bDashboardOrder =
    b.id === null
      ? ungroupedSortOrder
      : dashboardGroupSortById.get(b.id) ?? Number.MAX_SAFE_INTEGER;

  return (
    a.updatePriority - b.updatePriority ||
    aDashboardOrder - bDashboardOrder ||
    a.name.localeCompare(b.name)
  );
}

export type UpgradeScope = { groupId: number | null; name: string };

export function isSystemInUpgradeScope(
  system: Pick<System, "dashboardGroupId">,
  scope: UpgradeScope | null,
  knownGroupIds: ReadonlySet<number>,
): boolean {
  if (!scope) return true;
  if (scope.groupId === null) {
    return system.dashboardGroupId === null || !knownGroupIds.has(system.dashboardGroupId);
  }
  return system.dashboardGroupId === scope.groupId;
}

export function getGroupActionCandidates(
  systems: System[],
  scope: UpgradeScope,
  knownGroupIds: ReadonlySet<number>,
  action: "refresh" | "reboot",
  isUpgrading: (id: number) => boolean,
): System[] {
  return systems.filter((system) =>
    system.hidden !== 1 &&
    isSystemInUpgradeScope(system, scope, knownGroupIds) &&
    !system.activeOperation &&
    !isUpgrading(system.id) &&
    (action === "refresh" || (system.readOnly !== 1 && system.needsReboot === 1))
  );
}

export function runGroupMaintenanceTargets(
  systems: Array<Pick<System, "id">>,
  action: "refresh" | "reboot",
  run: {
    refresh: (id: number) => Promise<CheckUpdatesResult>;
    reboot: (id: number) => Promise<{ success: boolean; message: string }>;
  },
  messages: { refreshFailed: string; refreshWarning: string },
): Promise<PromiseSettledResult<string | null>[]> {
  return Promise.allSettled(systems.map(async (system) => {
    if (action === "refresh") {
      const result = await run.refresh(system.id);
      if (result.status === "failed" || result.status === "cancelled") {
        throw new Error(result.error || messages.refreshFailed);
      }
      return result.status === "warning" ? result.error || messages.refreshWarning : null;
    }
    const result = await run.reboot(system.id);
    if (!result.success) throw new Error(result.message);
    return null;
  }));
}

export function getGroupSelectionState(
  systemIds: number[],
  selectedSystemIds: number[],
  excludedPackages: Record<number, ExcludedPackage[]> = {},
): "all" | "some" | "none" {
  const selected = systemIds.filter((id) => selectedSystemIds.includes(id));
  if (selected.length === 0) return "none";
  return selected.length === systemIds.length && !selected.some((id) => excludedPackages[id]?.length) ? "all" : "some";
}

export function UpgradeModalGroupHeading({
  name,
  systemCount,
  updatePriority,
  selectionState,
  onToggleSelection,
}: {
  name: string;
  systemCount: number;
  updatePriority: number;
  selectionState?: "all" | "some" | "none";
  onToggleSelection?: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="mb-2 flex items-center gap-2">
      {selectionState && onToggleSelection && (
        <input
          type="checkbox"
          checked={selectionState === "all"}
          ref={(element) => {
            if (element) element.indeterminate = selectionState === "some";
          }}
          onChange={onToggleSelection}
          className="ml-1 shrink-0 rounded"
          aria-label={t(
            selectionState === "all"
              ? "pages.dashboard.deselectAllSystemsInName"
              : "pages.dashboard.selectAllSystemsInName",
            { name },
          )}
          title={t(
            selectionState === "all"
              ? "pages.dashboard.deselectAllSystemsInName"
              : "pages.dashboard.selectAllSystemsInName",
            { name },
          )}
        />
      )}
      <h3 className="min-w-0 truncate text-sm font-semibold text-slate-700 dark:text-slate-100">
        {name}
      </h3>
      <Badge variant="muted" small>{systemCount}</Badge>
      <span
        className="ml-auto mr-3"
        title={t("pages.dashboard.upgradePriorityHelp")}
      >
        <Badge variant="muted" small>
          {t("pages.dashboard.updatePriority")}: {updatePriority}
        </Badge>
      </span>
    </div>
  );
}

function isUpgradeAllEligible(system: System, locallyUpgrading: boolean): boolean {
  return system.updateCount > 0 && system.readOnly !== 1 && !locallyUpgrading && !system.activeOperation;
}

export function isUpgradePresetSelected(
  system: Pick<System, "id">,
  selectedSystemIds: number[],
): boolean {
  return selectedSystemIds.includes(system.id);
}

export function isPreselectedForUpgradeAll(
  system: Pick<System, "excludeFromUpgradeAll">,
): boolean {
  return system.excludeFromUpgradeAll !== 1;
}

export function getPreselectedUpgradeIds(
  systems: Array<Pick<System, "id" | "excludeFromUpgradeAll">>,
): number[] {
  return systems.filter(isPreselectedForUpgradeAll).map((system) => system.id);
}

export function GroupRebootConfirmDialog({
  target,
  selectedIds,
  onSelectionChange,
  onClose,
  onConfirm,
}: {
  target: { scope: UpgradeScope; systems: Array<Pick<System, "id" | "name">> } | null;
  selectedIds: number[];
  onSelectionChange: (ids: number[]) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const systems = target?.systems ?? [];
  const selectionState = getGroupSelectionState(systems.map((system) => system.id), selectedIds);

  return (
    <ConfirmDialog
      open={target !== null}
      onClose={onClose}
      onConfirm={onConfirm}
      title={t("pages.dashboard.groupRebootTitle")}
      message={t("pages.dashboard.groupRebootConfirm", { name: target?.scope.name ?? "" })}
      confirmLabel={t("pages.systemDetail.reboot")}
      confirmDisabled={!systems.some((system) => selectedIds.includes(system.id))}
      danger
    >
      <div className="max-h-48 overflow-y-auto text-sm text-slate-700 dark:text-slate-200">
        <label className="mb-2 flex items-center gap-2 font-medium">
          <input
            type="checkbox"
            checked={selectionState === "all"}
            ref={(element) => {
              if (element) element.indeterminate = selectionState === "some";
            }}
            onChange={() => onSelectionChange(selectionState === "all" ? [] : systems.map((system) => system.id))}
            className="shrink-0 rounded"
          />
          {t(selectionState === "all" ? "pages.dashboard.deselectAllSystemsInName" : "pages.dashboard.selectAllSystemsInName", {
            name: target?.scope.name ?? "",
          })}
        </label>
        <ul className="space-y-2">
          {systems.map((system) => (
            <li key={system.id}>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={selectedIds.includes(system.id)}
                  onChange={() => onSelectionChange(
                    selectedIds.includes(system.id)
                      ? selectedIds.filter((id) => id !== system.id)
                      : [...selectedIds, system.id],
                  )}
                  className="shrink-0 rounded"
                />
                {system.name}
              </label>
            </li>
          ))}
        </ul>
      </div>
    </ConfirmDialog>
  );
}

export function canToggleUpgradePreset(
  system: Pick<System, "updateCount">,
): boolean {
  return system.updateCount > 0;
}

export function isUpgradeAllSubmitDisabled(selectedSystemsCount: number, busy: boolean): boolean {
  return selectedSystemsCount === 0 || busy;
}

function parseManagerList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

function parseConfigObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function getConfigEntry(configs: Record<string, unknown>, manager: string): Record<string, unknown> {
  const entry = configs[manager];
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? entry as Record<string, unknown>
    : {};
}

type UpgradeModeSystem = Pick<System, "id" | "pkgManager" | "detectedPkgManagers" | "disabledPkgManagers">;

function getActiveManagers(system: UpgradeModeSystem): string[] {
  const detectedManagers = parseManagerList(system.detectedPkgManagers);
  const disabledManagers = parseManagerList(system.disabledPkgManagers);
  const detected = detectedManagers.length
    ? detectedManagers
    : system.pkgManager
      ? [system.pkgManager]
      : [];
  const disabled = new Set(disabledManagers);
  return detected.filter((manager) => !disabled.has(manager));
}

function supportsDefaultUpgradeModeOverride(system: UpgradeModeSystem): boolean {
  const managers = getActiveManagers(system);
  return managers.includes("apt") || managers.includes("dnf");
}

function isDefaultFullUpgradeEnabled(system: UpgradeModeSystem & Pick<System, "pkgManagerConfigs">): boolean {
  const managers = getActiveManagers(system);
  const configs = parseConfigObject(system.pkgManagerConfigs);
  return (
    managers.includes("apt") &&
    getConfigEntry(configs, "apt").defaultUpgradeMode === "full-upgrade"
  ) || (
    managers.includes("dnf") &&
    getConfigEntry(configs, "dnf").defaultUpgradeMode === "distro-sync"
  );
}

export function getInitialFullUpgradeSelections(
  systems: Array<UpgradeModeSystem & Pick<System, "pkgManagerConfigs">>,
  fullUpgrade: boolean,
): Record<number, boolean> {
  return Object.fromEntries(
    systems.map((system) => [
      system.id,
      (fullUpgrade && supportsDefaultUpgradeModeOverride(system)) || isDefaultFullUpgradeEnabled(system),
    ]),
  );
}

export function getFullUpgradeSelectionState(
  systems: UpgradeModeSystem[],
  selections: Record<number, boolean>,
): "all" | "some" | "none" {
  const supportedSystems = systems.filter(supportsDefaultUpgradeModeOverride);
  const enabledCount = supportedSystems.filter((system) => selections[system.id]).length;
  if (enabledCount === 0) return "none";
  return enabledCount === supportedSystems.length ? "all" : "some";
}

export function setFullUpgradeSelectionForSystems(
  systems: UpgradeModeSystem[],
  current: Record<number, boolean>,
  enabled: boolean,
): Record<number, boolean> {
  return systems.reduce((selections, system) => {
    if (supportsDefaultUpgradeModeOverride(system)) {
      selections[system.id] = enabled;
    }
    return selections;
  }, { ...current });
}

export function getDashboardUpgradeToast(
  systemName: string,
  status: string,
): { message: string; type: "success" | "danger" | "info" } {
  if (status === "success") {
    return { message: `${systemName}: Upgrade complete`, type: "success" };
  }
  if (status === "warning") {
    return {
      message: `${systemName}: Upgrade state resynced after backend restart`,
      type: "info",
    };
  }
  return { message: `${systemName}: Upgrade failed`, type: "danger" };
}

function SystemEntry({ system, upgrading, checking }: { system: System; upgrading: boolean; checking: boolean }) {
  const { t } = useI18n();
  const updateState = deriveSystemUpdateState(system, { upgrading, checking });
  const maintaining = updateState === "maintaining";
  const dotColor = getSystemStatusDotClass(updateState);
  const lifecycleBadge = getLifecycleBadge(system, t, { capitalized: true });
  const proxyJump = system.proxyJumpChain?.[0];
  const hasCustomLinks = (system.customLinks?.length ?? 0) > 0;

  const sectionLinks = [
    { id: SYSTEM_SECTION_IDS.availableUpdates, label: t("pages.systemDetail.availableUpdates"), Icon: AvailableUpdatesIcon },
    { id: SYSTEM_SECTION_IDS.installedPackages, label: t("pages.systemDetail.installedPackages"), Icon: InstalledPackagesIcon },
    { id: SYSTEM_SECTION_IDS.activity, label: t("pages.systemDetail.activity"), Icon: ActivityIcon },
  ];

  return (
    <div className={`system-entry ${system.hidden === 1 ? "border-dashed border-slate-400 dark:border-slate-500" : "border-border"}`}>
      <Link to={`/systems/${system.id}`} className="system-link">
        <div className="system-identity">
          {upgrading || maintaining || checking ? (
            <span className={`spinner spinner-sm shrink-0 ${upgrading || maintaining ? "!border-blue-500" : "!border-sky-400"} !border-t-transparent`} />
          ) : (
            <span className={`size-2.5 rounded-full shrink-0 ${dotColor}`} />
          )}
          <div className="min-w-0 flex-1">
            <h3 className="font-semibold text-sm truncate" title={system.name}>{system.name}</h3>
            <p className="text-xs font-mono text-slate-500 dark:text-slate-400 truncate mt-0.5" title={system.hostname}>
              {system.hostname}
              {system.port !== 22 && `:${system.port}`}
            </p>
          </div>
        </div>
        <p className="system-os truncate text-[13px] text-slate-600 dark:text-slate-300" title={system.osName ?? undefined}>{system.osName}</p>
        <div className="system-status flex items-center gap-1.5 flex-wrap">
          {updateState === "upgrading" ? (
            <Badge variant="info" small>{t("pages.dashboard.upgrading")}</Badge>
          ) : updateState === "maintaining" ? (
            <Badge variant="info" small>{t("pages.dashboard.maintaining")}</Badge>
          ) : updateState === "checking" ? (
            <Badge variant="muted" small>{t("pages.dashboard.checking")}</Badge>
          ) : updateState === "unreachable" ? (
            <Badge variant="danger" small>{t("pages.dashboard.unreachable")}</Badge>
          ) : updateState === "check_failed" ? (
            <Badge variant="danger" small>{t("pages.dashboard.checkFailed")}</Badge>
          ) : updateState === "check_warning" ? (
            <Badge variant="warning" small>{t("pages.dashboard.checkWarning")}</Badge>
          ) : updateState === "updates_available" ? (
            <Badge variant="warning" small>{t("pages.dashboard.countUpdates", { count: system.updateCount })}</Badge>
          ) : updateState === "eol" ? null : updateState === "up_to_date" ? (
            <Badge variant="success" small>{t("pages.dashboard.upToDate")}</Badge>
          ) : (
            <Badge variant="muted" small>{t("pages.dashboard.unchecked")}</Badge>
          )}
          {updateState === "check_warning" && system.updateCount > 0 && (
            <Badge variant="warning" small>{t("pages.dashboard.countUpdates", { count: system.updateCount })}</Badge>
          )}
          {system.securityCount > 0 && (
            <Badge variant="danger" small>{t("pages.dashboard.countSecurity", { count: system.securityCount })}</Badge>
          )}
          {system.keptBackCount > 0 && (
            <Badge variant="muted" small>{t("pages.dashboard.countKeptBack", { count: system.keptBackCount })}</Badge>
          )}
          {system.hidden === 1 && (
            <Badge variant="muted" small>{t("pages.systemsList.hidden")}</Badge>
          )}
          {system.readOnly === 1 && (
            <span title={t("pages.systemDetail.readOnlyDescription")}>
              <Badge variant="muted" small>{t("pages.dashboard.readOnly")}</Badge>
            </span>
          )}
          {lifecycleBadge && (
            <Badge variant={lifecycleBadge.variant} small>{lifecycleBadge.label}</Badge>
          )}
          {/* A verified host key is the norm, so only the states that need attention get a badge. */}
          {system.hostKeyStatus === "needs_approval" && (
            <Badge variant="info" small>{getHostKeyStatusBadgeLabel(system.hostKeyStatus, t)}</Badge>
          )}
          {system.hostKeyStatus === "verification_disabled" && (
            <Badge variant="warning" small>{getHostKeyStatusBadgeLabel(system.hostKeyStatus, t)}</Badge>
          )}
          {proxyJump && (
            <Badge variant="muted" small>{t("pages.systemsList.viaName", { name: proxyJump.name })}</Badge>
          )}
          {(system.packageIssueCount ?? 0) > 0 && (
            <Badge variant="danger" small>{t("pages.systemsList.pkgIssue")}</Badge>
          )}
          {(system.serviceRestartCount ?? 0) > 0 && (
            <Badge variant="warning" small>{t("pages.dashboard.countServicesToRestart", { count: system.serviceRestartCount })}</Badge>
          )}
          {system.needsReboot === 1 && (
            <span role="img" aria-label={t("pages.dashboard.rebootRequired")} className="text-amber-600 dark:text-amber-400" title={t("pages.dashboard.rebootRequired")}>
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </span>
          )}
        </div>
        {system.cacheTimestamp && (
          <span className="system-time">
            <AgoLabel timestamp={system.cacheTimestamp} stale={system.isStale} />
          </span>
        )}
      </Link>
      <div data-dashboard-system-section-links className="system-shortcuts flex items-center gap-0.5">
        {sectionLinks.map(({ id, label, Icon }) => (
          <Link
            key={id}
            to={`/systems/${system.id}#${id}`}
            title={label}
            aria-label={`${system.name}: ${label}`}
            className="rounded-md p-2 text-slate-500 hover:bg-blue-50 hover:text-blue-600 dark:text-slate-400 dark:hover:bg-slate-600 dark:hover:text-blue-400 transition-colors"
          >
            <Icon className="w-4 h-4" />
          </Link>
        ))}
        {hasCustomLinks && <CustomLinksMenu system={system} size="compact" align="right" />}
      </div>
    </div>
  );
}

export default function Dashboard() {
  const { isUpgrading, removeUpgrading, upgradingSystems, upgradingCount } = useUpgrade();
  const { isReadOnly } = useAuth();
  const [busyGroupIds, setBusyGroupIds] = useState<Array<number | null>>([]);
  const busyGroupsRef = useRef(new Set<number | null>());
  // Hidden systems come along for the search and Edit mode; everything else uses the visible ones.
  const {
    data: allSystems,
    dataUpdatedAt,
    isLoading: loadingSystems,
    isError: systemsFailed,
    refetch: retrySystems,
  } = useDashboardSystems(upgradingCount > 0 || busyGroupIds.length > 0);
  const systems = useMemo(() => allSystems?.filter((s) => s.hidden !== 1), [allSystems]);
  const hasActiveOps = allSystems?.some((s) => s.activeOperation) ?? false;
  const { data: stats } = useDashboardStats(hasActiveOps);
  const { data: dashboardGroupConfig = {
    groups: [],
    ungroupedSortOrder: 1_000_000,
    ungroupedUpdatePriority: 99,
  } } = useDashboardGroups(hasActiveOps);
  const ungroupedUpdatePriority =
    dashboardGroupConfig.ungroupedUpdatePriority ??
    Math.min(99, Math.max(1, dashboardGroupConfig.ungroupedSortOrder + 1));
  const dashboardGroups = dashboardGroupConfig.groups;
  const refreshCache = useRefreshCache();
  const checkUpdates = useCheckUpdates();
  const rebootSystem = useRebootSystem();
  const upgradeAllBatch = useUpgradeAllBatch();
  const trackedBatch = useTrackedUpgradeBatch();
  const createDashboardGroup = useCreateDashboardGroup();
  const updateDashboardGroup = useUpdateDashboardGroup();
  const updateDashboardGroupPriority = useUpdateDashboardGroupPriority();
  const updateSystemPriority = useUpdateSystemPriority();
  const deleteDashboardGroup = useDeleteDashboardGroup();
  const reorderDashboardGroups = useReorderDashboardGroups();
  const updateSystemDashboardGroups = useUpdateSystemDashboardGroups();
  const updateSystemUpgradeAllExclusion = useUpdateSystemUpgradeAllExclusion();
  const updateSystemUpgradeMode = useUpdateSystemUpgradeMode();
  const runGroupPostUpgradeScript = useRunGroupPostUpgradeScript();
  const dismissGroupPostUpgradePending = useDismissGroupPostUpgradePending();
  const { addToast } = useToast();
  const { t } = useI18n();
  // The search lives in the address, so it survives opening a system and going back,
  // and external tools can link to it. `host=` is shorthand for a `host:` search.
  const [searchParams, setSearchParams] = useSearchParams();
  const hostLookup = searchParams.get("host")?.trim() ?? "";
  const systemSearch = hostLookup ? `host:${hostLookup}` : searchParams.get("search") ?? "";
  const setSystemSearch = (next: string | ((current: string) => string)) => {
    setSearchParams((previous) => {
      const params = new URLSearchParams(previous);
      const previousHost = previous.get("host")?.trim() ?? "";
      const current = previousHost ? `host:${previousHost}` : previous.get("search") ?? "";
      const value = typeof next === "function" ? next(current) : next;
      params.delete("host");
      params.delete("redirect");
      if (value) params.set("search", value);
      else params.delete("search");
      return params;
    }, { replace: true });
  };
  // `redirect=1` opens the system directly when the link matches exactly one system.
  const redirectRequested = ["1", "true"].includes(searchParams.get("redirect") ?? "");
  // Only the link's own request decides: the cached systems, or a load that began before
  // the link was opened, can still give its host to a system that no longer has it. Each
  // navigation to such a link, Back and Forward included, looks it up again.
  const location = useLocation();
  const { lookup: linkLookup, retry: retryLinkLookup } = useDashboardLinkLookup(
    redirectRequested ? location.key : null,
  );
  const linkSystems = linkLookup?.status === "done" ? linkLookup.systems : null;
  const redirectMatches = linkSystems && systemSearch.trim()
    ? filterDashboardSystems(
      selectDashboardSystems(linkSystems, { editMode: false, search: systemSearch }),
      systemSearch,
      t,
    )
    : [];
  const redirectTarget = redirectMatches.length === 1 ? redirectMatches[0] : null;
  useEffect(() => {
    if (!linkSystems || redirectTarget) return;
    // Only redirect when the link is opened, not when a later refresh narrows the matches.
    setSearchParams((previous) => {
      const params = new URLSearchParams(previous);
      params.delete("redirect");
      return params;
    }, { replace: true });
  }, [linkSystems, redirectTarget, setSearchParams]);
  const progress = upgradeAllBatch.isPending && upgradeAllBatch.variables
    ? { total: upgradeAllBatch.variables.length, finished: 0, failed: 0 }
    : trackedBatch.progress.data;
  const batchRunning = upgradeAllBatch.isPending || (!!progress && progress.finished < progress.total);
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);
  const [selectedSystemIds, setSelectedSystemIds] = useState<number[]>([]);
  // Single updates left out of the next run, by system.
  const [excludedPackages, setExcludedPackages] = useState<Record<number, ExcludedPackage[]>>({});
  // Systems whose updates the upgrade dialog shows. Every system is collapsed when it opens.
  const [expandedUpgradeSystemIds, setExpandedUpgradeSystemIds] = useState<number[]>([]);
  const [fullUpgradeSelections, setFullUpgradeSelections] = useState<Record<number, boolean>>({});
  const [upgradeModalSystems, setUpgradeModalSystems] = useState<System[]>([]);
  const [upgradeScope, setUpgradeScope] = useState<UpgradeScope | null>(null);
  const [dashboardGroupEditMode, setDashboardGroupEditMode] = useState(false);
  const displayedSystems = useMemo(
    () => allSystems && selectDashboardSystems(allSystems, {
      editMode: dashboardGroupEditMode && !isReadOnly,
      search: systemSearch,
    }),
    [allSystems, dashboardGroupEditMode, isReadOnly, systemSearch],
  );
  const [renameDashboardGroup, setRenameDashboardGroup] = useState<DashboardGroup | null>(null);
  const [deleteDashboardGroupTarget, setDeleteDashboardGroupTarget] = useState<DashboardGroup | null>(null);
  const [groupScriptsTarget, setGroupScriptsTarget] = useState<DashboardGroup | null>(null);
  const [confirmGroupPostTarget, setConfirmGroupPostTarget] = useState<DashboardGroup | null>(null);
  const [confirmGroupReboot, setConfirmGroupReboot] = useState<{
    scope: UpgradeScope;
    systems: System[];
  } | null>(null);
  const [selectedGroupRebootIds, setSelectedGroupRebootIds] = useState<number[]>([]);
  const [systemAction, setSystemAction] = useState<SystemAction | null>(null);
  const [loadingEditSystemId, setLoadingEditSystemId] = useState<number | null>(null);
  // The button an edit or duplicate started from. It is disabled while the system loads,
  // which drops the focus, so the dialog is told where to give it back.
  const [systemActionOpener, setSystemActionOpener] = useState<HTMLElement | null>(null);
  const editRequestRef = useRef(0);
  const fetchSystem = useFetchSystem();

  const cancelPendingEdit = () => {
    editRequestRef.current += 1;
    setLoadingEditSystemId(null);
  };

  // Any newer action (Add, another Edit, closing a dialog) supersedes a pending edit load.
  const changeSystemAction = (action: SystemAction | null) => {
    cancelPendingEdit();
    setSystemActionOpener(null);
    setSystemAction(action);
  };

  // So does opening any other dashboard dialog: the edit form must not open on top of it.
  const otherDialogOpen =
    showUpgradeConfirm ||
    renameDashboardGroup !== null ||
    deleteDashboardGroupTarget !== null ||
    groupScriptsTarget !== null ||
    confirmGroupPostTarget !== null ||
    confirmGroupReboot !== null;
  useEffect(() => {
    if (otherDialogOpen) cancelPendingEdit();
  }, [otherDialogOpen]);

  // And so does leaving Edit mode, by Done or by searching: the buttons an edit starts
  // from are gone, and a form opening later would come out of nowhere.
  const systemActionsShown = dashboardGroupEditMode && !isReadOnly && !systemSearch.trim();
  useEffect(() => {
    if (!systemActionsShown) cancelPendingEdit();
  }, [systemActionsShown]);

  // A failed load opens no dialog to give the focus back, and the disabled button lost it:
  // once the button is enabled again, it gets the focus back, unless the user moved on.
  const focusAfterFailedLoadRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (loadingEditSystemId !== null) return;
    const opener = focusAfterFailedLoadRef.current;
    focusAfterFailedLoadRef.current = null;
    const active = document.activeElement;
    if (opener?.isConnected && (!active || active === document.body)) opener.focus();
  }, [loadingEditSystemId]);

  // Dashboard systems lack fields the system's settings dialogs need, so those load the
  // full one first. The other actions only need its ID and name.
  const handleSystemAction = async (action: SystemAction) => {
    if (action.kind === "add" || !FULL_SYSTEM_ACTIONS.has(action.kind)) {
      changeSystemAction(action);
      return;
    }
    const { kind, system } = action;
    const request = ++editRequestRef.current;
    // Before the load disables it.
    const active = document.activeElement;
    const opener = active instanceof HTMLElement && active !== document.body ? active : null;
    setSystemActionOpener(opener);
    setLoadingEditSystemId(system.id);
    try {
      const fullSystem = await fetchSystem(system.id);
      if (request === editRequestRef.current) {
        setSystemAction({ kind, system: fullSystem });
      }
    } catch (err) {
      if (request === editRequestRef.current) {
        focusAfterFailedLoadRef.current = opener;
        addToast(err instanceof Error ? err.message : String(err), "danger");
      }
    } finally {
      if (request === editRequestRef.current) {
        setLoadingEditSystemId(null);
      }
    }
  };

  // Sync client-side upgrading state with server's activeOperation.
  // React Query only fires inline mutation callbacks for the last .mutate() call,
  // so when upgrading multiple systems concurrently, earlier callbacks are lost.
  // This effect clears stale entries when the server confirms no active upgrade.
  // We compare dataUpdatedAt with each entry's addedAt to avoid clearing entries
  // based on stale server data that was fetched before the upgrade started.
  useEffect(() => {
    if (!allSystems || upgradingSystems.size === 0) return;
    for (const [systemId, entry] of upgradingSystems) {
      if (dataUpdatedAt < entry.addedAt) continue;
      const serverSystem = allSystems.find((s) => s.id === systemId);
      if (serverSystem && shouldClearLocalUpgrade(serverSystem.activeOperation)) {
        removeUpgrading(systemId);
      }
    }
  }, [allSystems, dataUpdatedAt, upgradingSystems, removeUpgrading]);

  const handleRefresh = () => {
    refreshCache.mutate(undefined, {
      onSuccess: () => addToast(t("pages.dashboard.refreshingAllSystems"), "info"),
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const groupActionCandidates = (scope: UpgradeScope, action: "refresh" | "reboot") =>
    getGroupActionCandidates(
      systems ?? [],
      scope,
      new Set(dashboardGroups.map((group) => group.id)),
      action,
      isUpgrading,
    );

  const runGroupAction = async (
    scope: UpgradeScope,
    action: "refresh" | "reboot",
    confirmedIds?: ReadonlySet<number>,
  ) => {
    if (busyGroupsRef.current.has(scope.groupId)) return;
    const candidates = groupActionCandidates(scope, action)
      .filter((system) => !confirmedIds || confirmedIds.has(system.id));
    if (confirmedIds && candidates.length < confirmedIds.size) {
      addToast(t("pages.dashboard.groupRebootSkipped", { count: confirmedIds.size - candidates.length }), "info");
    }
    if (candidates.length === 0) {
      addToast(t("pages.dashboard.groupNoEligibleSystems"), "info");
      return;
    }
    busyGroupsRef.current.add(scope.groupId);
    setBusyGroupIds(Array.from(busyGroupsRef.current));
    try {
      const results = await runGroupMaintenanceTargets(candidates, action, {
        refresh: (id) => checkUpdates.mutateAsync(id),
        reboot: (id) => rebootSystem.mutateAsync({ systemId: id, dashboardGroupId: scope.groupId }),
      }, {
        refreshFailed: t("pages.dashboard.groupRefreshFailed"),
        refreshWarning: t("pages.dashboard.groupRefreshWarning"),
      });
      let completed = 0;
      results.forEach((result, index) => {
        const name = candidates[index].name;
        if (result.status === "rejected") {
          const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
          addToast(`${name}: ${message}`, "danger");
        } else {
          completed += 1;
          if (result.value) addToast(`${name}: ${result.value}`, "info");
        }
      });
      if (completed > 0) {
        addToast(t(action === "refresh" ? "pages.dashboard.groupRefreshComplete" : "pages.dashboard.groupRebootSent", {
          name: scope.name,
          count: completed,
        }), action === "refresh" ? "success" : "info");
      }
    } finally {
      busyGroupsRef.current.delete(scope.groupId);
      setBusyGroupIds(Array.from(busyGroupsRef.current));
    }
  };

  const openGroupReboot = (scope: UpgradeScope) => {
    const candidates = groupActionCandidates(scope, "reboot");
    if (candidates.length === 0) {
      addToast(t("pages.dashboard.groupNoEligibleSystems"), "info");
      return;
    }
    setSelectedGroupRebootIds(getPreselectedUpgradeIds(candidates));
    setConfirmGroupReboot({ scope, systems: candidates });
  };

  const hasRefreshInProgress =
    refreshCache.isPending ||
    (systems?.some((s) => s.activeOperation?.type === "check") ?? false);
  const disableRefreshAll = refreshCache.isPending || hasActiveOps || busyGroupIds.length > 0;
  const systemsWithUpdates = useMemo(
    () => systems?.filter((s) => isUpgradeAllEligible(s, isUpgrading(s.id))) ?? [],
    [systems, isUpgrading],
  );
  // Busy systems count here, so the button doesn't flicker while a check or an upgrade runs.
  const hasUpgradableSystems = systems?.some((s) => s.updateCount > 0 && s.readOnly !== 1) ?? false;
  const hasFullUpgradableSystems = systems?.some((system) =>
    system.updateCount > 0 && system.readOnly !== 1 && supportsDefaultUpgradeModeOverride(system)
  ) ?? false;
  const disableUpgradeLauncher = upgradeAllBatch.isPending || busyGroupIds.length > 0 || !hasUpgradableSystems;
  const dashboardGroupSortById = useMemo(
    () => new Map(dashboardGroups.map((group) => [group.id, group.sortOrder])),
    [dashboardGroups],
  );
  const compareModalSystems = (a: System, b: System): number => {
    const groupOrderA =
      a.dashboardGroupId !== null && dashboardGroupSortById.has(a.dashboardGroupId)
        ? dashboardGroupSortById.get(a.dashboardGroupId)!
        : dashboardGroupConfig.ungroupedSortOrder;
    const groupOrderB =
      b.dashboardGroupId !== null && dashboardGroupSortById.has(b.dashboardGroupId)
        ? dashboardGroupSortById.get(b.dashboardGroupId)!
        : dashboardGroupConfig.ungroupedSortOrder;
    return (
      groupOrderA - groupOrderB ||
      compareDashboardOrder(a, b)
    );
  };
  const orderedSystemsWithUpdates = useMemo(
    () => [...systemsWithUpdates].sort(compareModalSystems),
    [systemsWithUpdates, dashboardGroupSortById, dashboardGroupConfig.ungroupedSortOrder],
  );
  const orderedModalCandidateSystems = orderedSystemsWithUpdates;
  const latestSystemsById = useMemo(
    () => new Map((systems ?? []).map((system) => [system.id, system])),
    [systems],
  );
  const modalSystems = showUpgradeConfirm
    ? upgradeModalSystems
        .map((snapshot) => {
          const latest = latestSystemsById.get(snapshot.id);
          return latest ?? snapshot;
        })
        .filter((system) => isUpgradeAllEligible(system, isUpgrading(system.id)))
    : orderedSystemsWithUpdates;
  const defaultSelectedSystemIds = getPreselectedUpgradeIds(orderedModalCandidateSystems);
  const selectedSystems = modalSystems.filter(
    (s) => selectedSystemIds.includes(s.id) && s.updateCount > 0,
  );
  const fullUpgradeSelectionState = getFullUpgradeSelectionState(selectedSystems, fullUpgradeSelections);
  const hasFullUpgradeSupport = selectedSystems.some(supportsDefaultUpgradeModeOverride);
  const selectedUpdateCount = selectedSystems.reduce(
    (sum, s) => sum + Math.max(0, s.updateCount - (excludedPackages[s.id]?.length ?? 0)),
    0,
  );
  const orderedGroupsForModal = useMemo(() => {
    const knownGroupIds = new Set(dashboardGroups.map((group) => group.id));
    const groups: UpgradeModalGroup[] = dashboardGroups
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id - b.id)
      .map((group) => ({
        key: String(group.id),
        id: group.id,
        name: group.name,
        updatePriority:
          group.updatePriority ?? Math.min(99, Math.max(1, group.sortOrder + 1)),
        systems: modalSystems
          .filter((system) => system.dashboardGroupId === group.id)
          .sort(compareUpgradeModalSystems),
      }));
    const ungroupedSystems = modalSystems
      .filter(
        (system) =>
          system.dashboardGroupId === null ||
          !knownGroupIds.has(system.dashboardGroupId),
      )
      .sort(compareUpgradeModalSystems);
    if (dashboardGroups.length > 0) {
      groups.push({
        key: "ungrouped",
        id: null,
        name: t("pages.dashboard.ungrouped"),
        updatePriority: ungroupedUpdatePriority,
        systems: ungroupedSystems,
      });
    } else if (ungroupedSystems.length > 0) {
      groups.push({
        key: "ungrouped",
        id: null,
        name: t("pages.dashboard.systems"),
        updatePriority: ungroupedUpdatePriority,
        systems: ungroupedSystems,
      });
    }
    return groups
      .sort((a, b) =>
        compareUpgradeModalGroups(
          a,
          b,
          dashboardGroupSortById,
          dashboardGroupConfig.ungroupedSortOrder,
        )
      )
      .filter((group) => group.systems.length > 0);
  }, [
    dashboardGroups,
    dashboardGroupConfig.ungroupedSortOrder,
    dashboardGroupSortById,
    modalSystems,
    t,
    ungroupedUpdatePriority,
  ]);

  const openUpgradeConfirm = (scope: UpgradeScope | null = null, fullUpgrade = false) => {
    const knownGroupIds = new Set(dashboardGroups.map((group) => group.id));
    const candidates = orderedModalCandidateSystems.filter((system) =>
      isSystemInUpgradeScope(system, scope, knownGroupIds)
    );
    const candidateIds = new Set(candidates.map((system) => system.id));
    setUpgradeScope(scope);
    setSelectedSystemIds(defaultSelectedSystemIds.filter((id) => candidateIds.has(id)));
    setExcludedPackages({});
    setExpandedUpgradeSystemIds([]);
    setUpgradeModalSystems(candidates);
    setFullUpgradeSelections(getInitialFullUpgradeSelections(candidates, fullUpgrade));
    setShowUpgradeConfirm(true);
  };

  const closeUpgradeConfirm = () => {
    setShowUpgradeConfirm(false);
    setUpgradeScope(null);
    setSelectedSystemIds([]);
    setExcludedPackages({});
    setExpandedUpgradeSystemIds([]);
    setUpgradeModalSystems([]);
    setFullUpgradeSelections({});
  };

  const changeSystemSelection = (systemId: number, { isSelected, excluded }: UpgradeSelection) => {
    setSelectedSystemIds((current) => {
      const others = current.filter((id) => id !== systemId);
      return isSelected ? [...others, systemId] : others;
    });
    setExcludedPackages((current) => ({ ...current, [systemId]: excluded }));
  };

  const allUpgradeSystemsExpanded = modalSystems.every((system) => expandedUpgradeSystemIds.includes(system.id));

  const toggleUpgradeSystemExpanded = (systemId: number) => {
    setExpandedUpgradeSystemIds((current) =>
      current.includes(systemId)
        ? current.filter((id) => id !== systemId)
        : [...current, systemId]
    );
  };

  const toggleGroupSelection = (systemIds: number[]) => {
    const isSelected = getGroupSelectionState(systemIds, selectedSystemIds, excludedPackages) !== "all";
    for (const id of systemIds) changeSystemSelection(id, { isSelected, excluded: [] });
  };

  const toggleFullUpgradeSelection = (systemId: number) => {
    const previous = fullUpgradeSelections[systemId] ?? false;
    const next = !previous;
    setFullUpgradeSelections((current) => ({ ...current, [systemId]: next }));
    updateSystemUpgradeMode.mutate(
      { systemId, fullUpgrade: next },
      {
        onError: (err) => {
          setFullUpgradeSelections((current) => ({
            ...current,
            [systemId]: previous,
          }));
          addToast(err.message, "danger");
        },
      }
    );
  };

  const handleCreateDashboardGroup = () => {
    const existingNames = new Set(dashboardGroups.map((group) => group.name.trim().toLowerCase()));
    let index = 1;
    while (existingNames.has(`group ${index}`)) index += 1;
    createDashboardGroup.mutate(`Group ${index}`, {
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const handleRenameDashboardGroup = (group: DashboardGroup) => {
    setRenameDashboardGroup(group);
  };

  const saveRenameDashboardGroup = () => {
    if (!renameDashboardGroup) return;
    const name = renameDashboardGroup.name.trim();
    if (!name) return;
    const stored = dashboardGroups.find((group) => group.id === renameDashboardGroup.id);
    const color = renameDashboardGroup.color ?? null;
    if (name === stored?.name && color === (stored?.color ?? null)) {
      setRenameDashboardGroup(null);
      return;
    }
    updateDashboardGroup.mutate(
      { groupId: renameDashboardGroup.id, name, color },
      {
        onSuccess: () => setRenameDashboardGroup(null),
        onError: (err) => addToast(err.message, "danger"),
      },
    );
  };

  const handleRunGroupPostUpgradeScript = (group: DashboardGroup) => {
    // An upgrade the dashboard lost track of may still be running, so the operator
    // confirms it has ended before the group is brought back into service.
    if (group.upgradeUnknownSystems?.length) {
      setConfirmGroupPostTarget(group);
      return;
    }
    startGroupPostUpgradeScript(group);
  };

  /** Sends exactly the lost work shown to the operator, so the server can refuse a stale confirmation. */
  const startGroupPostUpgradeScript = (group: DashboardGroup) => {
    const confirmedLostWork = (group.upgradeUnknownSystems ?? []).map((entry) => entry.key);
    runGroupPostUpgradeScript.mutate({ groupId: group.id, confirmedLostWork }, {
      onSuccess: (result) => {
        if (result.status === "success") {
          addToast(t("pages.dashboard.groupPostUpgradeScriptFinished", { name: group.name }), "success");
        } else if (result.status === "warning") {
          addToast(t("pages.dashboard.groupPostUpgradeScriptWarning", { name: group.name }), "info");
        } else {
          addToast(result.output || t("pages.dashboard.groupPostUpgradeScriptFailed", { name: group.name }), "danger");
        }
      },
      onError: (err) => {
        const lost = err instanceof ApiError && err.status === 409 ? err.details.upgradeUnknownSystems : undefined;
        if (Array.isArray(lost) && lost.length > 0) {
          // More work was lost since the page loaded, so ask again with the current list.
          const merged = new Map<string, DashboardGroupLostWork>();
          for (const entry of [...(group.upgradeUnknownSystems ?? []), ...(lost as DashboardGroupLostWork[])]) {
            merged.set(entry.key, entry);
          }
          setConfirmGroupPostTarget({ ...group, upgradeUnknownSystems: Array.from(merged.values()) });
          return;
        }
        addToast(err.message, "danger");
      },
    });
  };

  const handleDismissGroupPostUpgradePending = (group: DashboardGroup) => {
    dismissGroupPostUpgradePending.mutate(group.id, {
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const handleDeleteDashboardGroup = (group: DashboardGroup) => {
    setDeleteDashboardGroupTarget(group);
  };

  const confirmDeleteDashboardGroup = () => {
    if (!deleteDashboardGroupTarget) return;
    deleteDashboardGroup.mutate(deleteDashboardGroupTarget.id, {
      onSuccess: () => setDeleteDashboardGroupTarget(null),
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const handleUpgradeAll = () => {
    const systemsToUpgrade = modalSystems
      .map((system) => latestSystemsById.get(system.id) ?? system)
      .filter((system) =>
        selectedSystemIds.includes(system.id) &&
        system.updateCount > 0 &&
        isUpgradeAllEligible(system, isUpgrading(system.id))
      );
    if (systemsToUpgrade.length === 0) return;

    const fullUpgradeBySystemId = fullUpgradeSelections;
    const excludedBySystemId = excludedPackages;
    closeUpgradeConfirm();
    const items = systemsToUpgrade.map((s) => {
      const canOverrideMode = supportsDefaultUpgradeModeOverride(s);
      const defaultUpgradeModeOverride =
        !canOverrideMode
          ? undefined
          : fullUpgradeBySystemId[s.id]
                ? "aggressive" as const
                : "standard" as const;
      return {
        systemId: s.id,
        defaultUpgradeModeOverride,
        ...(excludedBySystemId[s.id]?.length ? { excludedPackages: excludedBySystemId[s.id] } : {}),
      };
    });
    upgradeAllBatch.mutate(items, {
      onSuccess: () => {
        addToast(t("pages.dashboard.upgradeAllQueuedForCountSystemlabel", {
          count: items.length,
          systemLabel: items.length === 1 ? t("pages.dashboard.system") : t("pages.dashboard.systems"),
        }), "info");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  if (redirectTarget) {
    return <Navigate to={`/systems/${redirectTarget.id}`} replace />;
  }

  // Until the link's lookup ends, no system is shown: a click on a cached one could open
  // a system the link no longer means. A failed lookup says so and offers a retry.
  const linkLookupPanel = linkLookup?.status === "pending" ? (
    <div role="status" className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500 dark:text-slate-400">
      <span className="spinner spinner-sm" />
      {t("pages.dashboard.linkLookupPending")}
    </div>
  ) : linkLookup?.status === "failed" ? (
    <div role="alert" className="py-16 text-center text-sm text-slate-500 dark:text-slate-400">
      <p className="mb-3">{t("pages.dashboard.linkLookupFailed")}</p>
      <button
        type="button"
        onClick={retryLinkLookup}
        className="px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
      >
        {t("pages.dashboard.linkLookupRetry")}
      </button>
    </div>
  ) : undefined;

  const systemsPlaceholder = loadingSystems ? (
    <div role="status" className="flex justify-center gap-2 items-center py-16 text-sm text-slate-600 dark:text-slate-300">
      <span className="spinner" />
      {t("pages.dashboard.loadingSystems")}
    </div>
  ) : systemsFailed ? (
    <div role="alert" className="py-16 text-center text-sm">
      <p className="mb-3">{t("pages.dashboard.systemsFailed")}</p>
      <button type="button" className="dashboard-tool" onClick={() => void retrySystems()}>
        {t("pages.dashboard.linkLookupRetry")}
      </button>
    </div>
  ) : null;

  return (
    <Layout
      title={t("pages.dashboard.dashboard")}
      actions={
        isReadOnly ? undefined : (
          <div className="flex items-center gap-2 flex-wrap justify-end">
            <button
              onClick={handleRefresh}
              disabled={disableRefreshAll}
              title={t(hasRefreshInProgress ? "pages.dashboard.refreshing" : "pages.dashboard.refreshAll")}
              className="inline-flex items-center gap-2 px-2 sm:px-3 h-[34px] text-sm font-medium rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              {hasRefreshInProgress ? (
                <span className="flex items-center gap-1.5">
                  <span className="spinner spinner-sm" />
                  <span className="max-sm:sr-only">{t("pages.dashboard.refreshing")}</span>
                </span>
              ) : (
                <>
                  <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" aria-hidden="true">
                    <path d="M3 11a9 9 0 0 1 16-5l2 3M21 3v6h-6M21 13a9 9 0 0 1-16 5l-2-3M3 21v-6h6" />
                  </svg>
                  <span className="max-sm:sr-only">{t("pages.dashboard.refreshAll")}</span>
                </>
              )}
            </button>
            <MaintenanceActions
              busy={disableUpgradeLauncher}
              onUpgrade={() => openUpgradeConfirm()}
              onFullUpgrade={hasFullUpgradableSystems ? () => openUpgradeConfirm(null, true) : undefined}
              labels={{
                upgrade: t("pages.dashboard.upgradeAll"),
                upgradeTitle: t("pages.dashboard.upgradeAll"),
                menu: t("pages.systemDetail.showMaintenanceActions"),
                fullUpgrade: t("pages.dashboard.fullUpgrade"),
                fullUpgradeTitle: t("pages.dashboard.fullUpgradeAllSupportedSystems"),
              }}
            />
          </div>
        )
      }
    >
      {stats && (
        <DashboardSummary
          stats={stats}
          search={systemSearch}
          onFilter={(filter) => setSystemSearch((current) => toggleDashboardStatusFilter(current, filter))}
        />
      )}

      {(trackedBatch.batchId || upgradeAllBatch.isPending) && (
        <UpgradeBatchBanner
          progress={progress}
          running={batchRunning}
          unavailable={trackedBatch.progress.isError && !upgradeAllBatch.isPending}
          action={
            !upgradeAllBatch.isPending && (trackedBatch.progress.isError || (progress && progress.finished === progress.total))
              ? { label: t("pages.dashboard.dismiss"), onClick: trackedBatch.dismiss }
              : undefined
          }
        />
      )}

      {/* System cards grid. A group's recovery warning is shown even when all its
          systems are hidden, since batches upgrade hidden systems too. While a
          link's lookup is pending or failed, its state replaces the systems, and
          the empty state as well: neither is known yet. */}
      {allSystems && displayedSystems && (allSystems.length > 0 || dashboardGroups.some(hasGroupRecoveryWarning)) ? (
        <DashboardSystemGroups
          search={systemSearch}
          resultsOverride={linkLookupPanel}
          searchControl={
            <SearchField
              value={systemSearch}
              onChange={setSystemSearch}
              label={t("pages.systemsList.searchSystems")}
              placeholder={t("pages.dashboard.searchSystemsHint")}
              clearLabel={t("pages.systemsList.clearSystemSearch")}
            />
          }
          systems={displayedSystems}
          groups={dashboardGroups}
          ungroupedSortOrder={dashboardGroupConfig.ungroupedSortOrder}
          ungroupedUpdatePriority={ungroupedUpdatePriority}
          editMode={dashboardGroupEditMode}
          canEdit={!isReadOnly}
          onToggleEditMode={() => setDashboardGroupEditMode((current) => !current)}
          onCreateGroup={handleCreateDashboardGroup}
          onAddSystem={isReadOnly ? undefined : (group) => changeSystemAction({ kind: "add", group })}
          onSystemAction={isReadOnly ? undefined : (action) => void handleSystemAction(action)}
          loadingSystemId={loadingEditSystemId}
          onRenameGroup={handleRenameDashboardGroup}
          onDeleteGroup={handleDeleteDashboardGroup}
          onUpgradeGroup={
            disableUpgradeLauncher || isReadOnly
              ? undefined
              : (groupId, name, fullUpgrade) => openUpgradeConfirm({ groupId, name }, fullUpgrade)
          }
          supportsFullUpgradeMode={supportsDefaultUpgradeModeOverride}
          onRefreshGroup={isReadOnly ? undefined : (groupId, name) =>
            void runGroupAction({ groupId, name }, "refresh")
          }
          onRebootGroup={isReadOnly ? undefined : (groupId, name) =>
            openGroupReboot({ groupId, name })
          }
          busyGroupIds={busyGroupIds}
          onEditGroupScripts={isReadOnly ? undefined : setGroupScriptsTarget}
          onRunGroupPostUpgradeScript={isReadOnly ? undefined : handleRunGroupPostUpgradeScript}
          onDismissGroupPostUpgradePending={isReadOnly ? undefined : handleDismissGroupPostUpgradePending}
          runningGroupPostUpgradeScriptId={
            runGroupPostUpgradeScript.isPending ? runGroupPostUpgradeScript.variables?.groupId ?? null : null
          }
          saveGroupOrder={(groupKeys) => reorderDashboardGroups.mutateAsync(groupKeys).then(() => undefined)}
          saveGroupUpdatePriority={(groupId, updatePriority) =>
            updateDashboardGroupPriority
              .mutateAsync({ groupId, updatePriority })
              .then(() => undefined)
          }
          saveSystemUpdatePriority={(systemId, updatePriority) =>
            updateSystemPriority
              .mutateAsync({ systemId, updatePriority })
              .then(() => undefined)
          }
          saveSystemUpgradeAllExclusion={(systemId, excluded) =>
            updateSystemUpgradeAllExclusion
              .mutateAsync({ systemId, excluded })
              .then(() => undefined)
          }
          saveSystemPlacements={(items) => updateSystemDashboardGroups.mutateAsync(items).then(() => undefined)}
          busy={
            createDashboardGroup.isPending ||
            updateDashboardGroup.isPending ||
            updateDashboardGroupPriority.isPending ||
            updateSystemPriority.isPending ||
            deleteDashboardGroup.isPending ||
            reorderDashboardGroups.isPending ||
            updateSystemDashboardGroups.isPending
          }
          onError={(message) => addToast(message, "danger")}
          renderSystem={(s) => (
            <SystemEntry
              system={s}
              upgrading={!isPostUpgradeRecheck(s.activeOperation) && (isUpgrading(s.id) || !!s.activeOperation?.type?.includes("upgrade"))}
              checking={isPostUpgradeRecheck(s.activeOperation) || isPostAutoremoveRecheck(s.activeOperation) || s.activeOperation?.type === "check" || s.activeOperation?.type === "package_manager_repair"}
            />
          )}
        />
      ) : linkLookupPanel ?? systemsPlaceholder ?? (
        <div className="text-center py-16">
          <p className="text-slate-500 dark:text-slate-400 mb-4">{t("pages.dashboard.noSystemsConfiguredYet")}</p>
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => changeSystemAction({ kind: "add" })}
              className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors"
            >
              {t("pages.dashboard.addSystem")}
            </button>
          )}
        </div>
      )}

      <GroupRebootConfirmDialog
        target={confirmGroupReboot}
        selectedIds={selectedGroupRebootIds}
        onSelectionChange={setSelectedGroupRebootIds}
        onClose={() => setConfirmGroupReboot(null)}
        onConfirm={() => {
          if (!confirmGroupReboot || selectedGroupRebootIds.length === 0) return;
          const { scope } = confirmGroupReboot;
          setConfirmGroupReboot(null);
          void runGroupAction(scope, "reboot", new Set(selectedGroupRebootIds));
        }}
      />
      <Modal
        open={showUpgradeConfirm}
        onClose={closeUpgradeConfirm}
        title={
          upgradeScope
            ? t("pages.dashboard.upgradeGroupName", { name: upgradeScope.name })
            : t("pages.dashboard.upgradeAllSystems")
        }
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <p className="min-w-0 text-sm text-slate-600 dark:text-slate-300">
            {t("pages.dashboard.applyUpdatesUpdatelabelAcrossSystemsSystemlabel", {
              updates: selectedUpdateCount,
              updateLabel: selectedUpdateCount === 1 ? t("pages.dashboard.update") : t("pages.dashboard.updates"),
              systems: selectedSystems.length,
              systemLabel: selectedSystems.length === 1 ? t("pages.dashboard.system") : t("pages.dashboard.systems"),
            })}
          </p>
          {modalSystems.length > 1 && (
            <button
              type="button"
              onClick={() =>
                setExpandedUpgradeSystemIds(allUpgradeSystemsExpanded ? [] : modalSystems.map((system) => system.id))
              }
              className="dashboard-tool shrink-0"
            >
              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d={allUpgradeSystemsExpanded ? "m7 11 5-5 5 5M7 18l5-5 5 5" : "m7 6 5 5 5-5M7 13l5 5 5-5"}
                />
              </svg>
              {t(allUpgradeSystemsExpanded ? "pages.dashboard.collapseAllGroups" : "pages.dashboard.expandAllGroups")}
            </button>
          )}
        </div>
        <label
          className="mb-4 flex items-start gap-2 text-sm text-slate-700 dark:text-slate-200"
          title={t("pages.dashboard.fullUpgradeAllSupportedSystems")}
        >
          <input
            type="checkbox"
            checked={fullUpgradeSelectionState === "all"}
            ref={(element) => {
              if (element) element.indeterminate = fullUpgradeSelectionState === "some";
            }}
            disabled={!hasFullUpgradeSupport}
            onChange={() => {
              const enable = fullUpgradeSelectionState !== "all";
              setFullUpgradeSelections((current) =>
                setFullUpgradeSelectionForSystems(selectedSystems, current, enable)
              );
            }}
            className="mt-0.5 shrink-0 rounded"
          />
          <span>
            <span className="block font-medium">{t("pages.dashboard.fullUpgradeAllSupportedSystems")}</span>
            <span className="block text-xs text-slate-500 dark:text-slate-400">
              {t("pages.dashboard.fullUpgradeAllWarning")}
            </span>
          </span>
        </label>
        {modalSystems.length > 0 ? (
          <div className="mb-4">
            {orderedGroupsForModal.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-4 text-sm text-slate-500 dark:text-slate-400">
                {t("pages.dashboard.noSystemsHaveUpdates")}
              </div>
            ) : (
              <div className="space-y-3">
                {orderedGroupsForModal.map((group) => (
                  <section
                    key={group.key}
                    className="rounded-lg border border-border bg-slate-50/60 p-2 dark:bg-slate-800/40"
                  >
                    <UpgradeModalGroupHeading
                      name={group.name}
                      systemCount={group.systems.length}
                      updatePriority={group.updatePriority}
                      selectionState={getGroupSelectionState(
                        group.systems.map((system) => system.id),
                        selectedSystemIds,
                        excludedPackages,
                      )}
                      onToggleSelection={() =>
                        toggleGroupSelection(group.systems.map((system) => system.id))
                      }
                    />
                    <ul className="min-h-6 space-y-2">
                      {group.systems.map((s) => (
                        <UpgradeSystemRow
                          key={s.id}
                          system={s}
                          expanded={expandedUpgradeSystemIds.includes(s.id)}
                          onToggleExpanded={() => toggleUpgradeSystemExpanded(s.id)}
                          selection={{
                            isSelected: isUpgradePresetSelected(s, selectedSystemIds),
                            excluded: excludedPackages[s.id] ?? [],
                          }}
                          onSelectionChange={(selection) => changeSystemSelection(s.id, selection)}
                          canOverrideMode={supportsDefaultUpgradeModeOverride(s)}
                          fullUpgradeEnabled={fullUpgradeSelections[s.id] ?? false}
                          fullUpgradeSaving={
                            updateSystemUpgradeMode.isPending &&
                            updateSystemUpgradeMode.variables?.systemId === s.id
                          }
                          onToggleFullUpgrade={() => toggleFullUpgradeSelection(s.id)}
                        />
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            )}
            {systemsWithUpdates.length > 0 && (
              <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
                {t("pages.dashboard.selectionsApplyToThisRunOnly")}
              </p>
            )}
          </div>
        ) : (
          <div className="mb-4 rounded-lg border border-dashed border-border p-4 text-sm text-slate-500 dark:text-slate-400">
            {t("pages.dashboard.noSystemsHaveUpdates")}
          </div>
        )}
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button
            onClick={closeUpgradeConfirm}
            className="w-full rounded-lg border border-border px-4 py-2 text-sm transition-colors hover:bg-slate-50 dark:hover:bg-slate-700 sm:w-auto"
          >
            {t("pages.dashboard.cancel")}
          </button>
          <button
            onClick={handleUpgradeAll}
            disabled={isUpgradeAllSubmitDisabled(selectedSystems.length, upgradeAllBatch.isPending)}
            className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm text-white transition-colors hover:bg-blue-700 disabled:opacity-50 sm:w-auto"
          >
            {upgradeScope ? t("pages.dashboard.upgradeGroup") : t("pages.dashboard.upgradeAll")}
          </button>
        </div>
      </Modal>
      {groupScriptsTarget && (
        <GroupScriptsDialog group={groupScriptsTarget} onClose={() => setGroupScriptsTarget(null)} />
      )}
      <Modal
        open={!!renameDashboardGroup}
        onClose={() => setRenameDashboardGroup(null)}
        title={t("pages.dashboard.editGroup")}
      >
        <div className="space-y-4">
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
              {t("pages.dashboard.groupName")}
            </span>
            <input
              value={renameDashboardGroup?.name ?? ""}
              onChange={(event) =>
                setRenameDashboardGroup((current) =>
                  current ? { ...current, name: event.target.value } : current,
                )
              }
              onKeyDown={(event) => {
                if (event.key === "Enter") saveRenameDashboardGroup();
              }}
              autoFocus
              className="w-full rounded-lg border border-border bg-white px-3 py-2 text-sm outline-none transition-colors focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 dark:bg-slate-900"
            />
          </label>
          <fieldset data-dashboard-group-color-picker>
            <legend className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
              {t("pages.dashboard.groupColorLabel")}
            </legend>
            <div className="flex flex-wrap items-center gap-2">
              {[null, ...DASHBOARD_GROUP_COLORS].map((color) => {
                const selected = (renameDashboardGroup?.color ?? null) === color;
                const label = color
                  ? dashboardGroupColorLabel(color, t)
                  : t("pages.dashboard.groupColorNone");
                return (
                  <button
                    key={color ?? "none"}
                    type="button"
                    data-dashboard-group-color-option={color ?? "none"}
                    onClick={() =>
                      setRenameDashboardGroup((current) =>
                        current ? { ...current, color } : current,
                      )
                    }
                    aria-pressed={selected}
                    aria-label={label}
                    title={label}
                    className={`flex h-7 w-7 items-center justify-center rounded-full border-2 transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 ${
                      selected
                        ? "border-slate-900 ring-2 ring-white dark:border-white dark:ring-slate-900"
                        : "border-transparent hover:border-slate-300 dark:hover:border-slate-600"
                    }`}
                  >
                    {color ? (
                      <span className={`h-5 w-5 rounded-full ${dashboardGroupColorDisplay(color)?.swatch.className ?? ""}`} />
                    ) : (
                      <span className="flex h-5 w-5 items-center justify-center rounded-full border border-dashed border-slate-400 text-slate-400">
                        <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                          <path strokeLinecap="round" strokeWidth={2.5} d="M6 18 18 6" />
                        </svg>
                      </span>
                    )}
                  </button>
                );
              })}
              {(() => {
                const current = renameDashboardGroup?.color ?? null;
                const customColor = isDashboardGroupCustomColor(current) ? current : null;
                const label = customColor
                  ? dashboardGroupColorLabel(customColor, t)
                  : t("pages.dashboard.groupColorCustom");
                return (
                  <label
                    data-dashboard-group-color-option="custom"
                    title={label}
                    className={`relative flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-2 transition-shadow focus-within:ring-2 focus-within:ring-blue-500/40 ${
                      customColor
                        ? "border-slate-900 ring-2 ring-white dark:border-white dark:ring-slate-900"
                        : "border-transparent hover:border-slate-300 dark:hover:border-slate-600"
                    }`}
                  >
                    <span
                      className="flex h-5 w-5 items-center justify-center rounded-full text-white"
                      style={
                        customColor
                          ? { backgroundColor: customColor }
                          : {
                              background:
                                "conic-gradient(#ef4444, #f59e0b, #22c55e, #06b6d4, #3b82f6, #8b5cf6, #ec4899, #ef4444)",
                            }
                      }
                    >
                      {!customColor && (
                        <svg className="h-3 w-3 drop-shadow" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                          <path strokeLinecap="round" strokeWidth={3} d="M12 5v14M5 12h14" />
                        </svg>
                      )}
                    </span>
                    <input
                      type="color"
                      aria-label={label}
                      value={customColor ?? "#3b82f6"}
                      onChange={(event) => {
                        const value = event.target.value.toLowerCase();
                        if (!isDashboardGroupCustomColor(value)) return;
                        setRenameDashboardGroup((current) =>
                          current ? { ...current, color: value } : current,
                        );
                      }}
                      className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                    />
                  </label>
                );
              })()}
            </div>
          </fieldset>
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={() => setRenameDashboardGroup(null)}
              className="w-full rounded-lg border border-border px-4 py-2 text-sm transition-colors hover:bg-slate-50 dark:hover:bg-slate-700 sm:w-auto"
            >
              {t("pages.dashboard.cancel")}
            </button>
            <button
              type="button"
              onClick={saveRenameDashboardGroup}
              disabled={!renameDashboardGroup?.name.trim() || updateDashboardGroup.isPending}
              className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm text-white transition-colors hover:bg-blue-700 disabled:opacity-50 sm:w-auto"
            >
              {t("pages.dashboard.save")}
            </button>
          </div>
        </div>
      </Modal>
      <Modal
        open={!!confirmGroupPostTarget}
        onClose={() => setConfirmGroupPostTarget(null)}
        title={t("pages.dashboard.confirmGroupPostUpgradeTitle")}
      >
        <div className="space-y-4" data-dashboard-confirm-group-post-upgrade>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {t("pages.dashboard.confirmGroupPostUpgradeUnknown", {
              name: confirmGroupPostTarget?.name ?? "",
              systems: Array.from(new Set((confirmGroupPostTarget?.upgradeUnknownSystems ?? []).map((entry) => entry.name))).join(", "),
            })}
          </p>
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={() => setConfirmGroupPostTarget(null)}
              className="w-full rounded-lg border border-border px-4 py-2 text-sm transition-colors hover:bg-slate-50 dark:hover:bg-slate-700 sm:w-auto"
            >
              {t("pages.dashboard.cancel")}
            </button>
            <button
              type="button"
              onClick={() => {
                if (confirmGroupPostTarget) startGroupPostUpgradeScript(confirmGroupPostTarget);
                setConfirmGroupPostTarget(null);
              }}
              className="w-full rounded-lg bg-amber-600 px-4 py-2 text-sm text-white transition-colors hover:bg-amber-700 sm:w-auto"
            >
              {t("pages.dashboard.confirmGroupPostUpgradeRun")}
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={!!deleteDashboardGroupTarget}
        onClose={() => setDeleteDashboardGroupTarget(null)}
        title={t("pages.dashboard.deleteGroup2")}
      >
        <div className="space-y-4">
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {t("pages.dashboard.deleteNameSystemsInThisGroupWillMove", {
              name: deleteDashboardGroupTarget?.name ?? "",
            })}
          </p>
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={() => setDeleteDashboardGroupTarget(null)}
              className="w-full rounded-lg border border-border px-4 py-2 text-sm transition-colors hover:bg-slate-50 dark:hover:bg-slate-700 sm:w-auto"
            >
              {t("pages.dashboard.cancel")}
            </button>
            <button
              type="button"
              onClick={confirmDeleteDashboardGroup}
              disabled={deleteDashboardGroup.isPending}
              className="w-full rounded-lg bg-red-600 px-4 py-2 text-sm text-white transition-colors hover:bg-red-700 disabled:opacity-50 sm:w-auto"
            >
              {t("pages.dashboard.delete")}
            </button>
          </div>
        </div>
      </Modal>

      <SystemActionModals
        action={systemAction}
        onActionChange={changeSystemAction}
        returnFocusTo={systemActionOpener}
      />
    </Layout>
  );
}
