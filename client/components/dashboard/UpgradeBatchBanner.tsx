import { useState } from "react";
import { Link } from "react-router";
import { useI18n } from "../../lib/i18n";
import { useDateTime } from "../../lib/date-time";
import { formatDurationBetween, parseTimestamp } from "../../lib/time";
import type { UpgradeBatchProgress } from "../../lib/updates";

/** Systems shown before the rest fold into "+N more". */
const COLLAPSED_SYSTEM_COUNT = 6;

const STATUS_DOT_CLASS: Record<string, string> = {
  queued: "bg-slate-300 dark:bg-slate-500",
  running: "bg-blue-500 animate-pulse",
  success: "bg-green-500",
  warning: "bg-amber-500",
  failed: "bg-red-500",
  cancelled: "bg-slate-400 dark:bg-slate-500",
};

const STATUS_ORDER = ["queued", "running", "success", "warning", "failed", "cancelled"];

const buttonClass =
  "px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors";

/**
 * Upgrade All's progress: counts, when it started and ended, and the systems it covers.
 * While the batch is being sent the counts are all there is, so the rest is optional.
 */
export function UpgradeBatchBanner({
  progress,
  running,
  unavailable,
  action,
}: {
  progress: Pick<UpgradeBatchProgress, "total" | "finished" | "failed"> & Partial<UpgradeBatchProgress> | undefined;
  running: boolean;
  unavailable: boolean;
  action?: { label: string; onClick: () => void };
}) {
  const { t } = useI18n();
  const { formatDate, formatDateTime } = useDateTime();
  const [expanded, setExpanded] = useState(false);

  const startedAt = progress?.startedAt ? parseTimestamp(progress.startedAt) : null;
  const completedAt = progress?.completedAt ? parseTimestamp(progress.completedAt) : null;
  const timeOnly: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
  const withDate: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", ...timeOnly };
  const isToday = (date: Date) => formatDate(date) === formatDate(new Date());
  const duration = progress?.startedAt && progress.completedAt
    ? formatDurationBetween(progress.startedAt, progress.completedAt)
    : null;

  const systems = progress?.systems ?? [];
  const visibleSystems = expanded ? systems : systems.slice(0, COLLAPSED_SYSTEM_COUNT);
  const hiddenCount = systems.length - visibleSystems.length;
  const statusLabel = (status: string) =>
    STATUS_ORDER.includes(status) ? t(`pages.dashboard.batchSystemStatus.${status}`) : status;

  return (
    <div className="mb-4 rounded-lg border border-border bg-white px-4 py-3 text-sm text-slate-600 dark:bg-slate-800 dark:text-slate-300">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <span role="status" className="flex flex-wrap items-center gap-x-1.5 gap-y-1 tabular-nums">
            {running && <span className="spinner spinner-sm mr-1" aria-hidden="true" />}
            <span className="font-medium text-slate-800 dark:text-slate-100">{t("pages.dashboard.upgradeAll")}</span>
            {progress && <span>· {t("pages.dashboard.batchFinished", { finished: progress.finished, total: progress.total })}</span>}
            {!!progress?.failed && (
              <span className="text-red-700 dark:text-red-400">· {t("pages.dashboard.batchFailed", { failed: progress.failed })}</span>
            )}
            {unavailable && <span>· {t("pages.dashboard.batchProgressUnavailable")}</span>}
          </span>
          {startedAt && (
            <div className="flex flex-wrap gap-x-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <span title={formatDateTime(startedAt)}>
                {t("pages.dashboard.batchStarted", { time: formatDateTime(startedAt, isToday(startedAt) ? timeOnly : withDate) })}
              </span>
              {completedAt && (
                <span title={formatDateTime(completedAt)}>
                  · {t("pages.dashboard.batchEnded", {
                    time: formatDateTime(completedAt, formatDate(completedAt) === formatDate(startedAt) ? timeOnly : withDate),
                  })}
                </span>
              )}
              {duration && <span>· {t("pages.dashboard.batchDuration", { duration })}</span>}
            </div>
          )}
        </div>
        {action && (
          <button type="button" onClick={action.onClick} className={buttonClass}>
            {action.label}
          </button>
        )}
      </div>

      {systems.length > 0 && (
        <ul className="mt-3 flex flex-wrap items-center gap-1.5" aria-label={t("pages.dashboard.batchSystems")}>
          {visibleSystems.map((system) => (
            <li key={system.id}>
              <Link
                to={`/systems/${system.id}`}
                title={`${system.name}: ${statusLabel(system.status)}`}
                className="inline-flex max-w-[14rem] items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-700 transition-colors"
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT_CLASS[system.status] ?? STATUS_DOT_CLASS.queued}`} aria-hidden="true" />
                <span className="truncate">{system.name}</span>
                <span className="sr-only">: {statusLabel(system.status)}</span>
              </Link>
            </li>
          ))}
          {(hiddenCount > 0 || expanded) && systems.length > COLLAPSED_SYSTEM_COUNT && (
            <li>
              <button
                type="button"
                onClick={() => setExpanded((current) => !current)}
                aria-expanded={expanded}
                className="rounded-full px-2 py-0.5 text-xs font-medium text-blue-700 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/40 transition-colors"
              >
                {expanded
                  ? t("pages.dashboard.batchFewerSystems")
                  : t("pages.dashboard.batchMoreSystems", { count: hiddenCount })}
              </button>
            </li>
          )}
        </ul>
      )}

      {progress && progress.total > 0 && (
        <div className="mt-3 flex h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700" aria-hidden="true">
          <div
            className="h-full bg-blue-600 transition-[width] duration-500 dark:bg-blue-500"
            style={{ width: `${((progress.finished - progress.failed) / progress.total) * 100}%` }}
          />
          <div
            className="h-full bg-red-600 transition-[width] duration-500 dark:bg-red-500"
            style={{ width: `${(progress.failed / progress.total) * 100}%` }}
          />
        </div>
      )}
    </div>
  );
}
