import { useI18n } from "../../lib/i18n";
import { Badge } from "../Badge";

/** Why a system does not use a package manager, or nothing if it was found and is not off for all systems. */
export function PackageManagerStatusBadge({ detected, offForAllSystems }: { detected: boolean; offForAllSystems: boolean }) {
  const { t } = useI18n();
  if (offForAllSystems) {
    return <Badge variant="warning" small>{t("components.systemPackageManagers.globallyDisabled")}</Badge>;
  }
  return detected ? null : <Badge small>{t("components.systemPackageManagers.notDetected")}</Badge>;
}
