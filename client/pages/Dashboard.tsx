import { useState, useEffect, useMemo, useRef } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";
import { Layout } from "../components/Layout";
import { SearchField } from "../components/SearchField";
import { AgoLabel } from "../components/AgoLabel";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { DashboardSummary } from "../components/dashboard/DashboardSummary";
import { DashboardSystemGroups } from "../components/dashboard/DashboardSystemGroups";
import { GroupScriptsDialog } from "../components/dashboard/GroupScriptsModal";
import { MaintenanceModal, type MaintenanceKind } from "../components/dashboard/MaintenanceModal";
import { getGroupSelectionState, SystemGroupHeading, type DialogSystemGroup } from "../components/dashboard/SystemGroupHeading";
import { UpgradeBatchBanner } from "../components/dashboard/UpgradeBatchBanner";
import { ManagerFilter } from "../components/systems/ManagerFilter";
import { addToManagerCount, getManagerCount, type ManagerCounts } from "../../shared/manager-counts";
import { countAvailableUpdates, countUpdatesInRun, getExcludedInRun, getRunManagers, selectAllInRun, UpgradeSystemRow, type UpgradeSelection } from "../components/dashboard/UpgradeSystemRow";
import { FullUpgradeToggle } from "../components/FullUpgradeToggle";
import { RefreshButton } from "../components/RefreshButton";
import { UpgradeMenuButton } from "../components/UpgradeMenuButton";
import { FULL_SYSTEM_ACTIONS, SystemActionModals, type SystemAction } from "../components/systems/SystemActions";
import { ActivityIcon, AvailableUpdatesIcon, InstalledPackagesIcon, ServiceRestartIcon, SYSTEM_SECTION_IDS } from "../components/SystemSectionIcons";
import { CustomLinksMenu } from "../components/systems/CustomLinksMenu";
import { useDashboardLinkLookup, useDashboardStats, useDashboardSystems } from "../lib/dashboard";
import {
  LOST_UPGRADE_JOB_RECOVERY_OUTPUT,
  useAutoremoveAll,
  useRebootAll,
  useRefreshCache,
  useTrackedUpgradeBatch,
  useUpgradeAllBatch,
  type ExcludedPackage,
  type MaintenanceTarget,
} from "../lib/updates";
import {
  useAvailableUpdates,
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
import { getActiveManagers, getFullUpgradeState, isDefaultFullUpgradeEnabled, supportsDefaultUpgradeModeOverride } from "../lib/upgrade-mode";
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

export function compareUpgradeModalGroups(
  a: Pick<DialogSystemGroup, "id" | "name" | "updatePriority">,
  b: Pick<DialogSystemGroup, "id" | "name" | "updatePriority">,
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

function isUpgradeAllEligible(system: System, locallyUpgrading: boolean): boolean {
  return system.updateCount > 0 && system.readOnly !== 1 && !locallyUpgrading && !system.activeOperation;
}

/**
 * What the upgrade button and its menu offer for `systems`, the visible systems of a
 * group or of the whole dashboard. An action some system supports stays listed, but is
 * disabled while none of the systems that `isAvailable` accepts could run it.
 */
export function getUpgradeControls(
  systems: System[],
  isAvailable: (system: System) => boolean,
) {
  const changeable = systems.filter((system) => system.readOnly !== 1);
  const available = changeable.filter(isAvailable);
  return {
    hasChangeableSystems: changeable.length > 0,
    canUpgrade: available.some((system) => system.updateCount > 0),
    offersAutoremove: changeable.some(supportsAutoremove),
    canAutoremove: available.some(supportsAutoremove),
    canReboot: available.length > 0,
  };
}

function supportsAutoremove(system: System): boolean {
  return (system.autoremoveSupport?.supportedManagers.length ?? 0) > 0;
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

export function sumUpdateCountsByManager(
  systems: Array<Pick<System, "updateCountsByManager">>,
): ManagerCounts {
  const totals: ManagerCounts = {};
  for (const { updateCountsByManager = {} } of systems) {
    for (const [manager, count] of Object.entries(updateCountsByManager)) {
      addToManagerCount(totals, manager, count);
    }
  }
  return totals;
}

export function isUpgradeAllSubmitDisabled(selectedSystemsCount: number, busy: boolean): boolean {
  return selectedSystemsCount === 0 || busy;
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
  const maintaining = updateState === "maintaining" || updateState === "rebooting" || updateState === "reboot_queued";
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
          ) : updateState === "rebooting" ? (
            <Badge variant="info" small>{t("pages.systemDetail.rebooting")}</Badge>
          ) : updateState === "reboot_queued" ? (
            <Badge variant="info" small>{t("pages.dashboard.rebootQueued")}</Badge>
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
            <span
              role="img"
              aria-label={t("pages.dashboard.countServicesToRestart", { count: system.serviceRestartCount })}
              className="text-amber-600 dark:text-amber-400"
              title={t("pages.dashboard.countServicesToRestart", { count: system.serviceRestartCount })}
            >
              <ServiceRestartIcon className="w-3.5 h-3.5" />
            </span>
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
  const autoremoveAll = useAutoremoveAll();
  const rebootAll = useRebootAll();
  // Hidden systems come along for the search and Edit mode; everything else uses the visible ones.
  const {
    data: allSystems,
    dataUpdatedAt,
    isLoading: loadingSystems,
    isError: systemsFailed,
    refetch: retrySystems,
  } = useDashboardSystems(upgradingCount > 0 || autoremoveAll.isPending || rebootAll.isPending);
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
  const progress = upgradeAllBatch.isPending && upgradeAllBatch.variables
    ? { total: upgradeAllBatch.variables.items.length, finished: 0, failed: 0 }
    : trackedBatch.progress.data;
  const batchRunning = upgradeAllBatch.isPending || (!!progress && progress.finished < progress.total);
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);
  const [selectedSystemIds, setSelectedSystemIds] = useState<number[]>([]);
  // Single updates left out of the next run, by system.
  const [excludedPackages, setExcludedPackages] = useState<Record<number, ExcludedPackage[]>>({});
  // Systems whose updates the upgrade dialog shows. Every system is collapsed when it opens.
  const [expandedUpgradeSystemIds, setExpandedUpgradeSystemIds] = useState<number[]>([]);
  // Limits the next run to one package manager, on every system or on single ones.
  const [upgradeManager, setUpgradeManager] = useState<string | null>(null);
  const [systemUpgradeManagers, setSystemUpgradeManagers] = useState<Record<number, string | null>>({});
  const [fullUpgradeSelections, setFullUpgradeSelections] = useState<Record<number, boolean>>({});
  const [upgradeModalSystems, setUpgradeModalSystems] = useState<System[]>([]);
  const [upgradeScope, setUpgradeScope] = useState<UpgradeScope | null>(null);
  const [maintenanceTarget, setMaintenanceTarget] = useState<{ kind: MaintenanceKind; scope: UpgradeScope | null } | null>(null);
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
    maintenanceTarget !== null ||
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

  const handleRefresh = (group?: { name: string; systemIds: number[] }) => {
    refreshCache.mutate(group?.systemIds, {
      onSuccess: () => addToast(
        group ? t("pages.dashboard.refreshingName", { name: group.name }) : t("pages.dashboard.refreshingAllSystems"),
        "info",
      ),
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
  const getSystemUpgradeManager = (systemId: number): string | null =>
    upgradeManager ?? systemUpgradeManagers[systemId] ?? null;
  const getUpgradeSelection = (system: System): UpgradeSelection => ({
    isSelected: isUpgradePresetSelected(system, selectedSystemIds),
    excluded: excludedPackages[system.id] ?? [],
  });
  const availableUpdates = useAvailableUpdates(
    modalSystems.filter((system) => excludedPackages[system.id]?.length).map((system) => system.id),
  );
  const countSystemUpdatesInRun = (system: System): number =>
    countUpdatesInRun(
      system,
      getUpgradeSelection(system),
      getSystemUpgradeManager(system.id),
      fullUpgradeSelections[system.id] ?? false,
      availableUpdates.get(system.id),
    );
  const selectedSystems = modalSystems.filter((system) => countSystemUpdatesInRun(system) > 0);
  const selectedUpdateCount = selectedSystems.reduce((sum, system) => sum + countSystemUpdatesInRun(system), 0);
  const upgradeCountsByManager = sumUpdateCountsByManager(modalSystems);
  const upgradeManagers = getRunManagers(modalSystems.flatMap(getActiveManagers), upgradeCountsByManager, upgradeManager);
  const listedModalSystems = upgradeManager === null
    ? modalSystems
    : modalSystems.filter((system) => getManagerCount(system.updateCountsByManager, upgradeManager) > 0);
  const knownGroupIds = new Set(dashboardGroups.map((group) => group.id));

  /** Groups systems for a dialog, in the order their priorities give. */
  const groupSystemsForDialog = (dialogSystems: System[]): DialogSystemGroup[] => {
    const groups: DialogSystemGroup[] = dashboardGroups
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id - b.id)
      .map((group) => ({
        key: String(group.id),
        id: group.id,
        name: group.name,
        updatePriority:
          group.updatePriority ?? Math.min(99, Math.max(1, group.sortOrder + 1)),
        systems: dialogSystems
          .filter((system) => system.dashboardGroupId === group.id)
          .sort(compareUpgradeModalSystems),
      }));
    const ungroupedSystems = dialogSystems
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
  };
  const orderedGroupsForModal = showUpgradeConfirm ? groupSystemsForDialog(listedModalSystems) : [];

  const openUpgradeConfirm = (scope: UpgradeScope | null = null) => {
    const candidates = orderedModalCandidateSystems.filter((system) =>
      isSystemInUpgradeScope(system, scope, knownGroupIds)
    );
    const candidateIds = new Set(candidates.map((system) => system.id));
    setUpgradeScope(scope);
    setSelectedSystemIds(defaultSelectedSystemIds.filter((id) => candidateIds.has(id)));
    setExcludedPackages({});
    setExpandedUpgradeSystemIds([]);
    setUpgradeManager(null);
    setSystemUpgradeManagers({});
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
    setExcludedPackages({});
    setExpandedUpgradeSystemIds([]);
    setUpgradeManager(null);
    setSystemUpgradeManagers({});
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

  const allUpgradeSystemsExpanded = listedModalSystems.every((system) => expandedUpgradeSystemIds.includes(system.id));

  const toggleUpgradeSystemExpanded = (systemId: number) => {
    setExpandedUpgradeSystemIds((current) =>
      current.includes(systemId)
        ? current.filter((id) => id !== systemId)
        : [...current, systemId]
    );
  };

  const getUpgradeGroupState = (groupSystems: System[]) =>
    getGroupSelectionState(
      groupSystems.map((system) => system.id),
      selectedSystems.map((system) => system.id),
      Object.fromEntries(groupSystems
        .filter((system) =>
          countSystemUpdatesInRun(system) < countAvailableUpdates(system, getSystemUpgradeManager(system.id)))
        .map(({ id }) => [id, excludedPackages[id] ?? []])),
    );

  const toggleGroupSelection = (groupSystems: System[]) => {
    const isSelected = getUpgradeGroupState(groupSystems) !== "all";
    for (const system of groupSystems) {
      changeSystemSelection(system.id, isSelected
        ? selectAllInRun(getUpgradeSelection(system), getSystemUpgradeManager(system.id))
        : { isSelected: false, excluded: [] });
    }
  };

  const fullUpgradeSystemIds = listedModalSystems
    .filter((system) => supportsDefaultUpgradeModeOverride(system, getSystemUpgradeManager(system.id)))
   .map((system) => system.id);
  const allFullUpgradeState = getFullUpgradeState(fullUpgradeSystemIds, fullUpgradeSelections);

  /** Shows the new mode at once, and takes it back for the systems it could not be saved for. */
  const saveFullUpgrade = async (systemIds: number[], fullUpgrade: boolean) => {
    const changedIds = systemIds.filter((id) => (fullUpgradeSelections[id] ?? false) !== fullUpgrade);
    const showMode = (ids: number[], enabled: boolean) =>
      setFullUpgradeSelections((current) => ({ ...current, ...Object.fromEntries(ids.map((id) => [id, enabled])) }));
    showMode(changedIds, fullUpgrade);
    const failures = await updateSystemUpgradeMode.mutateAsync({ systemIds: changedIds, fullUpgrade });
    if (failures.length === 0) return;
    showMode(failures.map(({ systemId }) => systemId), !fullUpgrade);
    addToast(
      failures.map(({ systemId, message }) => `${latestSystemsById.get(systemId)?.name ?? systemId}: ${message}`).join("; "),
      "danger",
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
    const systemsToUpgrade = selectedSystems;
    if (systemsToUpgrade.length === 0) return;

    const fullUpgradeBySystemId = fullUpgradeSelections;
    closeUpgradeConfirm();
    const items = systemsToUpgrade.map((s) => {
      const canOverrideMode = supportsDefaultUpgradeModeOverride(s);
      const defaultUpgradeModeOverride = !canOverrideMode
        ? undefined
        : fullUpgradeBySystemId[s.id]
          ? "aggressive" as const
          : "standard" as const;
      const pkgManager = getSystemUpgradeManager(s.id);
      const excluded = getExcludedInRun(excludedPackages[s.id] ?? [], pkgManager);
      return {
        systemId: s.id,
        defaultUpgradeModeOverride,
        ...(excluded.length ? { excludedPackages: excluded } : {}),
        ...(pkgManager ? { pkgManager } : {}),
      };
    });
    upgradeAllBatch.mutate({ items }, {
      onSuccess: () => {
        addToast(t("pages.dashboard.upgradeQueuedForCountSystemlabel", {
          count: items.length,
          systemLabel: items.length === 1 ? t("pages.dashboard.system") : t("pages.dashboard.systems"),
        }), "info");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  // Until the systems are loaded again, they do not show that a reboot holds them.
  const rebootingSystemIds = new Set(
    rebootAll.isPending && dataUpdatedAt <= rebootAll.submittedAt ? rebootAll.variables.map(({ id }) => id) : [],
  );
  const isSystemIdle = (system: System) =>
    !system.activeOperation && !isUpgrading(system.id) && !rebootingSystemIds.has(system.id);

  const maintenanceSystems = maintenanceTarget
    ? (systems ?? [])
        .filter((system) =>
          system.readOnly !== 1 &&
          isSystemIdle(system) &&
          isSystemInUpgradeScope(system, maintenanceTarget.scope, knownGroupIds) &&
          (maintenanceTarget.kind === "reboot" || supportsAutoremove(system))
        )
    : [];

  const runMaintenance = async (kind: MaintenanceKind, targets: MaintenanceTarget[]) => {
    setMaintenanceTarget(null);
    const names = new Map(systems?.map((system) => [system.id, system.name]));
    try {
      const results = await (kind === "reboot" ? rebootAll : autoremoveAll).mutateAsync(targets);
      if (!results) {
        addToast(LOST_UPGRADE_JOB_RECOVERY_OUTPUT, "info");
        return;
      }
      const problems = results.filter((result) => result.status !== "success");
      const summary = t(kind === "reboot" ? "pages.dashboard.rebootResult" : "pages.dashboard.autoremoveResult", {
        succeeded: results.length - problems.length,
        total: results.length,
      });
      addToast(
        problems.length > 0
          ? `${summary}. ${t("pages.dashboard.checkTheseSystems", {
              systems: problems.map((result) => names.get(result.systemId) ?? result.systemId).join(", "),
            })}`
          : summary,
        problems.length === 0 ? "success" : problems.some((result) => result.status === "failed") ? "danger" : "info",
      );
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), "danger");
    }
  };

  /** The upgrade button of a group, or with no scope that of the whole dashboard. */
  const renderUpgradeButton = (scope: UpgradeScope | null) => {
    const controls = getUpgradeControls(
      (systems ?? []).filter((system) => isSystemInUpgradeScope(system, scope, knownGroupIds)),
      // Busy systems count for the whole dashboard, so its button doesn't flicker while
      // a check or an upgrade runs. A group can easily be busy as a whole.
      scope ? isSystemIdle : () => true,
    );
    if (scope && !controls.hasChangeableSystems) return null;
    const menuLabel = t("pages.systemDetail.showMaintenanceActions");
    const items = [
      ...(controls.offersAutoremove ? [{
        key: "autoremove",
        label: t("pages.systemDetail.autoremove"),
        onSelect: () => setMaintenanceTarget({ kind: "autoremove", scope }),
        danger: true,
        disabled: !controls.canAutoremove,
      }] : []),
      {
        key: "reboot",
        label: t("pages.systemDetail.reboot"),
        onSelect: () => setMaintenanceTarget({ kind: "reboot", scope }),
        danger: true,
        disabled: !controls.canReboot,
      },
    ];
    return (
      <UpgradeMenuButton
        label={t("pages.systemDetail.upgrade")}
        title={scope ? t("pages.dashboard.upgradeSystemsInName", { name: scope.name }) : undefined}
        onUpgrade={() => openUpgradeConfirm(scope)}
        upgradeDisabled={upgradeAllBatch.isPending || !controls.canUpgrade}
        menuLabel={scope ? `${scope.name}: ${menuLabel}` : menuLabel}
        menuDisabled={items.every((item) => item.disabled)}
        items={items}
      />
    );
  };

  const renderGroupControls = (groupId: number | null, name: string) => {
    const scope = { groupId, name };
    // Like the dashboard's own refresh, this includes hidden systems.
    const members = (allSystems ?? []).filter((system) => isSystemInUpgradeScope(system, scope, knownGroupIds));
    return (
      <>
        <RefreshButton
          label={t("pages.systemDetail.refresh")}
          title={t("pages.dashboard.refreshSystemsInName", { name })}
          refreshing={members.some((system) => system.activeOperation?.type === "check")}
          refreshingLabel={t("pages.dashboard.refreshing")}
          disabled={refreshCache.isPending || members.length === 0 || members.some((system) => system.activeOperation)}
          onClick={() => handleRefresh({ name, systemIds: members.map((system) => system.id) })}
        />
        {renderUpgradeButton(scope)}
      </>
    );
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
            <RefreshButton
              label={t("pages.systemDetail.refresh")}
              title={t("pages.dashboard.refreshAll")}
              refreshing={hasRefreshInProgress}
              refreshingLabel={t("pages.dashboard.refreshing")}
              disabled={disableRefreshAll}
              onClick={() => handleRefresh()}
            />
            {renderUpgradeButton(null)}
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
          renderGroupControls={isReadOnly ? undefined : renderGroupControls}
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

      <Modal
        open={showUpgradeConfirm}
        onClose={closeUpgradeConfirm}
        title={
          upgradeScope
            ? t("pages.dashboard.upgradeGroupName", { name: upgradeScope.name })
            : t("pages.dashboard.upgradeSystems")
        }
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 text-sm text-slate-600 dark:text-slate-300">
            {t("pages.dashboard.applyUpdatesUpdatelabelAcrossSystemsSystemlabel", {
              updates: selectedUpdateCount,
              updateLabel: selectedUpdateCount === 1 ? t("pages.dashboard.update") : t("pages.dashboard.updates"),
              systems: selectedSystems.length,
              systemLabel: selectedSystems.length === 1 ? t("pages.dashboard.system") : t("pages.dashboard.systems"),
            })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {fullUpgradeSystemIds.length > 1 && (
              <FullUpgradeToggle
                large
                label={t("pages.dashboard.fullUpgradeForAll")}
                title={t("pages.dashboard.toggleAndSaveFullUpgradeForAll")}
                state={allFullUpgradeState}
                disabled={updateSystemUpgradeMode.isPending}
                onToggle={() => void saveFullUpgrade(fullUpgradeSystemIds, allFullUpgradeState !== true)}
              />
            )}
            {listedModalSystems.length > 1 && (
              <button
                type="button"
                onClick={() =>
                  setExpandedUpgradeSystemIds(allUpgradeSystemsExpanded ? [] : listedModalSystems.map((system) => system.id))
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
        </div>
        {upgradeManagers.length > 1 && (
          <div className="mb-4">
            <ManagerFilter
              managers={upgradeManagers}
              counts={upgradeCountsByManager}
              value={upgradeManager}
              onChange={setUpgradeManager}
            />
          </div>
        )}
        {modalSystems.length > 0 ? (
          <div className="mb-4">
            {orderedGroupsForModal.length === 0 ? (
              // Only the chosen package manager has none.
              <div className="rounded-lg border border-dashed border-border p-4 text-sm text-slate-500 dark:text-slate-400">
                {t("pages.systemDetail.noUpdatesAvailable")}
              </div>
            ) : (
              <div className="space-y-3">
                {orderedGroupsForModal.map((group) => (
                  <section
                    key={group.key}
                    className="rounded-lg border border-border bg-slate-50/60 p-2 dark:bg-slate-800/40"
                  >
                    <SystemGroupHeading
                      name={group.name}
                      systemCount={group.systems.length}
                      priority={{ value: group.updatePriority, help: t("pages.dashboard.upgradePriorityHelp") }}
                      selectionState={getUpgradeGroupState(group.systems)}
                      onToggleSelection={() => toggleGroupSelection(group.systems)}
                    />
                    <ul className="min-h-6 space-y-2">
                      {group.systems.map((s) => (
                        <UpgradeSystemRow
                          key={s.id}
                          system={s}
                          manager={getSystemUpgradeManager(s.id)}
                          onManagerChange={upgradeManager === null
                            ? (manager) => setSystemUpgradeManagers((current) => ({ ...current, [s.id]: manager }))
                            : undefined}
                          expanded={expandedUpgradeSystemIds.includes(s.id)}
                          onToggleExpanded={() => toggleUpgradeSystemExpanded(s.id)}
                          selection={getUpgradeSelection(s)}
                          updatesInRun={countSystemUpdatesInRun(s)}
                          onSelectionChange={(selection) => changeSystemSelection(s.id, selection)}
                          canOverrideMode={supportsDefaultUpgradeModeOverride(s, getSystemUpgradeManager(s.id))}
                          fullUpgradeEnabled={fullUpgradeSelections[s.id] ?? false}
                          fullUpgradeSaving={
                            updateSystemUpgradeMode.isPending &&
                            updateSystemUpgradeMode.variables.systemIds.includes(s.id)
                          }
                          onToggleFullUpgrade={() => void saveFullUpgrade([s.id], !fullUpgradeSelections[s.id])}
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
            {upgradeManager === null
              ? t("pages.systemDetail.upgrade")
              : t("pages.dashboard.upgradeManagerOnly", { manager: upgradeManager })}
          </button>
        </div>
      </Modal>
      {maintenanceTarget && (
        <MaintenanceModal
          kind={maintenanceTarget.kind}
          groupName={maintenanceTarget.scope?.name ?? null}
          groups={groupSystemsForDialog(maintenanceSystems)}
          onClose={() => setMaintenanceTarget(null)}
          onConfirm={(targets) => void runMaintenance(maintenanceTarget.kind, targets)}
        />
      )}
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
