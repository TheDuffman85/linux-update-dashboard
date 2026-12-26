import { addToManagerCount, getManagerCount, type ManagerCounts } from "../../../shared/manager-counts";
import { useI18n } from "../../lib/i18n";

type Managed = { pkgManager: string };

export function filterByManager<T extends Managed>(items: T[], manager: string | null): T[] {
  return manager === null ? items : items.filter((item) => item.pkgManager === manager);
}

export function countByManager(items: Managed[]): ManagerCounts {
  const counts: ManagerCounts = {};
  for (const { pkgManager } of items) addToManagerCount(counts, pkgManager);
  return counts;
}

/** An active manager remains selectable even when it has no matching packages. */
export function resolveManagerFilter(managers: readonly string[], manager: string | null): string | null {
  return managers.length > 1 && manager !== null && managers.includes(manager) ? manager : null;
}

/** Buttons that limit a package list to one manager. Hidden when there is nothing to choose from. */
export function ManagerFilter({
  managers,
  counts,
  value,
  onChange,
}: {
  managers: readonly string[];
  /** The items per manager that match the search, before the manager filter. */
  counts: Readonly<ManagerCounts>;
  value: string | null;
  onChange: (manager: string | null) => void;
}) {
  const { t } = useI18n();
  if (managers.length < 2) return null;

  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);

  return (
    <div role="group" aria-label={t("pages.systemDetail.filterByManager")} className="flex flex-wrap gap-1.5">
      {[null, ...managers.toSorted()].map((manager) => (
        <button
          key={manager ?? ""}
          type="button"
          aria-pressed={value === manager}
          // Clicking the active manager again shows all of them.
          onClick={() => onChange(value === manager ? null : manager)}
          className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1 text-xs font-medium text-slate-600 outline-none transition-colors hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-slate-300 dark:hover:bg-slate-700 aria-pressed:border-blue-600 aria-pressed:bg-blue-50 aria-pressed:text-blue-700 dark:aria-pressed:border-blue-400 dark:aria-pressed:bg-blue-900/30 dark:aria-pressed:text-blue-300"
        >
          {manager ?? t("pages.systemDetail.allManagers")}
          <span className="tabular-nums opacity-70">
            {manager === null ? total : getManagerCount(counts, manager)}
          </span>
        </button>
      ))}
    </div>
  );
}
