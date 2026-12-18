import {
  useEffect,
  useMemo,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import type { DashboardGroup, System } from "../../lib/systems";
import { getDashboardGroupScript } from "../../lib/group-scripts";
import { useI18n } from "../../lib/i18n";
import { ViewToggle } from "../ViewToggle";
import { useStoredFlag } from "../../hooks/useStoredFlag";
import { useMenuButton } from "../../hooks/useMenuButton";
import { Badge } from "../Badge";
import { filterDashboardSystems } from "../../lib/dashboard-search";
import { SystemActionsMenu, type SystemAction } from "../systems/SystemActions";
import { hasCheckIssue, hasGroupRecoveryWarning, hasLifecycleWarning, isSystemUpToDate } from "../../lib/system-status";
import { dashboardGroupColorDisplay, dashboardGroupColorLabel } from "../../lib/dashboard-group-colors";
import {
  dropIndexBeside,
  placeSystemForDrop,
  reorderSectionsForDrop,
  sameDropTarget,
  type DashboardDropTarget,
} from "../../lib/dashboard-drag";

const GRID_VIEW_STORAGE_KEY = "ludash.dashboard.grid-view";
const COLLAPSED_GROUPS_STORAGE_KEY = "ludash.dashboard.collapsed-groups";
const GROUP_BADGES_STORAGE_KEY = "ludash.dashboard.group-badges";
const GROUP_UPGRADE_STORAGE_KEY = "ludash.dashboard.group-upgrade";
const UNGROUPED_KEY = "ungrouped";

type DragItem = { kind: "system"; id: number } | { kind: "group"; id: string };

type SystemPlacement = {
  systemId: number;
  groupId: number | null;
  dashboardOrder: number;
};

type DashboardSection = {
  key: string;
  groupId: number | null;
  name: string;
  sortOrder: number;
  updatePriority: number;
  group?: DashboardGroup;
  systems: System[];
};

type GroupStatusBadge = {
  key: string;
  label: string;
  count: number;
  variant: "success" | "warning" | "danger";
};

function readCollapsedGroups(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const value = JSON.parse(
      window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY) ?? "[]",
    );
    return new Set(
      Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function compareSystems(a: System, b: System): number {
  const orderA = a.dashboardOrder ?? 0;
  const orderB = b.dashboardOrder ?? 0;
  return orderA - orderB || a.name.localeCompare(b.name) || a.id - b.id;
}

const systemNameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function compareSystemsByName(a: System, b: System): number {
  return systemNameCollator.compare(a.name, b.name) || a.id - b.id;
}

function getGroupStatusBadges(
  systems: System[],
  t: (key: string) => string,
): GroupStatusBadge[] {
  const checkIssues = systems.filter(hasCheckIssue).length;
  const badges: GroupStatusBadge[] = [
    {
      key: "up-to-date",
      label: t("pages.dashboard.upToDate"),
      count: systems.filter(isSystemUpToDate).length,
      variant: "success",
    },
    {
      key: "updates",
      label: t("pages.dashboard.needUpdates"),
      count: systems.filter(
        (system) => system.updateCount > 0 && !hasCheckIssue(system),
      ).length,
      variant: "warning",
    },
    {
      key: "reboot",
      label: t("pages.dashboard.needsReboot"),
      count: systems.filter((system) => system.needsReboot === 1).length,
      variant: "warning",
    },
    {
      key: "service-restart",
      label: t("pages.dashboard.needServiceRestart"),
      count: systems.filter((system) => (system.serviceRestartCount ?? 0) > 0).length,
      variant: "warning",
    },
    {
      key: "lifecycle",
      label: t("pages.dashboard.osWarnings"),
      count: systems.filter(hasLifecycleWarning).length,
      variant: "warning",
    },
    {
      key: "check-issues",
      label: t("pages.dashboard.checkIssues"),
      count: checkIssues,
      variant: "warning",
    },
    {
      key: "unreachable",
      label: t("pages.dashboard.unreachable"),
      count: systems.filter((system) => system.isReachable === -1).length,
      variant: "danger",
    },
  ];
  return badges.filter((badge) => badge.count > 0);
}

/** True when the pointer is in the first half of the element it is over. */
function isPointerBefore(event: DragEvent<HTMLElement>): boolean {
  const element = event.currentTarget;
  const rect = element.getBoundingClientRect();
  // Cards sit side by side in a grid of several columns, so there the halves are
  // left and right; groups and a single column of cards stack top to bottom.
  const grid = element.parentElement;
  const columns = grid
    ? getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean)
        .length
    : 0;
  return columns > 1
    ? event.clientX < rect.left + rect.width / 2
    : event.clientY < rect.top + rect.height / 2;
}

function cloneSystems(systems: System[]): System[] {
  return systems.map((system) => ({ ...system }));
}

function applySystemOrder(
  systems: System[],
  orderedSections: Array<{ groupId: number | null; systems: System[] }>,
): System[] {
  const placements = new Map<number, SystemPlacement>();
  orderedSections.forEach((section) => {
    section.systems.forEach((system, index) => {
      placements.set(system.id, {
        systemId: system.id,
        groupId: section.groupId,
        dashboardOrder: index + 1,
      });
    });
  });
  return systems.map((system) => {
    const placement = placements.get(system.id);
    return placement
      ? {
          ...system,
          dashboardGroupId: placement.groupId,
          dashboardOrder: placement.dashboardOrder,
        }
      : system;
  });
}

export function MaintenanceActions({
  name,
  busy,
  onUpgrade,
  onFullUpgrade,
  onReboot,
  labels,
}: {
  busy: boolean;
  onUpgrade?: () => void;
  onFullUpgrade?: () => void;
  onReboot?: () => void;
} & ({
  name: string;
  labels?: never;
} | {
  name?: never;
  labels: {
    upgrade: string;
    upgradeTitle: string;
    menu: string;
    fullUpgrade: string;
    fullUpgradeTitle: string;
  };
})) {
  const { t } = useI18n();
  const {
    open,
    setOpen,
    containerRef,
    triggerRef,
    listRef,
    handleMenuKeyDown,
    handleTriggerKeyDown,
  } = useMenuButton();
  const hasMenu = !!onFullUpgrade || !!onReboot;

  useEffect(() => {
    if (busy || !hasMenu) setOpen(false);
  }, [busy, hasMenu, setOpen]);

  if (!onUpgrade && !hasMenu) return null;

  const menuLabel = labels?.menu ?? t("pages.dashboard.moreSystemActionsForName", { name: name ?? "" });
  const upgradeTitle = labels?.upgradeTitle ?? t("pages.dashboard.upgradeSystemsInName", { name: name ?? "" });
  return (
    <div className="relative" ref={containerRef}>
      <div className="flex">
        {onUpgrade && (
          <button
            type="button"
            data-dashboard-group-upgrade={name === undefined ? undefined : ""}
            onClick={onUpgrade}
            disabled={busy}
            className={`shrink-0 px-3 py-1.5 text-sm bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50 whitespace-nowrap ${hasMenu ? "rounded-l-lg" : "rounded-lg"}`}
            title={upgradeTitle}
            aria-label={upgradeTitle}
          >
            {labels?.upgrade ?? t("pages.dashboard.upgrade")}
          </button>
        )}
        {hasMenu && (
          <button
            ref={triggerRef}
            type="button"
            data-dashboard-group-actions-menu={name === undefined ? undefined : ""}
            onClick={() => setOpen((value) => !value)}
            onKeyDown={handleTriggerKeyDown}
            disabled={busy}
            title={menuLabel}
            aria-label={menuLabel}
            aria-haspopup="menu"
            aria-expanded={open && !busy}
            className={`inline-flex items-center gap-1 px-2 py-1.5 text-sm bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50 ${onUpgrade ? "rounded-r-lg border-l border-blue-500" : "rounded-lg"}`}
          >
            {!onUpgrade && <span>{t("pages.systemDetail.actions")}</span>}
            <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>
        )}
      </div>
      {open && !busy && hasMenu && (
        <div
          ref={listRef}
          role="menu"
          aria-label={menuLabel}
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 mt-1 w-56 max-w-[80vw] max-h-[70vh] overflow-y-auto bg-white dark:bg-slate-800 border border-border rounded-lg shadow-lg z-20"
        >
          {onFullUpgrade && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-dashboard-group-full-upgrade={name === undefined ? undefined : ""}
              onClick={() => {
                setOpen(false);
                onFullUpgrade();
              }}
              aria-label={labels?.fullUpgradeTitle ?? t("pages.dashboard.fullUpgradeSystemsInName", { name: name ?? "" })}
              className="w-full px-3 py-2 text-sm text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 focus:bg-slate-100 dark:focus:bg-slate-700 focus:outline-none transition-colors"
            >
              {labels?.fullUpgrade ?? t("pages.dashboard.fullUpgrade")}
            </button>
          )}
          {onReboot && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-dashboard-group-reboot
              onClick={() => {
                setOpen(false);
                onReboot();
              }}
              aria-label={t("pages.dashboard.rebootRequiredSystemsInName", { name })}
              className={`w-full px-3 py-2 text-sm text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 focus:bg-red-50 dark:focus:bg-red-900/20 focus:outline-none transition-colors ${onFullUpgrade ? "border-t border-border" : ""}`}
            >
              {t("pages.dashboard.rebootRequired")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function DashboardSystemGroups({
  systems,
  groups,
  ungroupedSortOrder,
  ungroupedUpdatePriority = Math.min(99, Math.max(1, ungroupedSortOrder + 1)),
  editMode: requestedEditMode,
  canEdit = true,
  search = "",
  searchControl,
  resultsOverride,
  onToggleEditMode,
  onCreateGroup,
  onAddSystem,
  onSystemAction,
  loadingSystemId = null,
  onRenameGroup,
  onDeleteGroup,
  onUpgradeGroup,
  supportsFullUpgradeMode,
  onRefreshGroup,
  onRebootGroup,
  busyGroupIds = [],
  onEditGroupScripts,
  onRunGroupPostUpgradeScript,
  onDismissGroupPostUpgradePending,
  runningGroupPostUpgradeScriptId = null,
  saveGroupOrder,
  saveGroupUpdatePriority,
  saveSystemUpdatePriority,
  saveSystemUpgradeAllExclusion,
  saveSystemPlacements,
  busy = false,
  onError,
  renderSystem,
}: {
  systems: System[];
  groups: DashboardGroup[];
  ungroupedSortOrder: number;
  ungroupedUpdatePriority: number;
  editMode: boolean;
  /** False hides edit mode entirely (read-only users). */
  canEdit?: boolean;
  search?: string;
  searchControl?: ReactNode;
  /** Shown in place of the systems, say while a link's lookup is still pending. */
  resultsOverride?: ReactNode;
  onToggleEditMode: () => void;
  onCreateGroup: () => void;
  /** Opens the add system form, for a system in `group` or else in Ungrouped. */
  onAddSystem?: (group?: DashboardGroup) => void;
  /** Runs an action from a card's system actions in edit mode: edit, duplicate, delete, and so on. */
  onSystemAction?: (action: SystemAction) => void;
  /** The system whose settings are loading before its form opens. */
  loadingSystemId?: number | null;
  onRenameGroup: (group: DashboardGroup) => void;
  onDeleteGroup: (group: DashboardGroup) => void;
  onUpgradeGroup?: (groupId: number | null, name: string, fullUpgrade?: boolean) => void;
  supportsFullUpgradeMode?: (system: System) => boolean;
  onRefreshGroup?: (groupId: number | null, name: string) => void;
  onRebootGroup?: (groupId: number | null, name: string) => void;
  busyGroupIds?: Array<number | null>;
  /** Opens the group's pre- and post-upgrade scripts. Absent for read-only users. */
  onEditGroupScripts?: (group: DashboardGroup) => void;
  onRunGroupPostUpgradeScript?: (group: DashboardGroup) => void;
  onDismissGroupPostUpgradePending?: (group: DashboardGroup) => void;
  /** The group whose post-upgrade script is being run again. */
  runningGroupPostUpgradeScriptId?: number | null;
  saveGroupOrder: (groupKeys: Array<number | "ungrouped">) => Promise<void>;
  saveGroupUpdatePriority: (
    groupId: number | null,
    updatePriority: number,
  ) => Promise<void>;
  saveSystemUpdatePriority: (
    systemId: number,
    updatePriority: number,
  ) => Promise<void>;
  saveSystemUpgradeAllExclusion: (
    systemId: number,
    excluded: boolean,
  ) => Promise<void>;
  saveSystemPlacements: (items: SystemPlacement[]) => Promise<void>;
  busy?: boolean;
  onError: (message: string) => void;
  renderSystem: (system: System) => ReactNode;
}) {
  const { t } = useI18n();
  const searchActive = search.trim().length > 0;
  const editMode = canEdit && requestedEditMode && !searchActive;
  const [gridView, setGridView] = useStoredFlag(GRID_VIEW_STORAGE_KEY);
  const layoutClass = gridView ? "systems-grid" : "systems-list";
  const [localGroups, setLocalGroups] = useState<DashboardGroup[]>(groups);
  const [localUngroupedSortOrder, setLocalUngroupedSortOrder] =
    useState(ungroupedSortOrder);
  const [localUngroupedUpdatePriority, setLocalUngroupedUpdatePriority] =
    useState(ungroupedUpdatePriority);
  const [localSystems, setLocalSystems] = useState<System[]>(systems);
  const [collapsedGroups, setCollapsedGroups] =
    useState<Set<string>>(readCollapsedGroups);
  const [groupBadgesEnabled, setGroupBadgesEnabled] = useStoredFlag(GROUP_BADGES_STORAGE_KEY);
  const [groupUpgradeEnabled, setGroupUpgradeEnabled] = useStoredFlag(GROUP_UPGRADE_STORAGE_KEY, undefined, true);
  const [
    savingUpgradeAllPreselectionSystemIds,
    setSavingUpgradeAllPreselectionSystemIds,
  ] = useState<Set<number>>(() => new Set());
  const [dragItem, setDragItem] = useState<DragItem | null>(null);
  // Set once the pointer is over a place to drop; until then the dragged item
  // stays where it was, so the browser's drag image is taken from it.
  const [dropTarget, setDropTarget] = useState<DashboardDropTarget | null>(
    null,
  );

  useEffect(() => setLocalGroups(groups), [groups]);
  useEffect(
    () => setLocalUngroupedSortOrder(ungroupedSortOrder),
    [ungroupedSortOrder],
  );
  useEffect(
    () => setLocalUngroupedUpdatePriority(ungroupedUpdatePriority),
    [ungroupedUpdatePriority],
  );
  useEffect(() => setLocalSystems(systems), [systems]);

  const sections = useMemo(() => {
    const knownGroupIds = new Set(localGroups.map((group) => group.id));
    const result: DashboardSection[] = localGroups.map((group) => ({
      key: String(group.id),
      groupId: group.id as number | null,
      name: group.name,
      sortOrder: group.sortOrder,
      updatePriority:
        group.updatePriority ?? Math.min(99, Math.max(1, group.sortOrder + 1)),
      group,
      systems: localSystems
        .filter((system) => system.dashboardGroupId === group.id)
        .sort(compareSystems),
    }));
    const ungroupedSystems = localSystems
      .filter(
        (system) =>
          system.dashboardGroupId === null ||
          !knownGroupIds.has(system.dashboardGroupId),
      )
      .sort(compareSystems);
    if (localGroups.length > 0 || editMode || groupBadgesEnabled) {
      result.push({
        key: UNGROUPED_KEY,
        groupId: null,
        name: t("pages.dashboard.ungrouped"),
        sortOrder: localUngroupedSortOrder,
        updatePriority: localUngroupedUpdatePriority,
        group: undefined,
        systems: ungroupedSystems,
      });
    }
    return result.sort(
      (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
    );
  }, [
    editMode,
    groupBadgesEnabled,
    localGroups,
    localSystems,
    localUngroupedSortOrder,
    localUngroupedUpdatePriority,
    t,
  ]);
  const matchingSystems = useMemo(
    () => filterDashboardSystems(localSystems, search, t),
    [localSystems, search, t],
  );
  const matchingSystemIds = new Set(matchingSystems.map((system) => system.id));
  const visibleSections = searchActive
    ? sections.map((section) => ({
        ...section,
        systems: section.systems.filter((system) => matchingSystemIds.has(system.id)),
      }))
    : sections;
  // A group with a recovery warning stays shown without visible systems: batches
  // also upgrade hidden systems, and its services may still be stopped.
  const displayedSections = editMode
    ? visibleSections
    : visibleSections.filter(
        (section) =>
          section.systems.length > 0 ||
          (!!section.group && hasGroupRecoveryWarning(section.group)),
      );
  const allGroupsCollapsed =
    displayedSections.length > 0 &&
    displayedSections.every((section) => collapsedGroups.has(section.key));

  const persistCollapsedGroups = (next: Set<string>) => {
    setCollapsedGroups(next);
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(
        COLLAPSED_GROUPS_STORAGE_KEY,
        JSON.stringify([...next]),
      );
    } catch {
      // The collapsed state still applies for this session when storage is unavailable.
    }
  };

  const toggleCollapsed = (key: string) => {
    if (editMode || searchActive) return;
    const next = new Set(collapsedGroups);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    persistCollapsedGroups(next);
  };

  // Only touches the groups currently shown, so hidden empty groups keep their state.
  const toggleAllCollapsed = () => {
    if (editMode || searchActive) return;
    const next = new Set(collapsedGroups);
    for (const section of displayedSections) {
      if (allGroupsCollapsed) next.delete(section.key);
      else next.add(section.key);
    }
    persistCollapsedGroups(next);
  };

  const beginDrag = (event: DragEvent, item: DragItem) => {
    if (!editMode || busy) return;
    setDragItem(item);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", `${item.kind}:${item.id}`);
  };

  const finishDrag = () => {
    setDragItem(null);
    setDropTarget(null);
  };

  const updateDropTarget = (next: DashboardDropTarget) =>
    setDropTarget((current) => (sameDropTarget(current, next) ? current : next));

  const persistGroupOrder = async (next: DashboardSection[]) => {
    const nextGroupKeys = next.map((section) => section.key);
    setLocalGroups(
      next.flatMap((section, sortOrder) =>
        section.group ? [{ ...section.group, sortOrder }] : [],
      ),
    );
    const nextUngroupedSortOrder = next.findIndex(
      (section) => section.groupId === null,
    );
    setLocalUngroupedSortOrder(nextUngroupedSortOrder);
    try {
      await saveGroupOrder(
        nextGroupKeys.map((key) =>
          key === UNGROUPED_KEY ? UNGROUPED_KEY : Number(key),
        ),
      );
    } catch (error) {
      setLocalGroups(groups);
      setLocalUngroupedSortOrder(ungroupedSortOrder);
      onError(
        error instanceof Error
          ? error.message
          : t("pages.dashboard.failedToSaveGroupOrder"),
      );
    }
  };

  const moveGroup = async (sourceGroupKey: string, targetIndex: number) => {
    if (busy) return;
    const next = [...sections];
    const sourceIndex = next.findIndex(
      (section) => section.key === sourceGroupKey,
    );
    if (
      sourceIndex < 0 ||
      targetIndex < 0 ||
      targetIndex >= next.length ||
      sourceIndex === targetIndex
    )
      return;
    const [source] = next.splice(sourceIndex, 1);
    next.splice(targetIndex, 0, source);
    await persistGroupOrder(next);
  };

  const persistSystemOrder = async (
    orderedSections: Array<{ groupId: number | null; systems: System[] }>,
  ) => {
    const previous = cloneSystems(localSystems);
    const next = applySystemOrder(localSystems, orderedSections);
    const items = orderedSections.flatMap((section) =>
      section.systems.map((system, index) => ({
        systemId: system.id,
        groupId: section.groupId,
        dashboardOrder: index + 1,
      })),
    );
    setLocalSystems(next);
    try {
      await saveSystemPlacements(items);
    } catch (error) {
      setLocalSystems(previous);
      onError(
        error instanceof Error
          ? error.message
          : t("pages.dashboard.failedToSaveSystemGroups"),
      );
    }
  };

  const moveSystemByOffset = async (
    section: DashboardSection,
    systemId: number,
    offset: -1 | 1,
  ) => {
    if (busy) return;
    const reorderedSystems = [...section.systems];
    const sourceIndex = reorderedSystems.findIndex(
      (system) => system.id === systemId,
    );
    const targetIndex = sourceIndex + offset;
    if (
      sourceIndex < 0 ||
      targetIndex < 0 ||
      targetIndex >= reorderedSystems.length
    )
      return;
    const [source] = reorderedSystems.splice(sourceIndex, 1);
    reorderedSystems.splice(targetIndex, 0, source);
    await persistSystemOrder([
      { groupId: section.groupId, systems: reorderedSystems },
    ]);
  };

  const sortSystemsByName = async (section: DashboardSection) => {
    if (busy || section.systems.length < 2) return;
    const sortedSystems = [...section.systems].sort(compareSystemsByName);
    await persistSystemOrder([
      { groupId: section.groupId, systems: sortedSystems },
    ]);
  };

  const setLocalUpdatePriority = (
    groupId: number | null,
    updatePriority: number,
  ) => {
    if (groupId === null) {
      setLocalUngroupedUpdatePriority(updatePriority);
      return;
    }
    setLocalGroups((current) =>
      current.map((group) =>
        group.id === groupId ? { ...group, updatePriority } : group,
      ),
    );
  };

  const persistUpdatePriority = async (
    section: DashboardSection,
    updatePriority: number,
  ) => {
    if (
      busy ||
      !Number.isSafeInteger(updatePriority) ||
      updatePriority < 0 ||
      updatePriority > 99
    )
      return;
    const previousPriority =
      section.groupId === null
        ? ungroupedUpdatePriority
        : groups.find((group) => group.id === section.groupId)?.updatePriority;
    if (previousPriority === undefined || previousPriority === updatePriority)
      return;
    setLocalUpdatePriority(section.groupId, updatePriority);
    try {
      await saveGroupUpdatePriority(section.groupId, updatePriority);
    } catch (error) {
      setLocalUpdatePriority(section.groupId, previousPriority);
      onError(
        error instanceof Error
          ? error.message
          : t("pages.dashboard.failedToSaveUpdatePriority"),
      );
    }
  };

  const setLocalSystemUpdatePriority = (
    systemId: number,
    updatePriority: number,
  ) => {
    setLocalSystems((current) =>
      current.map((system) =>
        system.id === systemId ? { ...system, updatePriority } : system,
      ),
    );
  };

  const persistSystemUpdatePriority = async (
    system: System,
    updatePriority: number,
  ) => {
    if (
      busy ||
      !Number.isSafeInteger(updatePriority) ||
      updatePriority < 0 ||
      updatePriority > 99
    )
      return;
    const previousPriority =
      systems.find((candidate) => candidate.id === system.id)?.updatePriority ??
      1;
    if (previousPriority === updatePriority) return;
    setLocalSystemUpdatePriority(system.id, updatePriority);
    try {
      await saveSystemUpdatePriority(system.id, updatePriority);
    } catch (error) {
      setLocalSystemUpdatePriority(system.id, previousPriority);
      onError(
        error instanceof Error
          ? error.message
          : t("pages.dashboard.failedToSaveUpdatePriority"),
      );
    }
  };

  const persistSystemUpgradeAllPreselection = async (system: System) => {
    if (busy || savingUpgradeAllPreselectionSystemIds.has(system.id)) return;
    const wasExcluded = system.excludeFromUpgradeAll === 1;
    const excluded = !wasExcluded;
    setSavingUpgradeAllPreselectionSystemIds((current) => {
      const next = new Set(current);
      next.add(system.id);
      return next;
    });
    setLocalSystems((current) =>
      current.map((candidate) =>
        candidate.id === system.id
          ? { ...candidate, excludeFromUpgradeAll: excluded ? 1 : 0 }
          : candidate,
      ),
    );
    try {
      await saveSystemUpgradeAllExclusion(system.id, excluded);
    } catch (error) {
      setLocalSystems((current) =>
        current.map((candidate) =>
          candidate.id === system.id
            ? { ...candidate, excludeFromUpgradeAll: wasExcluded ? 1 : 0 }
            : candidate,
        ),
      );
      onError(
        error instanceof Error
          ? error.message
          : t("pages.dashboard.failedToSaveUpgradeAllPreselection"),
      );
    } finally {
      setSavingUpgradeAllPreselectionSystemIds((current) => {
        const next = new Set(current);
        next.delete(system.id);
        return next;
      });
    }
  };

  const renderSystemUpgradeAllPreselectionControl = (system: System) => {
    const preselected = system.excludeFromUpgradeAll !== 1;
    return (
      <button
        type="button"
        role="switch"
        aria-checked={preselected}
        aria-label={t("pages.dashboard.preselectNameForUpgradeAll", {
          name: system.name,
        })}
        title={t("pages.dashboard.preselectForUpgradeAllHelp")}
        onClick={() => void persistSystemUpgradeAllPreselection(system)}
        disabled={busy || savingUpgradeAllPreselectionSystemIds.has(system.id)}
        data-dashboard-system-upgrade-all-preselection
        draggable={false}
        className="inline-flex h-7 min-w-0 max-w-full shrink items-center gap-1.5 rounded-md border border-border bg-white px-1.5 text-[10px] font-medium text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
      >
        <span
          className={`relative h-4 w-7 rounded-full transition-colors ${preselected ? "bg-blue-600" : "bg-slate-300 dark:bg-slate-600"}`}
          aria-hidden="true"
        >
          <span
            className={`absolute left-0.5 top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${preselected ? "translate-x-3" : ""}`}
          />
        </span>
        <span className="truncate">{t("pages.dashboard.upgradeAll")}</span>
      </button>
    );
  };

  const renderGroupScriptsBadge = (section: DashboardSection) => {
    const group = section.group;
    const pre = getDashboardGroupScript(group, "pre");
    const post = getDashboardGroupScript(group, "post");
    if (!pre && !post) return null;
    const label = pre && post
      ? t("pages.dashboard.groupScriptsPreAndPost")
      : pre
        ? t("pages.dashboard.groupScriptsPreOnly")
        : t("pages.dashboard.groupScriptsPostOnly");
    // The badge stays short; the tooltip says where the scripts run.
    const title = [
      pre && t(pre.allSystems ? "pages.dashboard.groupScriptsPreOnAllSystems" : "pages.dashboard.groupScriptsPreOnOneSystem"),
      post && t(post.allSystems ? "pages.dashboard.groupScriptsPostOnAllSystems" : "pages.dashboard.groupScriptsPostOnOneSystem"),
    ].filter(Boolean).join("\n");
    return (
      <span data-dashboard-group-scripts-badge title={title}>
        <Badge variant="info" small>
          {label}
        </Badge>
      </span>
    );
  };

  const renderGroupPostUpgradePending = (section: DashboardSection) => {
    const group = section.group;
    if (!group) return null;
    // Lost work holds back batches that run the group's scripts, so it stays visible
    // even when no post-upgrade script is owed yet.
    if (!hasGroupRecoveryWarning(group)) return null;
    const hasPost = !!getDashboardGroupScript(group, "post");
    const stillUpgrading = Array.from(new Set((group.upgradeUnknownSystems ?? []).map((entry) => entry.name)));
    const postPending = !!group.postUpgradePendingAt && hasPost;
    const running = runningGroupPostUpgradeScriptId === group.id;
    return (
      <div
        data-dashboard-group-post-upgrade-pending
        role="alert"
        className="mb-3 flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-700/60 dark:bg-amber-900/20 dark:text-amber-200 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="space-y-1">
          {postPending && <p>{t("pages.dashboard.groupPostUpgradePending")}</p>}
          {stillUpgrading.length > 0 && (
            <p data-dashboard-group-upgrade-unknown className="font-medium">
              {t("pages.dashboard.groupPostUpgradeUpgradeUnknown", { systems: stillUpgrading.join(", ") })}
            </p>
          )}
        </div>
        {(onRunGroupPostUpgradeScript || onDismissGroupPostUpgradePending) && (
          <div className="flex shrink-0 gap-2">
            {onDismissGroupPostUpgradePending && (
              <button
                type="button"
                onClick={() => onDismissGroupPostUpgradePending(group)}
                disabled={running}
                className="rounded-lg border border-amber-300 px-3 py-1 text-xs transition-colors hover:bg-amber-100 disabled:opacity-50 dark:border-amber-700/60 dark:hover:bg-amber-900/40"
              >
                {t("pages.dashboard.dismiss")}
              </button>
            )}
            {onRunGroupPostUpgradeScript && hasPost && (
              <button
                type="button"
                onClick={() => onRunGroupPostUpgradeScript(group)}
                disabled={running}
                className="rounded-lg bg-amber-600 px-3 py-1 text-xs text-white transition-colors hover:bg-amber-700 disabled:opacity-50"
              >
                {running ? t("pages.dashboard.runningGroupPostUpgradeScript") : t("pages.dashboard.runGroupPostUpgradeScript")}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderUpdatePriorityControl = (section: DashboardSection) => (
    <div
      className="inline-flex h-7 items-center overflow-hidden rounded-md border border-border bg-white dark:bg-slate-900"
      title={t("pages.dashboard.upgradePriorityHelp")}
      aria-label={t("pages.dashboard.updatePriorityForName", {
        name: section.name,
      })}
    >
      <span className="px-1.5 text-[10px] font-medium text-slate-500 dark:text-slate-400">
        {t("pages.dashboard.updatePriority")}
      </span>
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() =>
          void persistUpdatePriority(section, section.updatePriority - 1)
        }
        disabled={busy || section.updatePriority <= 0}
        className="h-full border-l border-border px-1.5 text-xs text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
        aria-label={t("pages.dashboard.decreaseUpdatePriorityForName", {
          name: section.name,
        })}
      >
        -
      </button>
      <input
        type="number"
        min="0"
        max="99"
        step="1"
        value={section.updatePriority}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber;
          if (Number.isSafeInteger(next) && next >= 0 && next <= 99) {
            setLocalUpdatePriority(section.groupId, next);
          }
        }}
        onBlur={() =>
          void persistUpdatePriority(section, section.updatePriority)
        }
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        disabled={busy}
        className="h-full w-8 border-l border-border bg-transparent px-0.5 text-center text-[11px] font-semibold text-slate-700 outline-none focus:bg-blue-50 dark:text-slate-100 dark:focus:bg-blue-950/30 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        aria-label={t("pages.dashboard.updatePriorityForName", {
          name: section.name,
        })}
      />
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() =>
          void persistUpdatePriority(section, section.updatePriority + 1)
        }
        disabled={busy || section.updatePriority >= 99}
        className="h-full border-l border-border px-1.5 text-xs text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
        aria-label={t("pages.dashboard.increaseUpdatePriorityForName", {
          name: section.name,
        })}
      >
        +
      </button>
    </div>
  );

  const renderSystemUpdatePriorityControl = (system: System) => {
    const updatePriority = system.updatePriority ?? 1;
    return (
      <div
        data-dashboard-system-upgrade-priority
        draggable={false}
        className="ml-auto inline-flex h-7 shrink-0 items-center overflow-hidden rounded-md border border-border bg-white dark:bg-slate-900"
        title={t("pages.dashboard.systemUpgradePriorityHelp")}
        aria-label={t("pages.dashboard.updatePriorityForName", {
          name: system.name,
        })}
      >
        <span className="px-1.5 text-[10px] font-medium text-slate-500 dark:text-slate-400">
          {t("pages.dashboard.updatePriority")}
        </span>
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() =>
            void persistSystemUpdatePriority(system, updatePriority - 1)
          }
          disabled={busy || updatePriority <= 0}
          className="h-full border-l border-border px-1.5 text-xs text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
          aria-label={t("pages.dashboard.decreaseUpdatePriorityForName", {
            name: system.name,
          })}
        >
          -
        </button>
        <input
          type="number"
          min="0"
          max="99"
          step="1"
          value={updatePriority}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber;
            if (Number.isSafeInteger(next) && next >= 0 && next <= 99) {
              setLocalSystemUpdatePriority(system.id, next);
            }
          }}
          onBlur={() =>
            void persistSystemUpdatePriority(system, updatePriority)
          }
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          disabled={busy}
          className="h-full w-8 border-l border-border bg-transparent px-0.5 text-center text-[11px] font-semibold text-slate-700 outline-none focus:bg-blue-50 dark:text-slate-100 dark:focus:bg-blue-950/30 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          aria-label={t("pages.dashboard.updatePriorityForName", {
            name: system.name,
          })}
        />
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() =>
            void persistSystemUpdatePriority(system, updatePriority + 1)
          }
          disabled={busy || updatePriority >= 99}
          className="h-full border-l border-border px-1.5 text-xs text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
          aria-label={t("pages.dashboard.increaseUpdatePriorityForName", {
            name: system.name,
          })}
        >
          +
        </button>
      </div>
    );
  };

  // Dropping anywhere in the groups list applies the position the preview shows.
  const commitDrop = (event: DragEvent) => {
    event.preventDefault();
    const item = dragItem;
    const target = dropTarget;
    finishDrag();
    if (busy || !item || !target) return;
    if (item.kind === "group" && target.kind === "group") {
      const next = reorderSectionsForDrop(sections, item.id, target.index);
      if (next) void persistGroupOrder(next);
    } else if (item.kind === "system" && target.kind === "system") {
      const next = placeSystemForDrop(sections, item.id, target);
      if (next) void persistSystemOrder(next);
    }
  };

  const handleSectionDragOver = (
    event: DragEvent<HTMLElement>,
    section: DashboardSection,
  ) => {
    if (!editMode || busy || !dragItem) return;
    event.preventDefault();
    if (dragItem.kind === "group") {
      if (section.key === dragItem.id) return;
      const index = sections
        .filter((candidate) => candidate.key !== dragItem.id)
        .findIndex((candidate) => candidate.key === section.key);
      if (index < 0) return;
      updateDropTarget({
        kind: "group",
        index: dropIndexBeside(index, isPointerBefore(event)),
      });
      return;
    }
    // Over a gap or the header of another group, the system goes to its end.
    // Within the group it is already in, gaps keep the current position, so the
    // preview does not jump while the pointer crosses between cards.
    const currentKey =
      dropTarget?.kind === "system"
        ? dropTarget.groupKey
        : sections.find((candidate) =>
            candidate.systems.some((system) => system.id === dragItem.id),
          )?.key;
    if (section.key === currentKey) return;
    updateDropTarget({
      kind: "system",
      groupKey: section.key,
      index: section.systems.filter((system) => system.id !== dragItem.id)
        .length,
    });
  };

  const handleSystemDragOver = (
    event: DragEvent<HTMLElement>,
    section: DashboardSection,
    system: System,
  ) => {
    // Groups are placed by the section the pointer is over.
    if (!editMode || busy || dragItem?.kind !== "system") return;
    event.preventDefault();
    event.stopPropagation();
    if (system.id === dragItem.id) return;
    const index = section.systems
      .filter((candidate) => candidate.id !== dragItem.id)
      .findIndex((candidate) => candidate.id === system.id);
    if (index < 0) return;
    updateDropTarget({
      kind: "system",
      groupKey: section.key,
      index: dropIndexBeside(index, isPointerBefore(event)),
    });
  };

  // The preview stands where the drop would land; over it nothing moves.
  const holdDropPreview = (event: DragEvent) => {
    if (!editMode || busy || !dragItem) return;
    event.preventDefault();
    event.stopPropagation();
  };

  /**
   * The card a system is shown in. `preview` is the copy that stands where a
   * dragged system would land.
   */
  const renderSystemCard = (
    section: DashboardSection,
    system: System,
    systemIndex: number,
    preview = false,
  ) => {
    const isDragSource =
      !preview && dragItem?.kind === "system" && dragItem.id === system.id;
    return (
      <div
        key={system.id}
        data-dashboard-system-id={preview ? undefined : system.id}
        draggable={!preview && editMode && !busy}
        onDragStart={(event) => {
          if (
            (event.target as HTMLElement).closest(
              "[data-dashboard-system-actions], [data-dashboard-system-upgrade-priority], [data-dashboard-system-upgrade-all-preselection]",
            )
          ) {
            event.preventDefault();
            return;
          }
          if (!editMode || busy) {
            event.preventDefault();
            return;
          }
          beginDrag(event, { kind: "system", id: system.id });
        }}
        onDragEnd={finishDrag}
        onDragEnter={(event) => handleSystemDragOver(event, section, system)}
        onDragOver={(event) => handleSystemDragOver(event, section, system)}
        className={
          editMode
            ? // Tailwind misses a class name that "${" directly follows, so a space ends the last one.
              `cursor-grab rounded-xl bg-slate-100 p-1.5 ring-1 ring-slate-400 dark:bg-slate-900/40 dark:ring-slate-600 ${
                isDragSource && dropTarget ? "hidden" : ""
              }`
            : undefined
        }
        title={
          editMode
            ? t("pages.dashboard.dragToReorderSystem")
            : undefined
        }
      >
        {editMode && (
          <div className="flex flex-wrap items-center justify-between gap-1.5 pb-1.5">
            <div
              data-dashboard-system-actions
              draggable={false}
              // Keeps its width, so on narrow cards the controls on the right wrap
              // to a new line instead of covering these buttons.
              className="flex shrink-0 items-center gap-0.5"
            >
              <div
                data-dashboard-system-drag-handle
                className="flex items-center justify-start p-1 text-[11px] font-medium text-slate-600 dark:text-slate-300"
                title={t("pages.dashboard.dragToReorderSystem")}
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M8 6h.01M8 12h.01M8 18h.01M16 6h.01M16 12h.01M16 18h.01"
                  />
                </svg>
              </div>
              <button
                type="button"
                onClick={() =>
                  void moveSystemByOffset(section, system.id, -1)
                }
                disabled={busy || systemIndex === 0}
                className="rounded p-1 text-slate-500 hover:bg-slate-200 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
                title={t("pages.dashboard.moveSystemUpForName", {
                  name: system.name,
                })}
                aria-label={t("pages.dashboard.moveSystemUpForName", {
                  name: system.name,
                })}
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="m6 15 6-6 6 6"
                  />
                </svg>
              </button>
              <button
                type="button"
                onClick={() =>
                  void moveSystemByOffset(section, system.id, 1)
                }
                disabled={
                  busy || systemIndex === section.systems.length - 1
                }
                className="rounded p-1 text-slate-500 hover:bg-slate-200 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
                title={t("pages.dashboard.moveSystemDownForName", {
                  name: system.name,
                })}
                aria-label={t("pages.dashboard.moveSystemDownForName", {
                  name: system.name,
                })}
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="m6 9 6 6 6-6"
                  />
                </svg>
              </button>
              {onSystemAction && (
                <div className="ml-1">
                  <SystemActionsMenu
                    system={system}
                    onSelect={onSystemAction}
                    align="left"
                    size="compact"
                    loading={loadingSystemId === system.id}
                    disabled={loadingSystemId !== null}
                  />
                </div>
              )}
            </div>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              {system.readOnly !== 1 && renderSystemUpgradeAllPreselectionControl(system)}
              {renderSystemUpdatePriorityControl(system)}
            </div>
          </div>
        )}
        {renderSystem(system)}
      </div>
    );
  };

  /** A group's cards, with the drop preview where a dragged system would land. */
  const renderSystemCards = (section: DashboardSection) => {
    const draggedSystem =
      dragItem?.kind === "system" &&
      dropTarget?.kind === "system" &&
      dropTarget.groupKey === section.key
        ? localSystems.find((system) => system.id === dragItem.id)
        : undefined;
    const cards = section.systems.map((system, systemIndex) =>
      renderSystemCard(section, system, systemIndex),
    );
    if (!draggedSystem || dropTarget?.kind !== "system") return cards;
    const others = section.systems.filter(
      (system) => system.id !== draggedSystem.id,
    );
    const before = others[dropTarget.index];
    const insertAt = before
      ? section.systems.indexOf(before)
      : section.systems.length;
    const sourceSection = sections.find((candidate) =>
      candidate.systems.some((system) => system.id === draggedSystem.id),
    );
    const preview = (
      <div
        key={`drop-preview-system-${draggedSystem.id}`}
        data-dashboard-drop-preview="system"
        onDragEnter={holdDropPreview}
        onDragOver={holdDropPreview}
        className="rounded-xl bg-blue-50 shadow-lg shadow-blue-500/20 outline-2 outline-offset-2 outline-blue-500 dark:bg-blue-950/30 dark:shadow-blue-400/15 dark:outline-blue-400"
      >
        <div
          inert
          aria-hidden="true"
          className="pointer-events-none select-none opacity-60"
        >
          {renderSystemCard(
            sourceSection ?? section,
            draggedSystem,
            sourceSection?.systems.indexOf(draggedSystem) ?? 0,
            true,
          )}
        </div>
      </div>
    );
    cards.splice(insertAt, 0, preview);
    return cards;
  };

  /** The groups, with the drop preview where a dragged group would land. */
  const renderSections = () => {
    const nodes = displayedSections.map((section, sectionIndex) =>
      renderSection(section, sectionIndex),
    );
    if (dragItem?.kind !== "group" || dropTarget?.kind !== "group") return nodes;
    const sourceIndex = displayedSections.findIndex(
      (section) => section.key === dragItem.id,
    );
    if (sourceIndex < 0) return nodes;
    const before = displayedSections.filter(
      (section) => section.key !== dragItem.id,
    )[dropTarget.index];
    const insertAt = before
      ? displayedSections.indexOf(before)
      : displayedSections.length;
    nodes.splice(
      insertAt,
      0,
      <div
        key="drop-preview-group"
        data-dashboard-drop-preview="group"
        onDragEnter={holdDropPreview}
        onDragOver={holdDropPreview}
        className="rounded-xl shadow-lg shadow-blue-500/20 outline-2 outline-offset-2 outline-blue-500 dark:shadow-blue-400/15 dark:outline-blue-400"
      >
        <div
          inert
          aria-hidden="true"
          className="pointer-events-none select-none opacity-60"
        >
          {renderSection(displayedSections[sourceIndex], sourceIndex, true)}
        </div>
      </div>,
    );
    return nodes;
  };

  /** `preview` is the copy that stands where a dragged group would land. */
  const renderSection = (
    section: DashboardSection,
    sectionIndex: number,
    preview = false,
  ) => {
    const isDragSource =
      !preview && dragItem?.kind === "group" && dragItem.id === section.key;
    const isCollapsed = !editMode && !searchActive && collapsedGroups.has(section.key);
    const statusBadges = getGroupStatusBadges(section.systems, t);
    const groupSystems = (sections.find((item) => item.key === section.key)?.systems ?? [])
      .filter((system) => system.hidden !== 1);
    const idleSystems = groupSystems.filter((system) => !system.activeOperation);
    const upgradeCandidates = idleSystems.filter((system) => system.updateCount > 0 && system.readOnly !== 1);
    const rebootCandidates = idleSystems.filter((system) => system.readOnly !== 1 && system.needsReboot === 1);
    const groupBusy = busyGroupIds.includes(section.groupId);
    const groupColor = section.group?.color ?? null;
    const colorDisplay = dashboardGroupColorDisplay(groupColor);
    const colorDot = colorDisplay && groupColor ? (
      <span
        data-dashboard-group-color={groupColor}
        className={`h-2.5 w-2.5 shrink-0 rounded-full ${colorDisplay.swatch.className}`}
        style={colorDisplay.swatch.style}
        title={dashboardGroupColorLabel(groupColor, t)}
        aria-hidden="true"
      />
    ) : null;
    return (
      <section
        key={section.key}
        data-dashboard-group-key={preview ? undefined : section.key}
        className={`${editMode ? "rounded-xl border border-border p-3" : colorDisplay ? "pl-3" : ""} ${
          colorDisplay?.accent.className ?? ""
        }${isDragSource && dropTarget ? " hidden" : ""}`}
        style={colorDisplay?.accent.style}
        onDragEnter={(event) => handleSectionDragOver(event, section)}
        onDragOver={(event) => handleSectionDragOver(event, section)}
      >
        <div
          data-dashboard-group-drag-header={editMode || undefined}
          draggable={!preview && editMode && !busy}
          onDragStart={(event) => {
            if (
              (event.target as HTMLElement).closest(
                "[data-dashboard-group-actions], [data-dashboard-group-order-actions]",
              )
            ) {
              event.preventDefault();
              return;
            }
            beginDrag(event, { kind: "group", id: section.key });
          }}
          onDragEnd={finishDrag}
          className={`flex flex-wrap items-center gap-2 ${isCollapsed ? "" : "mb-2.5"} ${
            editMode
              ? "cursor-grab flex-col sm:flex-row sm:justify-between"
              : "justify-between"
          }`}
          title={editMode ? t("pages.dashboard.dragToReorderGroup") : undefined}
        >
          <div
            className={`flex min-w-0 flex-wrap items-center gap-2 ${
              editMode ? "w-full sm:w-auto" : ""
            }`}
          >
            {editMode && (
              <span
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700"
                title={t("pages.dashboard.dragToReorderGroup")}
                aria-label={t("pages.dashboard.dragToReorderGroup")}
              >
                <svg
                  className="h-4 w-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M8 6h.01M8 12h.01M8 18h.01M16 6h.01M16 12h.01M16 18h.01"
                  />
                </svg>
              </span>
            )}
            {editMode && (
              <div
                data-dashboard-group-order-actions
                draggable={false}
                className="inline-flex items-center"
              >
                <button
                  type="button"
                  onClick={() => void moveGroup(section.key, sectionIndex - 1)}
                  disabled={busy || sectionIndex === 0}
                  className="rounded p-1.5 text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
                  title={t("pages.dashboard.moveGroupUpForName", {
                    name: section.name,
                  })}
                  aria-label={t("pages.dashboard.moveGroupUpForName", {
                    name: section.name,
                  })}
                >
                  <svg
                    className="h-4 w-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="m6 15 6-6 6 6"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => void moveGroup(section.key, sectionIndex + 1)}
                  disabled={busy || sectionIndex === sections.length - 1}
                  className="rounded p-1.5 text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
                  title={t("pages.dashboard.moveGroupDownForName", {
                    name: section.name,
                  })}
                  aria-label={t("pages.dashboard.moveGroupDownForName", {
                    name: section.name,
                  })}
                >
                  <svg
                    className="h-4 w-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="m6 9 6 6 6-6"
                    />
                  </svg>
                </button>
              </div>
            )}
            {editMode ? (
              <div className="flex min-w-0 items-center gap-2">
                {colorDot}
                <h2 className="truncate text-[15px] font-semibold text-slate-900 dark:text-slate-100">
                  {section.name}
                </h2>
                <Badge variant="muted" small>
                  {section.systems.length}
                </Badge>
                {renderGroupScriptsBadge(section)}
              </div>
            ) : (
              <button
                type="button"
                onClick={(event) =>
                  event.altKey
                    ? toggleAllCollapsed()
                    : toggleCollapsed(section.key)
                }
                disabled={searchActive}
                aria-expanded={!isCollapsed}
                aria-controls={`dashboard-group-content-${section.key}`}
                className="flex min-w-0 items-center gap-2 text-left hover:text-blue-600 disabled:cursor-default"
              >
                <svg
                  className={`h-4 w-4 shrink-0 transition-transform ${isCollapsed ? "-rotate-90" : ""}`}
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="m6 9 6 6 6-6"
                  />
                </svg>
                {colorDot}
                <h2 className="truncate text-[15px] font-semibold text-slate-900 dark:text-slate-100">
                  {section.name}
                </h2>
                <Badge variant="muted" small>
                  {section.systems.length}
                </Badge>
                {renderGroupScriptsBadge(section)}
              </button>
            )}
            {groupBadgesEnabled && statusBadges.length > 0 && (
              <div
                className="flex min-w-0 flex-wrap items-center gap-1"
                aria-label={t("pages.dashboard.groupStatus")}
              >
                {statusBadges.map((badge) => (
                  <Badge key={badge.key} variant={badge.variant} small>
                    <span>{badge.label}</span>
                    <span className="ml-1 font-semibold">{badge.count}</span>
                  </Badge>
                ))}
              </div>
            )}
          </div>
          {editMode && (
            <div
              data-dashboard-group-actions
              draggable={false}
              className="flex w-full items-center justify-end gap-1 sm:w-auto sm:shrink-0 cursor-default"
            >
              {onAddSystem && (
                <button
                  type="button"
                  data-dashboard-group-add-system
                  onClick={() => onAddSystem(section.group)}
                  disabled={busy}
                  className="rounded p-1.5 text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
                  title={t("pages.dashboard.addSystemToName", { name: section.name })}
                  aria-label={t("pages.dashboard.addSystemToName", { name: section.name })}
                >
                  <svg
                    className="h-4 w-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M12 5v14m-7-7h14"
                    />
                  </svg>
                </button>
              )}
              <button
                type="button"
                onClick={() => void sortSystemsByName(section)}
                disabled={busy || section.systems.length < 2}
                className="rounded px-1.5 py-1 text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
                title={t("pages.dashboard.sortSystemsByName")}
                aria-label={t("pages.dashboard.sortSystemsByName")}
              >
                <span
                  className="text-[10px] font-bold leading-4"
                  aria-hidden="true"
                >
                  A–Z
                </span>
              </button>
              {onEditGroupScripts && (
                <button
                  type="button"
                  data-dashboard-group-scripts
                  onClick={() => section.group && onEditGroupScripts(section.group)}
                  disabled={busy || !section.group}
                  className="rounded p-1.5 text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
                  title={t("pages.dashboard.groupScripts")}
                  aria-label={t("pages.dashboard.groupScripts")}
                >
                  <svg
                    className="h-4 w-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="m7 9 3 3-3 3m5 0h5M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"
                    />
                  </svg>
                </button>
              )}
              <button
                type="button"
                onClick={() => section.group && onRenameGroup(section.group)}
                disabled={busy || !section.group}
                className="rounded p-1.5 text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-700"
                title={t("pages.dashboard.editGroup")}
                aria-label={t("pages.dashboard.editGroup")}
              >
                <svg
                  className="h-4 w-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M11 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5m-1.4-9.4a2 2 0 1 0 2.8 2.8L11.8 15H9v-2.8l8.6-8.6Z"
                  />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => section.group && onDeleteGroup(section.group)}
                disabled={busy || !section.group}
                className="rounded p-1.5 text-red-500 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-red-900/20"
                title={t("pages.dashboard.deleteGroup")}
                aria-label={t("pages.dashboard.deleteGroup")}
              >
                <svg
                  className="h-4 w-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 7 18.1 19.1A2 2 0 0 1 16.1 21H7.9a2 2 0 0 1-2-1.9L5 7m5 4v6m4-6v6m1-10V4a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v3M4 7h16"
                  />
                </svg>
              </button>
              {renderUpdatePriorityControl(section)}
            </div>
          )}
          {!editMode && (onRefreshGroup || onRebootGroup || (groupUpgradeEnabled && onUpgradeGroup)) && (
            <div className="flex flex-wrap justify-end gap-2">
              {groupBusy && (
                <span role="status" className="inline-flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400">
                  <span className="spinner spinner-sm" aria-hidden="true" />
                  {t("pages.dashboard.maintaining")}
                </span>
              )}
              {onRefreshGroup && groupSystems.length > 0 && (
                <button
                  type="button"
                  data-dashboard-group-refresh
                  onClick={() => onRefreshGroup(section.groupId, section.name)}
                  disabled={groupBusy || idleSystems.length === 0}
                  className="shrink-0 px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap"
                  aria-label={t("pages.dashboard.refreshSystemsInName", { name: section.name })}
                >
                  {t("pages.systemDetail.refresh")}
                </button>
              )}
              <MaintenanceActions
                name={section.name}
                busy={groupBusy}
                onUpgrade={groupUpgradeEnabled && onUpgradeGroup && upgradeCandidates.length > 0
                  ? () => onUpgradeGroup(section.groupId, section.name)
                  : undefined}
                onFullUpgrade={groupUpgradeEnabled && onUpgradeGroup && supportsFullUpgradeMode && upgradeCandidates.some(supportsFullUpgradeMode)
                  ? () => onUpgradeGroup(section.groupId, section.name, true)
                  : undefined}
                onReboot={onRebootGroup && rebootCandidates.length > 0
                  ? () => onRebootGroup(section.groupId, section.name)
                  : undefined}
              />
            </div>
          )}
        </div>
        {renderGroupPostUpgradePending(section)}
        {!isCollapsed && (
          <div
            id={preview ? undefined : `dashboard-group-content-${section.key}`}
            className={editMode ? `${layoutClass} systems-editing` : layoutClass}
          >
            {renderSystemCards(section)}
          </div>
        )}
      </section>
    );
  };

  const flatMode = localGroups.length === 0 && !editMode && !groupBadgesEnabled;

  return (
    <div className="dashboard-systems">
      <div
        data-dashboard-edit-toolbar
        className={`mb-5 flex flex-wrap items-center gap-3 transition-colors ${
          editMode
            ? "justify-between rounded-xl border border-blue-200 bg-blue-50/70 p-2.5 shadow-sm dark:border-blue-800/70 dark:bg-blue-950/25"
            : "justify-start"
        }`}
      >
        {editMode && (
          <div className="flex min-w-0 items-center gap-2.5 px-1">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-300"
              aria-hidden="true"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M11 4H7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4m-1.5-7.5a2.12 2.12 0 0 1 3 3L12 18l-4 1 1-4 9.5-9.5Z"
                />
              </svg>
            </span>
            <span className="truncate text-sm font-semibold text-blue-950 dark:text-blue-100">
              {t("pages.dashboard.editMode")}
            </span>
          </div>
        )}
        {searchControl && (
          <div className="min-w-0 flex-1 basis-56">
            {searchControl}
          </div>
        )}
        <div className={`flex flex-wrap items-center justify-end gap-1.5 sm:gap-2 ${searchControl ? "ms-auto min-w-0 max-w-full shrink-0" : "min-w-0 flex-1"}`}>
          {editMode && (
            <button
              type="button"
              role="switch"
              aria-checked={groupBadgesEnabled}
              onClick={() => setGroupBadgesEnabled(!groupBadgesEnabled)}
              className="inline-flex h-9 items-center gap-2 rounded-lg border border-blue-200 bg-white/80 px-2.5 text-xs font-medium text-slate-600 transition-colors hover:bg-white dark:border-blue-800 dark:bg-slate-900/60 dark:text-slate-300 dark:hover:bg-slate-900"
            >
              <span
                className={`relative h-4 w-7 rounded-full transition-colors ${groupBadgesEnabled ? "bg-blue-600" : "bg-slate-300 dark:bg-slate-600"}`}
                aria-hidden="true"
              >
                <span
                  className={`absolute left-0.5 top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${groupBadgesEnabled ? "translate-x-3" : ""}`}
                />
              </span>
              {t("pages.dashboard.groupBadges")}
            </button>
          )}
          {editMode && (
            <button
              type="button"
              role="switch"
              aria-checked={groupUpgradeEnabled}
              onClick={() => setGroupUpgradeEnabled(!groupUpgradeEnabled)}
              title={t("pages.dashboard.groupUpgradeHelp")}
              className="inline-flex h-9 items-center gap-2 rounded-lg border border-blue-200 bg-white/80 px-2.5 text-xs font-medium text-slate-600 transition-colors hover:bg-white dark:border-blue-800 dark:bg-slate-900/60 dark:text-slate-300 dark:hover:bg-slate-900"
            >
              <span
                className={`relative h-4 w-7 rounded-full transition-colors ${groupUpgradeEnabled ? "bg-blue-600" : "bg-slate-300 dark:bg-slate-600"}`}
                aria-hidden="true"
              >
                <span
                  className={`absolute left-0.5 top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${groupUpgradeEnabled ? "translate-x-3" : ""}`}
                />
              </span>
              {t("pages.dashboard.groupUpgrade")}
            </button>
          )}
          {editMode && (
            <button
              type="button"
              onClick={onCreateGroup}
              disabled={busy}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-medium text-slate-700 shadow-sm transition-colors hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-blue-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 5v14m-7-7h14"
                />
              </svg>
              {t("pages.dashboard.addGroup")}
            </button>
          )}
          {!editMode && (
            <ViewToggle gridView={gridView} onChange={setGridView} />
          )}
          {!flatMode && !editMode && displayedSections.length > 1 && (
            <button
              type="button"
              onClick={toggleAllCollapsed}
              disabled={searchActive}
              title={t(allGroupsCollapsed ? "pages.dashboard.expandAllGroups" : "pages.dashboard.collapseAllGroups")}
              className="dashboard-tool"
            >
              <svg
                className="h-3.5 w-3.5"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d={
                    allGroupsCollapsed
                      ? "m7 6 5 5 5-5M7 13l5 5 5-5"
                      : "m7 11 5-5 5 5M7 18l5-5 5 5"
                  }
                />
              </svg>
              <span className="max-sm:sr-only">
                {t(allGroupsCollapsed ? "pages.dashboard.expandAllGroups" : "pages.dashboard.collapseAllGroups")}
              </span>
            </button>
          )}
          {/* Adding a system is not a layout change, so it stays outside Edit mode. */}
          {canEdit && onAddSystem && (
            <button
              type="button"
              onClick={() => onAddSystem()}
              className={`inline-flex items-center gap-1.5 rounded-lg font-medium transition-colors ${
                editMode
                  ? "h-9 border border-blue-200 bg-white px-3 text-xs text-slate-700 shadow-sm hover:bg-blue-50 dark:border-blue-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  : "dashboard-tool"
              }`}
            >
              <svg
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 5v14m-7-7h14"
                />
              </svg>
              {t("pages.dashboard.addSystem")}
            </button>
          )}
          {canEdit && (
          <button
            type="button"
            aria-pressed={editMode}
            title={editMode ? undefined : t("pages.dashboard.editMode")}
            onClick={() => !searchActive && onToggleEditMode()}
            disabled={busy || searchActive}
            className={`inline-flex items-center gap-1.5 rounded-lg font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
              editMode
                ? "h-9 bg-blue-600 px-3 text-xs text-white shadow-sm hover:bg-blue-700"
                : "dashboard-tool"
            }`}
          >
            <svg
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d={
                  editMode
                    ? "m5 12 4 4L19 6"
                    : "M11 4H7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4m-1.5-7.5a2.12 2.12 0 0 1 3 3L12 18l-4 1 1-4 9.5-9.5Z"
                }
              />
            </svg>
            {editMode ? t("pages.dashboard.done") : <span className="max-sm:sr-only">{t("pages.dashboard.editMode")}</span>}
          </button>
          )}
        </div>
      </div>
      {resultsOverride ? (
        resultsOverride
      ) : searchActive && matchingSystems.length === 0 ? (
        <div className="py-16 text-center text-sm text-slate-500 dark:text-slate-400">
          {t("pages.systemsList.noSystemsMatchSearch")}
        </div>
      ) : flatMode ? (
        <div className={layoutClass}>
          {[...matchingSystems].sort(compareSystems).map((system) => (
            <div
              key={system.id}
              onDragStart={(event) => event.preventDefault()}
            >
              {renderSystem(system)}
            </div>
          ))}
        </div>
      ) : (
        <div
          className={editMode ? "space-y-4" : "space-y-6"}
          // Browsers accept a drop only where dragenter or dragover was cancelled.
          onDragEnter={(event) =>
            editMode && !busy && dragItem && event.preventDefault()
          }
          onDragOver={(event) =>
            editMode && !busy && dragItem && event.preventDefault()
          }
          onDrop={(event) => editMode && commitDrop(event)}
        >
          {renderSections()}
        </div>
      )}
    </div>
  );
}
