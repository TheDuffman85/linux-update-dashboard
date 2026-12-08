import { useState, useEffect, useMemo, useRef } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";
import { Layout } from "../components/Layout";
import { SearchField } from "../components/SearchField";
import { AgoLabel } from "../components/AgoLabel";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { DashboardSystemGroups } from "../components/dashboard/DashboardSystemGroups";
import { GroupScriptsDialog } from "../components/dashboard/GroupScriptsModal";
import { UpgradeBatchBanner } from "../components/dashboard/UpgradeBatchBanner";
import { FULL_SYSTEM_ACTIONS, SystemActionModals, type SystemAction } from "../components/systems/SystemActions";
import { ActivityIcon, AvailableUpdatesIcon, InstalledPackagesIcon, SYSTEM_SECTION_IDS } from "../components/SystemSectionIcons";
import { CustomLinksMenu } from "../components/systems/CustomLinksMenu";
import { useDashboardLinkLookup, useDashboardStats, useDashboardSystems } from "../lib/dashboard";
import { useRefreshCache, useTrackedUpgradeBatch, useUpgradeAllBatch } from "../lib/updates";
import {
  useCreateDashboardGroup,
  useDashboardGroups,
  useDeleteDashboardGroup,
  useDismissGroupPostUpgradePending,
  useFetchSystem,
  useReorderDashboardGroups,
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
  dashboardSearchFiltersRunning,
  dashboardSearchIncludesHidden,
  filterDashboardSystems,
  isDashboardStatusFilterActive,
  updateRunningSelection,
  parseDashboardSearch,
  toggleDashboardStatusFilter,
} from "../lib/dashboard-search";
import type { DashboardStatusFilter, RunningSelection } from "../lib/dashboard-search";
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

export function getGroupSelectionState(
  systemIds: number[],
  selectedSystemIds: number[],
): "all" | "some" | "none" {
  const selectedCount = systemIds.filter((id) => selectedSystemIds.includes(id)).length;
  if (selectedCount === 0) return "none";
  return selectedCount === systemIds.length ? "all" : "some";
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

function getActiveManagers(system: System): string[] {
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

function supportsDefaultUpgradeModeOverride(system: System): boolean {
  const managers = getActiveManagers(system);
  return managers.includes("apt") || managers.includes("dnf");
}

function getUpgradeSystemRowClass({
  hasUpdates,
  isSelected,
}: {
  hasUpdates: boolean;
  isSelected: boolean;
}): string {
  const baseClass =
    "relative grid min-w-0 grid-cols-[minmax(0,1fr)] items-center gap-3 rounded-lg border p-3 pt-11 transition-colors sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:pt-3";

  if (!hasUpdates) {
    return [
      baseClass,
      "border-dashed border-slate-300 bg-slate-50/60",
      "dark:border-slate-600 dark:bg-slate-900/20",
    ].join(" ");
  }

  if (isSelected) {
    return [
      baseClass,
      "border-slate-300 bg-white ring-1 ring-inset ring-slate-100",
      "dark:border-slate-500 dark:bg-slate-700/55 dark:ring-slate-500/20",
    ].join(" ");
  }

  return [
    baseClass,
    "border-slate-200 bg-slate-50/70",
    "dark:border-slate-700 dark:bg-slate-800/45",
  ].join(" ");
}

function getUpgradeSystemNameClass({
  hasUpdates,
  isSelected,
}: {
  hasUpdates: boolean;
  isSelected: boolean;
}): string {
  if (!hasUpdates) {
    return "block min-w-0 flex-1 truncate text-sm text-slate-500 dark:text-slate-400";
  }

  return isSelected
    ? "block min-w-0 flex-1 truncate text-sm font-medium text-slate-900 dark:text-slate-50"
    : "block min-w-0 flex-1 truncate text-sm text-slate-500 dark:text-slate-400";
}

function isDefaultFullUpgradeEnabled(system: System): boolean {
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

const SHOW_RUNNING_AFTER_UPGRADE_STORAGE_KEY = "ludash.dashboard.show-running-after-upgrade";

export function readShowRunningAfterUpgrade(): boolean {
  try {
    return window.localStorage.getItem(SHOW_RUNNING_AFTER_UPGRADE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function persistShowRunningAfterUpgrade(value: boolean): void {
  try {
    window.localStorage.setItem(SHOW_RUNNING_AFTER_UPGRADE_STORAGE_KEY, String(value));
  } catch {
    // The choice still applies until the page is reloaded when storage is unavailable.
  }
}

const KEPT_RUNNING_IDS_STORAGE_KEY = "ludash.dashboard.kept-running-ids";

// The systems `is:running` keeps listing outlive the page, like the search in the address:
// opening a system and going back would otherwise drop the ones that have finished.
function readRunningSelection(): RunningSelection {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(KEPT_RUNNING_IDS_STORAGE_KEY) ?? "[]");
    // Earlier versions stored live selections as a plain array of IDs.
    const batch = Array.isArray(parsed?.batchIds);
    const ids: unknown = batch ? parsed.batchIds : parsed;
    if (Array.isArray(ids)) {
      return { mode: batch ? "batch" : "live", ids: new Set(ids.filter((id) => Number.isInteger(id))) };
    }
  } catch {
    // Start with a live selection if session storage is unavailable or invalid.
  }
  return { mode: "live", ids: new Set() };
}

function persistRunningSelection(selection: RunningSelection): void {
  try {
    if (selection.ids.size === 0) window.sessionStorage.removeItem(KEPT_RUNNING_IDS_STORAGE_KEY);
    else {
      const ids = [...selection.ids];
      const stored = selection.mode === "batch" ? { batchIds: ids } : ids;
      window.sessionStorage.setItem(KEPT_RUNNING_IDS_STORAGE_KEY, JSON.stringify(stored));
    }
  } catch {
    // The systems are still kept while the page stays open when storage is unavailable.
  }
}

function StatCard({
  label,
  value,
  color,
  hint,
  active = false,
  onClick,
}: {
  label: string;
  value: number;
  color: string;
  /** Tooltip saying what the card counts and, for filter cards, what clicking it does. */
  hint?: string;
  active?: boolean;
  onClick?: () => void;
}) {
  const content = (
    <>
      <div className={`text-2xl font-semibold ${color}`}>{value}</div>
      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">{label}</div>
    </>
  );
  if (!onClick) {
    return (
      <div className="bg-white dark:bg-slate-800 rounded-xl border border-border p-4 text-center" title={hint}>
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={hint}
      className={`bg-white dark:bg-slate-800 rounded-xl border p-4 text-center cursor-pointer transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
        active ? "border-blue-500 ring-1 ring-blue-500" : "border-border"
      }`}
    >
      {content}
    </button>
  );
}

// Full class names so Tailwind picks them up.
const STATS_GRID_CLASSES = ["lg:grid-cols-6", "lg:grid-cols-7", "lg:grid-cols-8", "lg:grid-cols-9", "lg:grid-cols-10"];

function getStatsGridClass(
  stats: { needsReboot: number; servicesNeedRestart: number; lifecycleWarnings: number },
  showRunning: boolean,
): string {
  const optionalCards =
    (showRunning ? 1 : 0) +
    (stats.needsReboot > 0 ? 1 : 0) +
    (stats.servicesNeedRestart > 0 ? 1 : 0) +
    (stats.lifecycleWarnings > 0 ? 1 : 0);
  return STATS_GRID_CLASSES[optionalCards];
}

function SystemCard({ system, upgrading, checking }: { system: Pick<System, "id" | "name" | "hostname" | "port" | "osName" | "isReachable" | "updateCount" | "securityCount" | "keptBackCount" | "needsReboot" | "serviceRestartCount" | "osLifecycleStatus" | "osLifecycleEolDate" | "osLifecycleDaysUntilEol" | "osLifecycleDaysUntilSupportEnd" | "osLifecycleLabel" | "cacheAge" | "cacheTimestamp" | "isStale" | "lastCheck" | "activeOperation" | "readOnly" | "hidden"> & Partial<Pick<System, "hostKeyStatus" | "proxyJumpChain" | "packageIssueCount" | "customLinks">>; upgrading: boolean; checking: boolean }) {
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
    <div className={`relative bg-white dark:bg-slate-800 rounded-xl border ${system.hidden === 1 ? "border-dashed border-slate-400 dark:border-slate-500" : "border-border"} hover:bg-slate-100 hover:border-slate-300 dark:hover:bg-slate-700 dark:hover:border-slate-600 transition-colors`}>
      <Link
        to={`/systems/${system.id}`}
        className="block p-4 rounded-xl"
      >
        {/* Room for the shortcuts in the top right corner, one more with custom links. */}
        <div className={`flex items-center gap-2 mb-2 min-w-0 ${hasCustomLinks ? "pr-32" : "pr-24"}`}>
          {upgrading || maintaining || checking ? (
            <span className={`spinner spinner-sm !w-3.5 !h-3.5 shrink-0 ${upgrading || maintaining ? "!border-blue-500" : "!border-sky-400"} !border-t-transparent`} />
          ) : (
            <span className={`w-3 h-3 rounded-full shrink-0 ${dotColor}`} />
          )}
          <h3 className="font-medium text-sm truncate">{system.name}</h3>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
          {system.hostname}
          {system.port !== 22 && `:${system.port}`}
        </p>
        {system.osName && (
          <p className="text-xs text-slate-400 truncate mt-0.5">{system.osName}</p>
        )}
        <div className="flex items-center justify-between mt-3">
          <div className="flex items-center gap-1.5 flex-wrap">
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
              <span className="text-amber-500" title={t("pages.dashboard.rebootRequired")}>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
              </span>
            )}
          </div>
          {system.cacheTimestamp && (
            <AgoLabel
              timestamp={system.cacheTimestamp}
              stale={system.isStale}
              className="text-[10px]"
            />
          )}
        </div>
      </Link>
      <div data-dashboard-system-section-links className="absolute top-3 right-3 flex items-center gap-0.5">
        {sectionLinks.map(({ id, label, Icon }) => (
          <Link
            key={id}
            to={`/systems/${system.id}#${id}`}
            title={label}
            aria-label={`${system.name}: ${label}`}
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-200 hover:text-blue-600 dark:text-slate-500 dark:hover:bg-slate-600 dark:hover:text-blue-400 transition-colors"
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
  // Hidden systems come along for the search and Edit mode; everything else uses the visible ones.
  const { data: allSystems, dataUpdatedAt } = useDashboardSystems(upgradingCount > 0);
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
  const hasStatusFilter = parseDashboardSearch(systemSearch).filters.length > 0;
  const statFilterProps = (filter: DashboardStatusFilter) => ({
    active: isDashboardStatusFilterActive(systemSearch, filter),
    hint: t(`pages.dashboard.statHint.${filter}`),
    onClick: () => setSystemSearch((current) => toggleDashboardStatusFilter(current, filter)),
  });
  const runningFilterActive = dashboardSearchFiltersRunning(systemSearch);
  const [runningSelection, setRunningSelection] = useState<RunningSelection>(() =>
    runningFilterActive ? readRunningSelection() : { mode: "live", ids: new Set() },
  );
  useEffect(() => persistRunningSelection(runningSelection), [runningSelection]);
  const runningSystemIds = useMemo(
    () => (allSystems ?? []).filter((s) => s.activeOperation || isUpgrading(s.id)).map((s) => s.id),
    [allSystems, isUpgrading],
  );
  const wasFilteringRunningRef = useRef(runningFilterActive);
  useEffect(() => {
    const wasFiltering = wasFilteringRunningRef.current;
    wasFilteringRunningRef.current = runningFilterActive;
    setRunningSelection((current) =>
      updateRunningSelection(current, { filtering: runningFilterActive, wasFiltering, runningIds: runningSystemIds }),
    );
  }, [runningFilterActive, runningSelection.mode, runningSystemIds]);
  const batchFilterActive = runningFilterActive && runningSelection.mode === "batch";
  const progress = upgradeAllBatch.isPending && upgradeAllBatch.variables
    ? { total: upgradeAllBatch.variables.length, finished: 0, failed: 0 }
    : trackedBatch.progress.data;
  const batchRunning = upgradeAllBatch.isPending || (!!progress && progress.finished < progress.total);
  // Visible systems only, like the other status cards.
  const runningCount = systems?.filter((s) => s.activeOperation || isUpgrading(s.id)).length ?? 0;
  const showRunningCard = runningCount > 0 || runningFilterActive;
  const clearRunningFilter = () => setSystemSearch((current) => toggleDashboardStatusFilter(current, null));
  const [showRunningAfterUpgrade, setShowRunningAfterUpgrade] = useState(readShowRunningAfterUpgrade);
  const toggleShowRunningAfterUpgrade = () => {
    const next = !showRunningAfterUpgrade;
    persistShowRunningAfterUpgrade(next);
    setShowRunningAfterUpgrade(next);
  };
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);
  const [selectedSystemIds, setSelectedSystemIds] = useState<number[]>([]);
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
  // Whether everything has finished is judged on the systems the search lists, hidden ones
  // included when it asks for them, not on the visible-only count of the card: an operation
  // the search does not list does not hold the notice back.
  const runningSystemIdSet = useMemo(() => new Set(runningSystemIds), [runningSystemIds]);
  const runningListedSystems = useMemo(
    () => runningFilterActive && displayedSystems
      ? filterDashboardSystems(displayedSystems, systemSearch, t, runningSelection)
      : [],
    [displayedSystems, runningSelection, runningFilterActive, systemSearch, t],
  );
  // Not while Upgrade All is being sent: its systems are kept before the server reports them.
  const allRunningFinished =
    !batchFilterActive &&
    runningListedSystems.length > 0 &&
    runningListedSystems.every((s) => !runningSystemIdSet.has(s.id)) &&
    !upgradeAllBatch.isPending;
  // With nothing listed, "nothing is running" holds only when no system the search can show runs.
  const runningDisplayedCount = displayedSystems?.filter((s) =>
    runningSystemIdSet.has(s.id) && (runningSelection.mode === "live" || runningSelection.ids.has(s.id)),
  ).length ?? 0;
  const [renameDashboardGroup, setRenameDashboardGroup] = useState<DashboardGroup | null>(null);
  const [deleteDashboardGroupTarget, setDeleteDashboardGroupTarget] = useState<DashboardGroup | null>(null);
  const [groupScriptsTarget, setGroupScriptsTarget] = useState<DashboardGroup | null>(null);
  const [confirmGroupPostTarget, setConfirmGroupPostTarget] = useState<DashboardGroup | null>(null);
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
    confirmGroupPostTarget !== null;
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
      onSuccess: () => addToast(t("pages.dashboard.cacheClearedRefreshingAllSystems"), "info"),
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const hasRefreshInProgress =
    refreshCache.isPending ||
    (systems?.some((s) => s.activeOperation?.type === "check") ?? false);
  const disableRefreshAll = refreshCache.isPending || hasActiveOps;
  const systemsWithUpdates = useMemo(
    () => systems?.filter((s) => isUpgradeAllEligible(s, isUpgrading(s.id))) ?? [],
    [systems, isUpgrading],
  );
  const disableUpgradeLauncher = upgradeAllBatch.isPending;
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
  const defaultSelectedSystemIds = orderedModalCandidateSystems
    .filter(isPreselectedForUpgradeAll)
    .map((s) => s.id);
  const selectedSystems = modalSystems.filter(
    (s) => selectedSystemIds.includes(s.id) && s.updateCount > 0,
  );
  const selectedUpdateCount = selectedSystems.reduce((sum, s) => sum + s.updateCount, 0);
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

  const openUpgradeConfirm = (scope: UpgradeScope | null = null) => {
    const knownGroupIds = new Set(dashboardGroups.map((group) => group.id));
    const candidates = orderedModalCandidateSystems.filter((system) =>
      isSystemInUpgradeScope(system, scope, knownGroupIds)
    );
    const candidateIds = new Set(candidates.map((system) => system.id));
    setUpgradeScope(scope);
    setSelectedSystemIds(defaultSelectedSystemIds.filter((id) => candidateIds.has(id)));
    setUpgradeModalSystems(candidates);
    setFullUpgradeSelections(Object.fromEntries(
      candidates.map((s) => [s.id, isDefaultFullUpgradeEnabled(s)])
    ));
    setShowUpgradeConfirm(true);
  };

  const closeUpgradeConfirm = () => {
    setShowUpgradeConfirm(false);
    setUpgradeScope(null);
    setSelectedSystemIds([]);
    setUpgradeModalSystems([]);
    setFullUpgradeSelections({});
  };

  const toggleSystemSelection = (systemId: number) => {
    setSelectedSystemIds((current) =>
      current.includes(systemId)
        ? current.filter((id) => id !== systemId)
        : [...current, systemId]
    );
  };

  const toggleGroupSelection = (systemIds: number[]) => {
    setSelectedSystemIds((current) =>
      getGroupSelectionState(systemIds, current) === "all"
        ? current.filter((id) => !systemIds.includes(id))
        : [...current, ...systemIds.filter((id) => !current.includes(id))]
    );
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
      };
    });
    const batchSelection: RunningSelection | null = showRunningAfterUpgrade
      ? { mode: "batch", ids: new Set(items.map((item) => item.systemId)) }
      : null;
    if (batchSelection) {
      setRunningSelection(batchSelection);
      setSystemSearch("is:running");
    }
    upgradeAllBatch.mutate(items, {
      onSuccess: () => {
        if (!batchSelection && batchFilterActive) setSystemSearch("");
        addToast(t("pages.dashboard.upgradeAllQueuedForCountSystemlabel", {
          count: items.length,
          systemLabel: items.length === 1 ? t("pages.dashboard.system") : t("pages.dashboard.systems"),
        }), "info");
      },
      onError: (err) => {
        if (batchSelection) {
          setRunningSelection((current) => current === batchSelection ? runningSelection : current);
        }
        addToast(err.message, "danger");
      },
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

  return (
    <Layout
      title={t("pages.dashboard.dashboard")}
      actions={
        isReadOnly ? undefined : (
        <div className="flex items-center gap-2 flex-wrap justify-end">
          <button
            onClick={handleRefresh}
            disabled={disableRefreshAll}
            className="px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            {hasRefreshInProgress ? (
              <span className="flex items-center gap-1.5">
                <span className="spinner spinner-sm" />
                {t("pages.dashboard.refreshing")}
              </span>
            ) : (
              t("pages.dashboard.refreshAll")
            )}
          </button>
          <button
            onClick={() => openUpgradeConfirm()}
            disabled={disableUpgradeLauncher}
            className="px-3 py-1.5 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            {t("pages.dashboard.upgradeAll")}
          </button>
        </div>
        )
      }
    >
      {/* Stats */}
      {stats && (
        <div className={`grid grid-cols-2 sm:grid-cols-3 ${getStatsGridClass(stats, showRunningCard)} gap-3 mb-6`}>
          <StatCard label={t("pages.dashboard.totalSystems")} value={stats.total} color="text-slate-700 dark:text-slate-100" hint={t(hasStatusFilter ? "pages.dashboard.statHint.totalClear" : "pages.dashboard.statHint.total")} onClick={hasStatusFilter ? () => setSystemSearch((current) => toggleDashboardStatusFilter(current, null)) : undefined} />
          {showRunningCard && (
            <StatCard label={t("pages.dashboard.running")} value={runningCount} color="text-blue-600 dark:text-blue-400" {...statFilterProps("running")} />
          )}
          <StatCard label={t("pages.dashboard.upToDate2")} value={stats.upToDate} color="text-slate-700 dark:text-slate-100" {...statFilterProps("uptodate")} />
          <StatCard label={t("pages.dashboard.needUpdates")} value={stats.needsUpdates} color="text-amber-600 dark:text-amber-500" {...statFilterProps("updates")} />
          {stats.needsReboot > 0 && (
            <StatCard label={t("pages.dashboard.needsReboot")} value={stats.needsReboot} color="text-amber-600 dark:text-amber-500" {...statFilterProps("reboot")} />
          )}
          {stats.servicesNeedRestart > 0 && (
            <StatCard label={t("pages.dashboard.needServiceRestart")} value={stats.servicesNeedRestart} color="text-amber-600 dark:text-amber-500" {...statFilterProps("restart")} />
          )}
          {stats.lifecycleWarnings > 0 && (
            <StatCard label={t("pages.dashboard.osWarnings")} value={stats.lifecycleWarnings} color="text-amber-600 dark:text-amber-500" {...statFilterProps("os-warning")} />
          )}
          <StatCard label={t("pages.dashboard.checkIssues")} value={stats.checkIssues} color="text-amber-600 dark:text-amber-500" {...statFilterProps("issues")} />
          <StatCard label={t("pages.dashboard.unreachable")} value={stats.unreachable} color="text-red-600 dark:text-red-500" {...statFilterProps("unreachable")} />
          <StatCard label={t("pages.dashboard.totalUpdates")} value={stats.totalUpdates} color="text-slate-700 dark:text-slate-100" hint={t("pages.dashboard.statHint.totalUpdates")} />
        </div>
      )}

      {(batchFilterActive || trackedBatch.batchId || upgradeAllBatch.isPending) && (
        <UpgradeBatchBanner
          progress={progress}
          running={batchRunning}
          unavailable={trackedBatch.progress.isError && !upgradeAllBatch.isPending}
          action={
            batchFilterActive
              ? {
                  label: t("pages.dashboard.showAllSystems"),
                  onClick: () => {
                    setSystemSearch("");
                    // A finished batch has nothing left to report once all systems are shown.
                    if (!batchRunning) trackedBatch.dismiss();
                  },
                }
              : !upgradeAllBatch.isPending && (trackedBatch.progress.isError || (progress && progress.finished === progress.total))
                ? { label: t("pages.dashboard.dismiss"), onClick: trackedBatch.dismiss }
                : undefined
          }
        />
      )}

      {allRunningFinished && (
        <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-white px-4 py-3 text-sm text-slate-600 dark:bg-slate-800 dark:text-slate-300">
          <span>{t("pages.dashboard.allOperationsFinished")}</span>
          <button
            type="button"
            onClick={clearRunningFilter}
            className="px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
          >
            {t("pages.dashboard.showAllSystems")}
          </button>
        </div>
      )}

      {/* System cards grid. A group's recovery warning is shown even when all its
          systems are hidden, since batches upgrade hidden systems too. While a
          link's lookup is pending or failed, its state replaces the systems, and
          the empty state as well: neither is known yet. */}
      {allSystems && displayedSystems && (allSystems.length > 0 || dashboardGroups.some(hasGroupRecoveryWarning)) ? (
        <DashboardSystemGroups
          search={systemSearch}
          runningSelection={runningSelection}
          resultsOverride={linkLookupPanel}
          noResultsMessage={runningFilterActive && runningDisplayedCount === 0 ? t("pages.dashboard.noOperationRunning") : undefined}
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
          onAddSystem={isReadOnly ? undefined : () => changeSystemAction({ kind: "add" })}
          onSystemAction={isReadOnly ? undefined : (action) => void handleSystemAction(action)}
          loadingSystemId={loadingEditSystemId}
          onRenameGroup={handleRenameDashboardGroup}
          onDeleteGroup={handleDeleteDashboardGroup}
          onUpgradeGroup={
            disableUpgradeLauncher || isReadOnly
              ? undefined
              : (groupId, name) => openUpgradeConfirm({ groupId, name })
          }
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
            <SystemCard
              system={s}
              upgrading={!isPostUpgradeRecheck(s.activeOperation) && (isUpgrading(s.id) || !!s.activeOperation?.type?.includes("upgrade"))}
              checking={isPostUpgradeRecheck(s.activeOperation) || isPostAutoremoveRecheck(s.activeOperation) || s.activeOperation?.type === "check" || s.activeOperation?.type === "package_manager_repair"}
            />
          )}
        />
      ) : linkLookupPanel ?? (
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

      <Modal
        open={showUpgradeConfirm}
        onClose={closeUpgradeConfirm}
        title={
          upgradeScope
            ? t("pages.dashboard.upgradeGroupName", { name: upgradeScope.name })
            : t("pages.dashboard.upgradeAllSystems")
        }
      >
        <p className="mb-4 text-sm text-slate-600 dark:text-slate-300">
          {t("pages.dashboard.applyUpdatesUpdatelabelAcrossSystemsSystemlabel", {
            updates: selectedUpdateCount,
            updateLabel: selectedUpdateCount === 1 ? t("pages.dashboard.update") : t("pages.dashboard.updates"),
            systems: selectedSystems.length,
            systemLabel: selectedSystems.length === 1 ? t("pages.dashboard.system") : t("pages.dashboard.systems"),
          })}
        </p>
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
                      )}
                      onToggleSelection={() =>
                        toggleGroupSelection(group.systems.map((system) => system.id))
                      }
                    />
                    <ul className="min-h-6 space-y-2">
                      {group.systems.map((s) => {
                        const isSelected = isUpgradePresetSelected(s, selectedSystemIds);
                        const canOverrideMode = supportsDefaultUpgradeModeOverride(s);
                        const fullUpgradeEnabled = fullUpgradeSelections[s.id] ?? false;
                        const fullUpgradeSaving =
                          updateSystemUpgradeMode.isPending &&
                          updateSystemUpgradeMode.variables?.systemId === s.id;
                        return (
                          <li
                            key={s.id}
                            className={getUpgradeSystemRowClass({ hasUpdates: true, isSelected })}
                          >
                            <div className="flex min-w-0 flex-wrap items-center gap-3">
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleSystemSelection(s.id)}
                                className="shrink-0 rounded"
                                aria-label={t(
                                  isSelected
                                    ? "pages.dashboard.excludeNameFromThisUpgrade"
                                    : "pages.dashboard.includeNameInThisUpgrade",
                                  { name: s.name },
                                )}
                              />
                              <span className={getUpgradeSystemNameClass({ hasUpdates: true, isSelected })}>
                                {s.name}
                              </span>
                              {canOverrideMode && (
                                <button
                                  type="button"
                                  onClick={() => toggleFullUpgradeSelection(s.id)}
                                  disabled={fullUpgradeSaving}
                                  aria-pressed={fullUpgradeEnabled}
                                  className={`shrink-0 rounded-md border px-2.5 py-1 text-xs whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                    fullUpgradeEnabled
                                      ? "border-blue-600 bg-blue-600 text-white"
                                      : "border-border bg-white text-slate-600 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                                  }`}
                                  title={t("pages.dashboard.toggleAndSaveFullUpgradeForThisSystem")}
                                >
                                  {t("pages.dashboard.fullUpgrade")}
                                </button>
                              )}
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 sm:justify-start">
                              <Badge variant="warning" small>
                                {t("pages.dashboard.countUpdates", { count: s.updateCount })}
                              </Badge>
                              {s.securityCount > 0 && (
                                <Badge variant="danger" small>{t("pages.dashboard.countSecurity", { count: s.securityCount })}</Badge>
                              )}
                              {s.keptBackCount > 0 && (
                                <Badge variant="muted" small>{t("pages.dashboard.countKeptBack", { count: s.keptBackCount })}</Badge>
                              )}
                            </div>
                            <span
                              className="absolute right-3 top-3 shrink-0 sm:static"
                              title={t("pages.dashboard.systemUpgradePriorityHelp")}
                            >
                              <Badge variant="muted" small>
                                {t("pages.dashboard.updatePriority")}: {s.updatePriority ?? 1}
                              </Badge>
                            </span>
                          </li>
                        );
                      })}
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
        <label className="mb-4 flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
          <input
            type="checkbox"
            checked={showRunningAfterUpgrade}
            onChange={toggleShowRunningAfterUpgrade}
            className="rounded"
          />
          {t("pages.dashboard.filterDashboardToSystemsInThisRun")}
        </label>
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
