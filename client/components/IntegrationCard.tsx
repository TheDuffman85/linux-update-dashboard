import { useState, type ReactNode } from "react";
import { Notice } from "./Notice";
import { Switch } from "./Switch";
import { useI18n } from "../lib/i18n";

/**
 * An integration in Settings with the switch that turns all of it on or off. Until it is set up,
 * the switch only shows what there is to enter.
 */
export function IntegrationCard({
  title,
  description,
  badge,
  state,
  busy,
  onToggle,
  notice,
  children,
}: {
  title: string;
  description: string;
  badge?: ReactNode;
  /** Undefined while it is loaded. */
  state: { configured: boolean; enabled: boolean } | undefined;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  /** Shown whether or not it is set up. */
  notice?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [settingUp, setSettingUp] = useState(false);
  // Closed again if it is removed later.
  if (state?.configured && settingUp) setSettingUp(false);

  const configured = !!state?.configured;
  const checked = configured ? !!state?.enabled : settingUp;

  return (
    <div className="bg-white dark:bg-slate-800 rounded-xl border border-border p-4 md:p-6 mb-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2 mb-1">
          <h2 className="text-sm font-semibold">{title}</h2>
          {badge}
        </div>
        {state && (
          <Switch
            checked={checked}
            disabled={busy}
            onChange={() => (configured ? onToggle(!checked) : setSettingUp(!checked))}
            label={title}
            // Nothing is on yet while it is being set up.
            text={!checked ? t("common.disabled") : configured ? t("common.enabled") : undefined}
          />
        )}
      </div>
      <p className="text-sm text-slate-500 dark:text-slate-400">{description}</p>

      {!state ? (
        <div className="flex justify-center py-4">
          <span className="spinner !w-5 !h-5 text-blue-500" />
        </div>
      ) : (
        <>
          {notice && <div className="mt-4">{notice}</div>}
          {configured && !checked && (
            <div className="mt-4">
              <Notice variant="info">{t("components.integrations.off")}</Notice>
            </div>
          )}
          {(configured || settingUp) && <div className="mt-4">{children}</div>}
        </>
      )}
    </div>
  );
}
