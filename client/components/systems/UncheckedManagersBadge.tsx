import { Badge } from "../Badge";
import { useI18n } from "../../lib/i18n";
import { getUncheckedManagers } from "../../lib/system-status";
import type { System } from "../../lib/systems";

/** Names the package managers whose updates are not known yet, on a system where others were checked. */
export function UncheckedManagersBadge({ system }: { system: Pick<System, "pkgManagerCheckedAt"> }) {
  const { t } = useI18n();
  const managers = getUncheckedManagers(system);
  if (managers.length === 0) return null;
  if (managers.length === 1) {
    return <Badge variant="muted" small>{t("components.managerChecks.managerNotChecked", { manager: managers[0] })}</Badge>;
  }
  return (
    <span title={t("components.managerChecks.notCheckedYet", { managers: managers.join(", ") })}>
      <Badge variant="muted" small>{t("components.managerChecks.countNotChecked", { count: managers.length })}</Badge>
    </span>
  );
}
