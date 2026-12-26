import type { DashboardStats } from "../../lib/dashboard";
import {
  isDashboardStatusFilterActive,
  parseDashboardSearch,
  type DashboardStatusFilter,
} from "../../lib/dashboard-search";
import { useI18n } from "../../lib/i18n";
import { InstalledPackagesIcon, SERVICE_RESTART_ICON_PATH } from "../SystemSectionIcons";
import { UPGRADE_ICON_PATH } from "../UpgradeMenuButton";

const filters = [
  { key: "upToDate", label: "upToDate2", filter: "uptodate", icon: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8 12l3 3 5-6", color: "text-green-600 dark:text-green-400" },
  { key: "needsUpdates", label: "needUpdates", filter: "updates", icon: UPGRADE_ICON_PATH },
  { key: "needsReboot", label: "needsReboot", filter: "reboot", icon: "M12 2v10M6 5a9 9 0 1 0 12 0", optional: true },
  { key: "servicesNeedRestart", label: "needServiceRestart", filter: "restart", icon: SERVICE_RESTART_ICON_PATH, optional: true },
  { key: "lifecycleWarnings", label: "osWarnings", filter: "os-warning", icon: "M12 8v4m0 3h.01M3 18l8-14q1-2 2 0l8 14q1 2-1 2H4q-2 0-1-2Z", optional: true },
  { key: "checkIssues", label: "checkIssues", filter: "issues", icon: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 7v6m0 4h.01", color: "text-red-600 dark:text-red-400" },
  { key: "unreachable", label: "unreachable", filter: "unreachable", icon: "M3 3l18 18M9 5a9 9 0 0 1 11 11M4 8a9 9 0 0 0 12 12", color: "text-red-600 dark:text-red-400" },
] satisfies Array<{
  key: keyof DashboardStats;
  label: string;
  filter: DashboardStatusFilter;
  icon: string;
  color?: string;
  optional?: boolean;
}>;

function Icon({ path }: { path: string }) {
  return (
    <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={path} />
    </svg>
  );
}

export function DashboardSummary({ stats, search, onFilter }: {
  stats: DashboardStats;
  search: string;
  onFilter: (filter: DashboardStatusFilter | null) => void;
}) {
  const { t } = useI18n();
  const filtered = parseDashboardSearch(search).filters.length > 0;
  const total = (
    <>
      <span className="summary-value">
        <Icon path="M3 4h18v6H3zM3 14h18v6H3zM7 7h.01M7 17h.01" />
        {stats.total}
      </span>
      {t("pages.dashboard.totalSystems")}
    </>
  );

  return (
    <div className="dashboard-summary">
      {filtered ? (
        <button type="button" onClick={() => onFilter(null)} title={t("pages.dashboard.statHint.totalClear")}>
          {total}
        </button>
      ) : (
        <div title={t("pages.dashboard.statHint.total")}>{total}</div>
      )}
      {filters.map(({ key, label, filter, icon, color, optional }) => {
        const value = stats[key];
        const active = isDashboardStatusFilterActive(search, filter);
        if (optional && !value && !active) return null;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onFilter(filter)}
            aria-pressed={active}
            title={t(`pages.dashboard.statHint.${filter}`)}
          >
            <span className="summary-value">
              <span className={value ? color ?? "text-amber-600 dark:text-amber-400" : "text-slate-400"}>
                <Icon path={icon} />
              </span>
              {value}
            </span>
            {t(`pages.dashboard.${label}`)}
          </button>
        );
      })}
      <div title={t("pages.dashboard.statHint.totalUpdates")}>
        <span className="summary-value">
          <InstalledPackagesIcon className="size-5" />
          {stats.totalUpdates}
        </span>
        {t("pages.dashboard.totalUpdates")}
      </div>
    </div>
  );
}
