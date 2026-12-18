import { useState } from "react";
import { useI18n } from "../../lib/i18n";
import type { System } from "../../lib/systems";
import type { MaintenanceTarget } from "../../lib/updates";
import { Badge } from "../Badge";
import { Modal } from "../Modal";
import { getGroupSelectionState, SystemGroupHeading, type DialogSystemGroup } from "./SystemGroupHeading";

export type MaintenanceKind = "autoremove" | "reboot";

/**
 * The checked systems by ID, each with the machine it was when it was checked. A system that
 * points to another machine since then does not count as checked, as nobody chose that one.
 */
export type MaintenanceSelection = ReadonlyMap<number, MaintenanceTarget["connectionKey"]>;

/** What the dialog starts with: every system, except those left out of Upgrade All by default. */
export function getInitialMaintenanceSelection(
  systems: Array<Pick<System, "id" | "connectionKey" | "excludeFromUpgradeAll">>,
): MaintenanceSelection {
  return new Map(
    systems
      .filter((system) => system.excludeFromUpgradeAll !== 1)
      .map(({ id, connectionKey }) => [id, connectionKey]),
  );
}

export function isSelectedForMaintenance(system: MaintenanceTarget, selection: MaintenanceSelection): boolean {
  return selection.has(system.id) && selection.get(system.id) === system.connectionKey;
}

/** A system in the dialog. A click anywhere on it checks or unchecks it. */
function MaintenanceSystemRow({
  kind,
  system,
  isSelected,
  onToggle,
}: {
  kind: MaintenanceKind;
  system: System;
  isSelected: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  return (
    <li
      className={`min-w-0 rounded-lg border transition-colors ${
        isSelected
          ? "border-slate-300 bg-white ring-1 ring-inset ring-slate-100 dark:border-slate-500 dark:bg-slate-700/55 dark:ring-slate-500/20"
          : "border-slate-200 bg-slate-50/70 dark:border-slate-700 dark:bg-slate-800/45"
      }`}
    >
      <label className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 p-3">
        <input type="checkbox" checked={isSelected} onChange={onToggle} className="shrink-0 rounded" />
        <span
          className={`min-w-0 truncate text-sm ${
            isSelected ? "font-medium text-slate-900 dark:text-slate-50" : "text-slate-500 dark:text-slate-400"
          }`}
        >
          {system.name}
        </span>
        {kind === "reboot" ? (
          <>
            {system.needsReboot === 1 && (
              <Badge variant="warning" small>{t("pages.dashboard.rebootRequired")}</Badge>
            )}
            <span className="ml-auto shrink-0" title={t("pages.dashboard.systemRebootPriorityHelp")}>
              <Badge variant="muted" small>
                {t("pages.dashboard.updatePriority")}: {system.updatePriority ?? 1}
              </Badge>
            </span>
          </>
        ) : (
          system.autoremoveSupport?.supportedManagers.map((manager) => (
            <Badge key={manager} variant="muted" small>{manager}</Badge>
          ))
        )}
      </label>
    </li>
  );
}

/**
 * Chooses the systems to run autoremove on or to reboot, for one group or all systems. Laid
 * out like the Upgrade All dialog. Only a reboot follows the priorities, so only it shows them.
 */
export function MaintenanceModal({
  kind,
  groupName,
  groups,
  onClose,
  onConfirm,
}: {
  kind: MaintenanceKind;
  /** The group it was opened for, or null for all systems. */
  groupName: string | null;
  /** The systems that can run it now; one that starts another operation drops out. */
  groups: DialogSystemGroup[];
  onClose: () => void;
  onConfirm: (targets: MaintenanceTarget[]) => void;
}) {
  const { t } = useI18n();
  const systems = groups.flatMap((group) => group.systems);
  const [selection, setSelection] = useState(() => getInitialMaintenanceSelection(systems));
  const selected = systems.filter((system) => isSelectedForMaintenance(system, selection));
  const selectedIds = selected.map((system) => system.id);

  const choose = (chosen: System[], isSelected: boolean) =>
    setSelection((current) => {
      const next = new Map(current);
      for (const { id, connectionKey } of chosen) {
        if (isSelected) next.set(id, connectionKey);
        else next.delete(id);
      }
      return next;
    });

  const title = groupName === null
    ? t(kind === "reboot" ? "pages.dashboard.rebootSystems" : "pages.dashboard.autoremoveSystems")
    : t(kind === "reboot" ? "pages.dashboard.rebootGroupName" : "pages.dashboard.autoremoveGroupName", { name: groupName });

  return (
    <Modal open onClose={onClose} title={title}>
      <p className="mb-4 text-sm text-slate-600 dark:text-slate-300">
        {t(kind === "reboot" ? "pages.dashboard.rebootNotice" : "pages.dashboard.autoremoveNotice")}
      </p>
      {systems.length === 0 ? (
        <div className="mb-4 rounded-lg border border-dashed border-border p-4 text-sm text-slate-500 dark:text-slate-400">
          {t("pages.dashboard.maintenanceNoSystems")}
        </div>
      ) : (
        <div className="mb-4 space-y-3">
          {groups.map((group) => {
            const groupSystemIds = group.systems.map((system) => system.id);
            const selectionState = getGroupSelectionState(groupSystemIds, selectedIds);
            return (
              <section
                key={group.key}
                className="rounded-lg border border-border bg-slate-50/60 p-2 dark:bg-slate-800/40"
              >
                <SystemGroupHeading
                  name={group.name}
                  systemCount={group.systems.length}
                  priority={
                    kind === "reboot"
                      ? { value: group.updatePriority, help: t("pages.dashboard.rebootPriorityHelp") }
                      : undefined
                  }
                  selectionState={selectionState}
                  onToggleSelection={() => choose(group.systems, selectionState !== "all")}
                />
                <ul className="space-y-2">
                  {group.systems.map((system) => {
                    const isSelected = selectedIds.includes(system.id);
                    return (
                      <MaintenanceSystemRow
                        key={system.id}
                        kind={kind}
                        system={system}
                        isSelected={isSelected}
                        onToggle={() => choose([system], !isSelected)}
                      />
                    );
                  })}
                </ul>
              </section>
            );
          })}
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t("pages.dashboard.selectionsApplyToThisRunOnly")}
          </p>
        </div>
      )}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <button
          type="button"
          onClick={onClose}
          className="w-full rounded-lg border border-border px-4 py-2 text-sm transition-colors hover:bg-slate-50 dark:hover:bg-slate-700 sm:w-auto"
        >
          {t("pages.dashboard.cancel")}
        </button>
        <button
          type="button"
          onClick={() => onConfirm(selected.map(({ id, connectionKey }) => ({ id, connectionKey })))}
          disabled={selectedIds.length === 0}
          className="w-full rounded-lg bg-red-600 px-4 py-2 text-sm text-white transition-colors hover:bg-red-700 disabled:opacity-50 sm:w-auto"
        >
          {t(kind === "reboot" ? "pages.systemDetail.reboot" : "pages.systemDetail.autoremove")}
        </button>
      </div>
    </Modal>
  );
}
