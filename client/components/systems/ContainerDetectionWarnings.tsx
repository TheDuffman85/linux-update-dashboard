import type { ContainerDetectionWarning } from "../../../shared/containers";
import { useI18n } from "../../lib/i18n";

export function ContainerDetectionWarnings({ warnings }: { warnings?: ContainerDetectionWarning[] }) {
  const { t } = useI18n();
  if (!warnings?.length) return null;
  return (
    <div role="status" className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
      {warnings.map(({ engine, reason }) => (
        <p key={engine}>
          {reason === "unavailable"
            ? t("components.systemPackageManagers.engineUnavailable", { engine })
            : engine === "docker"
              ? t("components.systemPackageManagers.dockerDenied")
              : t("components.systemPackageManagers.podmanDenied")}
        </p>
      ))}
    </div>
  );
}
