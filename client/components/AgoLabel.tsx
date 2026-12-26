import { formatExactDateTime, formatTimeAgo } from "../lib/time";
import { useI18n } from "../lib/i18n";
import { resolveTimeFormatPreference, useDateTime } from "../lib/date-time";

export function AgoLabel({
  timestamp,
  managers = {},
  className = "",
}: {
  timestamp: string;
  /** When each package manager was checked. With several, the tooltip lists them. */
  managers?: Record<string, string | null>;
  stale?: boolean;
  className?: string;
}) {
  const { language, t } = useI18n();
  const { browserTimeFormat, timeFormat, timeZone } = useDateTime();
  const resolvedTimeFormat = resolveTimeFormatPreference(
    timeFormat,
    browserTimeFormat,
  );
  const dateTimeOptions = {
    ...(timeZone ? { timeZone } : {}),
    hour12: resolvedTimeFormat === "12h",
  };

  const exact = (value: string) => formatExactDateTime(value, language, dateTimeOptions);
  const ago = (value: string) => formatTimeAgo(value, t, language, dateTimeOptions);
  const lines = Object.entries(managers).map(([name, checkedAt]) =>
    `${name}: ${checkedAt ? `${ago(checkedAt)} (${exact(checkedAt)})` : t("components.managerChecks.notChecked")}`);

  return (
    <span
      className={`text-[11px] whitespace-nowrap text-slate-500 dark:text-slate-400 ${className}`.trim()}
      title={lines.length > 1 ? lines.join("\n") : exact(timestamp)}
    >
      {ago(timestamp)}
    </span>
  );
}
