import { useId } from "react";
import { isContainerEngine } from "../../../shared/containers";
import { getManagerCount, type ManagerCounts } from "../../../shared/manager-counts";
import { isPinnedUpdate, isSkippedByUpgradeAll } from "../../../shared/pinned-updates";
import { useI18n } from "../../lib/i18n";
import { shownCurrentVersion, shownNewVersion, useSystem, type CachedUpdate, type System } from "../../lib/systems";
import type { ExcludedPackage } from "../../lib/updates";
import { getActiveManagers } from "../../lib/upgrade-mode";
import { Badge } from "../Badge";
import { FullUpgradeToggle } from "../FullUpgradeToggle";
import { countByManager, filterByManager, ManagerFilter } from "../systems/ManagerFilter";

/** What the next run upgrades on a system: nothing, or everything but the excluded updates. */
export interface UpgradeSelection {
  isSelected: boolean;
  /** One entry per update. Always empty while the system is not selected. */
  excluded: ExcludedPackage[];
}

/**
 * The package managers a run can be limited to: the active ones, also without updates, and any
 * other that still has some. The chosen one stays listed when it is neither, as the run must
 * not extend to the other managers by itself.
 */
export function getRunManagers(
  activeManagers: readonly string[],
  counts: Readonly<ManagerCounts>,
  chosen: string | null,
): string[] {
  return [...new Set([...activeManagers, ...Object.keys(counts), ...(chosen === null ? [] : [chosen])])];
}

/** The updates left out of a run, of those that it covers when limited to one package manager. */
export function getExcludedInRun(excluded: ExcludedPackage[], manager: string | null): ExcludedPackage[] {
  return filterByManager(excluded, manager);
}

/** How many updates a system has that a run covers, when limited to one package manager or not. */
export function countAvailableUpdates(
  system: Pick<System, "updateCount" | "updateCountsByManager">,
  manager: string | null,
): number {
  return manager === null ? system.updateCount : getManagerCount(system.updateCountsByManager, manager);
}

/**
 * How many updates the next run upgrades on a system. An update that was left out can be gone
 * by now, so this looks at the available ones; until they are loaded it relies on the counts.
 */
export function countUpdatesInRun(
  system: Pick<System, "updateCount" | "updateCountsByManager">,
  { isSelected, excluded }: UpgradeSelection,
  manager: string | null,
  fullUpgrade: boolean,
  updates?: SelectableUpdate[],
): number {
  if (!isSelected) return 0;
  const excludedInRun = getExcludedInRun(excluded, manager);
  if (excludedInRun.length === 0) return countAvailableUpdates(system, manager);
  if (!updates) return Math.max(0, countAvailableUpdates(system, manager) - excludedInRun.length);
  // A manager that leaves out updates upgrades by name, without those the upgrade skips anyway.
  const byName = new Set(excludedInRun.map((entry) => entry.pkgManager));
  return filterByManager(updates, manager).filter((update) =>
    !excludedInRun.some((entry) => isSameUpdate(entry, update)) &&
    !(byName.has(update.pkgManager) && isSkippedByUpgradeAll(update, fullUpgrade))
  ).length;
}

/** Checks everything the run covers. What was left out of other package managers stays so. */
export function selectAllInRun({ excluded }: UpgradeSelection, manager: string | null): UpgradeSelection {
  return {
    isSelected: true,
    excluded: manager === null ? [] : excluded.filter((entry) => entry.pkgManager !== manager),
  };
}

type SelectableUpdate = Pick<CachedUpdate, "pkgManager" | "packageName" | "isKeptBack">;

function isSameUpdate(a: ExcludedPackage, b: ExcludedPackage): boolean {
  return a.pkgManager === b.pkgManager && a.packageName === b.packageName;
}

export function isUpdateSelected(
  update: SelectableUpdate,
  { isSelected, excluded }: UpgradeSelection,
  fullUpgrade: boolean,
): boolean {
  return isSelected && !isSkippedByUpgradeAll(update, fullUpgrade) && !excluded.some((entry) => isSameUpdate(entry, update));
}

/**
 * Checks or unchecks one update. Unchecking the last one deselects the system, and
 * checking one on a deselected system selects the system with only that update.
 */
export function toggleUpdateSelection(
  updates: SelectableUpdate[],
  target: SelectableUpdate,
  selection: UpgradeSelection,
  fullUpgrade: boolean,
): UpgradeSelection {
  const selectable = updates.filter((update) => !isSkippedByUpgradeAll(update, fullUpgrade));
  const excluded = selectable.filter((update) => {
    const selected = isUpdateSelected(update, selection, fullUpgrade);
    return isSameUpdate(update, target) ? selected : !selected;
  });
  if (excluded.length === selectable.length) return { isSelected: false, excluded: [] };
  return {
    isSelected: true,
    excluded: excluded.map(({ pkgManager, packageName }) => ({ pkgManager, packageName })),
  };
}

/** The updates a system has available, loaded when its row in the upgrade dialog is expanded. */
export function UpgradeSystemUpdates({
  systemId,
  name,
  selection,
  fullUpgrade,
  activeManagers,
  manager,
  onManagerChange,
  onSelectionChange,
}: {
  systemId: number;
  name: string;
  selection: UpgradeSelection;
  fullUpgrade: boolean;
  /** The system's package managers, which the filter offers even without updates. */
  activeManagers: readonly string[];
  /** The package manager the run is limited to on this system, or null for all. */
  manager: string | null;
  /** Left out while the whole dialog is limited to one package manager. */
  onManagerChange?: (manager: string | null) => void;
  onSelectionChange: (selection: UpgradeSelection) => void;
}) {
  const { t } = useI18n();
  const { data, isError, isFetching, refetch } = useSystem(systemId);

  if (!data) {
    return isError ? (
      <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 text-xs text-red-700 dark:text-red-400">
        {t("pages.dashboard.updatesFailed")}
        <button
          type="button"
          onClick={() => void refetch()}
          disabled={isFetching}
          className="font-medium underline underline-offset-2 disabled:opacity-50"
        >
          {t("common.tryAgain")}
        </button>
      </div>
    ) : (
      <div role="status" className="flex items-center gap-2 p-3 text-xs text-slate-500 dark:text-slate-400">
        <span className="spinner spinner-sm shrink-0" aria-hidden="true" />
        {t("pages.dashboard.loadingUpdates")}
      </div>
    );
  }

  if (data.updates.length === 0) {
    return (
      <p className="p-3 text-xs text-slate-500 dark:text-slate-400">
        {t("pages.systemDetail.noUpdatesAvailable")}
      </p>
    );
  }

  const updateCounts = countByManager(data.updates);
  const managers = getRunManagers(activeManagers, updateCounts, manager);
  const listedUpdates = filterByManager(data.updates, manager);

  return (
    <>
      {onManagerChange && managers.length > 1 && (
        <div className="border-b border-border p-3">
          <ManagerFilter managers={managers} counts={updateCounts} value={manager} onChange={onManagerChange} />
        </div>
      )}
      {listedUpdates.length === 0 ? (
        <p className="p-3 text-xs text-slate-500 dark:text-slate-400">
          {t("pages.systemDetail.noUpdatesAvailable")}
        </p>
      ) : (
        // Focusable, so the keyboard can scroll a long list.
        <div
          role="region"
          aria-label={`${name}: ${t("pages.systemDetail.availableUpdates")}`}
          tabIndex={0}
          className="max-h-64 overflow-y-auto"
        >
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-border text-start text-slate-500 dark:text-slate-400">
                <th scope="col" className="px-3 py-1.5 text-start font-medium">{t("pages.systemDetail.package")}</th>
                <th scope="col" className="hidden px-3 py-1.5 text-start font-medium sm:table-cell">{t("pages.systemDetail.current")}</th>
                <th scope="col" className="px-3 py-1.5 text-start font-medium">{t("pages.systemDetail.available")}</th>
                <th scope="col" className="hidden px-3 py-1.5 text-start font-medium sm:table-cell">{t("pages.systemDetail.manager")}</th>
              </tr>
            </thead>
            <tbody>
              {listedUpdates.map((update) => (
                <tr key={update.id} className="border-b border-border align-top last:border-0">
                  <td className="px-3 py-1.5">
                    <label
                      className="flex flex-wrap items-center gap-x-1.5 gap-y-1"
                      title={
                        isPinnedUpdate(update)
                          ? t("pages.systemDetail.pinnedUpgradeBlocked")
                          : isSkippedByUpgradeAll(update, fullUpgrade)
                            ? t("pages.dashboard.keptBackNeedsFullUpgrade")
                            : undefined
                      }
                    >
                      <input
                        type="checkbox"
                        checked={isUpdateSelected(update, selection, fullUpgrade)}
                        disabled={isSkippedByUpgradeAll(update, fullUpgrade)}
                        onChange={() => onSelectionChange(toggleUpdateSelection(data.updates, update, selection, fullUpgrade))}
                        className="mr-1 shrink-0 rounded disabled:opacity-50 rtl:ml-1 rtl:mr-0"
                      />
                      <span className="min-w-0 break-all">{update.packageName}</span>
                      {update.isSecurity ? (
                        <Badge variant="danger" small>{t("pages.systemDetail.security")}</Badge>
                      ) : null}
                      {update.isKeptBack ? (
                        <Badge variant="muted" small>{t("pages.systemDetail.keptBack")}</Badge>
                      ) : null}
                    </label>
                    {/* The versions of containers can be digests, so show the image as well. */}
                    {isContainerEngine(update.pkgManager) && update.repository ? (
                      <div className="break-all text-slate-500 dark:text-slate-400">{update.repository}</div>
                    ) : null}
                  </td>
                  <td className="hidden break-all px-3 py-1.5 font-mono text-slate-500 dark:text-slate-400 sm:table-cell" title={(update.currentVersionLabel && update.currentVersion) || undefined}>
                    {shownCurrentVersion(update) || "-"}
                  </td>
                  <td className="break-all px-3 py-1.5 font-mono font-medium" title={(update.newVersionLabel && update.newVersion) || undefined}>{shownNewVersion(update) || "-"}</td>
                  <td className="hidden px-3 py-1.5 text-slate-500 dark:text-slate-400 sm:table-cell">{update.pkgManager}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** A system in the upgrade dialog, which expands to its available updates. */
export function UpgradeSystemRow({
  system,
  expanded,
  onToggleExpanded,
  selection,
  updatesInRun,
  onSelectionChange,
  canOverrideMode,
  fullUpgradeEnabled,
  fullUpgradeSaving,
  onToggleFullUpgrade,
  manager,
  onManagerChange,
}: {
  system: System;
  expanded: boolean;
  onToggleExpanded: () => void;
  selection: UpgradeSelection;
  /** How many updates the run upgrades on this system, as countUpdatesInRun gives it. */
  updatesInRun: number;
  onSelectionChange: (selection: UpgradeSelection) => void;
  canOverrideMode: boolean;
  fullUpgradeEnabled: boolean;
  fullUpgradeSaving: boolean;
  onToggleFullUpgrade: () => void;
  /** The package manager the run is limited to on this system, or null for all. */
  manager: string | null;
  /** Left out while the whole dialog is limited to one package manager. */
  onManagerChange?: (manager: string | null) => void;
}) {
  const { t } = useI18n();
  const updatesId = useId();
  const availableUpdates = countAvailableUpdates(system, manager);
  const isSelected = updatesInRun > 0;
  const isPartial = isSelected && updatesInRun < availableUpdates;
  const isFull = isSelected && !isPartial;

  return (
    <li
      className={`min-w-0 rounded-lg border transition-colors ${
        isSelected
          ? "border-slate-300 bg-white ring-1 ring-inset ring-slate-100 dark:border-slate-500 dark:bg-slate-700/55 dark:ring-slate-500/20"
          : "border-slate-200 bg-slate-50/70 dark:border-slate-700 dark:bg-slate-800/45"
      }`}
    >
      {/* The name's button covers the whole header; the other controls stay above it. */}
      <div className="relative grid min-w-0 grid-cols-[minmax(0,1fr)] items-center gap-3 p-3 pt-11 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:pt-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <input
            type="checkbox"
            checked={isFull}
            ref={(element) => {
              if (element) element.indeterminate = isPartial;
            }}
            onChange={() => onSelectionChange(isFull ? { isSelected: false, excluded: [] } : selectAllInRun(selection, manager))}
            className="relative z-10 shrink-0 rounded"
            aria-label={t(
              isFull
                ? "pages.dashboard.excludeNameFromThisUpgrade"
                : "pages.dashboard.includeNameInThisUpgrade",
              { name: system.name },
            )}
          />
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? updatesId : undefined}
            aria-label={`${system.name}: ${t("pages.systemDetail.availableUpdates")}`}
            onClick={onToggleExpanded}
            className={`flex min-w-0 flex-1 items-center gap-2 text-start text-sm after:absolute after:inset-0 after:rounded-lg hover:text-blue-600 dark:hover:text-blue-400 ${
              isSelected
                ? "font-medium text-slate-900 dark:text-slate-50"
                : "text-slate-500 dark:text-slate-400"
            }`}
          >
            <svg
              className={`size-4 shrink-0 text-slate-500 transition-transform dark:text-slate-400 ${expanded ? "rotate-90" : "rtl:rotate-180"}`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="m9 5 7 7-7 7" />
            </svg>
            <span className="min-w-0 truncate">{system.name}</span>
          </button>
          {canOverrideMode && (
            <FullUpgradeToggle
              label={t("pages.dashboard.fullUpgrade")}
              title={t("pages.dashboard.toggleAndSaveFullUpgradeForThisSystem")}
              state={fullUpgradeEnabled}
              disabled={fullUpgradeSaving}
              onToggle={onToggleFullUpgrade}
            />
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 sm:justify-start">
          <Badge variant="warning" small>
            {t("pages.dashboard.countUpdates", { count: availableUpdates })}
          </Badge>
          {manager !== null && <Badge variant="muted" small>{manager}</Badge>}
          {/* The counts below cover all package managers. */}
          {manager === null && system.securityCount > 0 && (
            <Badge variant="danger" small>{t("pages.dashboard.countSecurity", { count: system.securityCount })}</Badge>
          )}
          {manager === null && system.keptBackCount > 0 && (
            <Badge variant="muted" small>{t("pages.dashboard.countKeptBack", { count: system.keptBackCount })}</Badge>
          )}
        </div>
        <span
          className="absolute right-3 top-3 z-10 shrink-0 sm:relative sm:inset-auto"
          title={t("pages.dashboard.systemUpgradePriorityHelp")}
        >
          <Badge variant="muted" small>
            {t("pages.dashboard.updatePriority")}: {system.updatePriority ?? 1}
          </Badge>
        </span>
      </div>
      {expanded && (
        <div id={updatesId} className="border-t border-border">
          <UpgradeSystemUpdates
            systemId={system.id}
            name={system.name}
            selection={selection}
            fullUpgrade={fullUpgradeEnabled}
            activeManagers={getActiveManagers(system)}
            manager={manager}
            onManagerChange={onManagerChange}
            onSelectionChange={onSelectionChange}
          />
        </div>
      )}
    </li>
  );
}
