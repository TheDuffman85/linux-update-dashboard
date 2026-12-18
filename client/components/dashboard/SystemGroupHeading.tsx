import { useI18n } from "../../lib/i18n";
import type { System } from "../../lib/systems";
import type { ExcludedPackage } from "../../lib/updates";
import { Badge } from "../Badge";

/** A dashboard group as a dialog lists it, with only the systems the dialog offers. */
export type DialogSystemGroup = {
  key: string;
  /** Null for Ungrouped. */
  id: number | null;
  name: string;
  updatePriority: number;
  systems: System[];
};

export function getGroupSelectionState(
  systemIds: number[],
  selectedSystemIds: number[],
  excludedPackages: Record<number, ExcludedPackage[]> = {},
): "all" | "some" | "none" {
  const selected = systemIds.filter((id) => selectedSystemIds.includes(id));
  if (selected.length === 0) return "none";
  return selected.length === systemIds.length && !selected.some((id) => excludedPackages[id]?.length) ? "all" : "some";
}

/** The heading of a group in the dialogs that choose systems. */
export function SystemGroupHeading({
  name,
  systemCount,
  priority,
  selectionState,
  onToggleSelection,
}: {
  name: string;
  systemCount: number;
  /** Left out when the dialog's action ignores priorities. */
  priority?: { value: number; help: string };
  selectionState?: "all" | "some" | "none";
  onToggleSelection?: () => void;
}) {
  const { t } = useI18n();
  const selectionLabel = t(
    selectionState === "all"
      ? "pages.dashboard.deselectAllSystemsInName"
      : "pages.dashboard.selectAllSystemsInName",
    { name },
  );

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
          aria-label={selectionLabel}
          title={selectionLabel}
        />
      )}
      <h3 className="min-w-0 truncate text-sm font-semibold text-slate-700 dark:text-slate-100">
        {name}
      </h3>
      <Badge variant="muted" small>{systemCount}</Badge>
      {priority && (
        <span className="ml-auto mr-3" title={priority.help}>
          <Badge variant="muted" small>
            {t("pages.dashboard.updatePriority")}: {priority.value}
          </Badge>
        </span>
      )}
    </div>
  );
}
