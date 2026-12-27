import type { ReactNode } from "react";
import { Badge } from "../Badge";
import { Switch } from "../Switch";
import { ContainerDetectionWarnings } from "./ContainerDetectionWarnings";
import { hasPackageManagerSettings, PackageManagerSettingsFields } from "./PackageManagerSettingsFields";
import { PackageManagerStatusBadge } from "./PackageManagerStatusBadge";
import { RemoveRowButton, SettingsList, SettingsRow } from "./SettingsRow";
import type { PackageManagerDraft } from "../../hooks/usePackageManagerDraft";
import type { CustomPackageManagerDefinition } from "../../lib/scripts";
import { compareDetectedPackageManagers } from "../../lib/system-package-managers";
import { useI18n } from "../../lib/i18n";
import { isContainerEngine, type ContainerDetectionWarning } from "../../../shared/containers";

const NOTICE_CLASSES = {
  info: "border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-900 dark:bg-blue-950/40 dark:text-blue-200",
  warning: "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300",
};

function Notice({ tone, children }: { tone: keyof typeof NOTICE_CLASSES; children: ReactNode }) {
  return <div role="status" className={`rounded-lg border px-3 py-2 text-sm ${NOTICE_CLASSES[tone]}`}>{children}</div>;
}

/** One package manager: whether the system uses it, with its settings folded in below. */
function PackageManagerRow({
  manager,
  name,
  draft,
  definition,
  enabled,
  detected,
  isNew,
  locked,
}: {
  manager: string;
  name: string;
  draft: PackageManagerDraft;
  definition?: CustomPackageManagerDefinition;
  enabled: boolean;
  detected: boolean;
  isNew: boolean;
  /** The definitions are missing, so nothing can be changed. */
  locked: boolean;
}) {
  const { t } = useI18n();
  // Off on the Scripts page, so nothing here has an effect. The settings are kept.
  const offForAllSystems = definition?.enabled === false;
  const hasSettings = !locked && hasPackageManagerSettings(manager, definition);
  const needsWatchtower = isContainerEngine(manager)
    && enabled && !offForAllSystems && draft.configs[manager]?.watchtowerEnabled !== true;

  return (
    <SettingsRow
      name={name}
      muted={!enabled || offForAllSystems}
      badges={
        <>
          {isNew && <Badge variant="info" small>{t("components.systemPackageManagers.newBadge")}</Badge>}
          <PackageManagerStatusBadge detected={detected} offForAllSystems={offForAllSystems} />
        </>
      }
      foldLabel={t("components.systemPackageManagers.settings")}
      foldAriaLabel={t("components.systemPackageManagers.settingsForName", { name })}
      // Said without unfolding, as nothing is checked until it is turned on there.
      summary={needsWatchtower && (
        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">{t("components.systemForm.watchtowerOff")}</p>
      )}
      before={!detected && !locked && (
        <RemoveRowButton
          label={t("components.systemPackageManagers.remove")}
          onClick={() => draft.removeManager(manager)}
          title={t("components.systemPackageManagers.removeDescription")}
          aria-label={t("components.systemPackageManagers.removeManager", { name })}
        />
      )}
      after={
        <Switch
          checked={enabled && !offForAllSystems}
          onChange={() => draft.toggleManager(manager)}
          disabled={locked || offForAllSystems}
          label={t("components.systemPackageManagers.useOnThisSystem", { name })}
          title={offForAllSystems
            ? t("components.systemPackageManagers.globallyDisabledHint", { managers: name })
            : t("components.systemPackageManagers.useOnThisSystem", { name })}
        />
      }
    >
      {hasSettings && (
        <fieldset
          disabled={offForAllSystems}
          className="min-w-0 space-y-3 disabled:opacity-50 disabled:[&_label]:cursor-not-allowed disabled:[&_button]:pointer-events-none"
        >
          <PackageManagerSettingsFields manager={manager} draft={draft} definition={definition} />
        </fieldset>
      )}
    </SettingsRow>
  );
}

/**
 * The package managers tab of the form for adding or editing a system: what the last
 * detection found, which of them the system uses, and their settings.
 */
export function SystemFormPackageManagers({
  draft,
  definitions,
  detected,
  detection,
  savedManagers,
  hint,
  incomplete,
  settingsChanged,
  error,
  loadError,
  detecting,
  needsConnection,
  onDetect,
  onOpenConnection,
}: {
  draft: PackageManagerDraft;
  /** Undefined until they are loaded: the managers show, but cannot be changed. */
  definitions: CustomPackageManagerDefinition[] | undefined;
  detected: string[];
  /** What this form detected on the system it now points at. */
  detection: { warnings?: ContainerDetectionWarning[] } | null;
  /** The managers stored for an existing system, to say what detecting again changed. */
  savedManagers: string[] | null;
  /** Why the managers shown may not be those of the system. */
  hint: string | null;
  /** The connection works, but the last detection failed or did not finish. */
  incomplete: { warnings?: ContainerDetectionWarning[] } | null;
  /** Settings the detection used were changed since. */
  settingsChanged: boolean;
  /** Why the last connection test failed. */
  error: ReactNode;
  /** Shown while the definitions could not be loaded. */
  loadError: ReactNode;
  detecting: boolean;
  /** The address, credential or host key approval is missing, so nothing can be detected. */
  needsConnection: boolean;
  onDetect: () => void;
  onOpenConnection: () => void;
}) {
  const { t } = useI18n();
  const { visible, isEnabled, label } = draft.view(detected);
  const { added, removed } = detection && savedManagers
    ? compareDetectedPackageManagers(savedManagers, detected)
    : { added: [], removed: [] };
  const globallyDisabled = definitions?.filter((manager) => manager.enabled === false) ?? [];
  const names = (managers: Iterable<string>) => [...managers].map(label).join(", ");

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-xs text-slate-500 dark:text-slate-400">
          {t("components.systemForm.packageManagersDescription")}
          {globallyDisabled.length > 0 && (
            <span className="mt-1 block">
              {t("components.systemPackageManagers.globallyDisabledHint", {
                managers: names(globallyDisabled.map((manager) => manager.name)),
              })}
            </span>
          )}
        </p>
        <button
          type="button"
          onClick={onDetect}
          disabled={detecting || needsConnection}
          title={t("components.systemForm.testConnectionDescription")}
          className="inline-flex shrink-0 items-center gap-2 px-3 py-1.5 text-xs rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
        >
          {detecting && <span className="spinner spinner-sm" />}
          {detecting
            ? t("components.systemPackageManagers.detecting")
            : detection || visible.length > 0
              ? t("components.systemPackageManagers.detectAgain")
              : t("components.systemPackageManagers.detect")}
        </button>
      </div>

      {loadError}
      {error}
      {needsConnection && (
        <Notice tone="warning">
          {t("components.systemForm.detectionNeedsConnection")}
          <button type="button" onClick={onOpenConnection} className="ms-2 font-medium underline hover:no-underline">
            {t("components.systemForm.openConnection")}
          </button>
        </Notice>
      )}
      {incomplete && <Notice tone="warning">{t("components.systemForm.detectionIncomplete")}</Notice>}
      {!incomplete && settingsChanged && <Notice tone="warning">{t("components.systemForm.detectionSettingsChanged")}</Notice>}
      {detection && savedManagers && !error && !incomplete && !settingsChanged && (
        <Notice tone="info">
          {added.length === 0 && removed.length === 0 ? t("components.systemPackageManagers.detectUnchanged") : (
            <>
              {added.length > 0 && <div>{t("components.systemPackageManagers.detectAdded", { managers: names(added) })}</div>}
              {removed.length > 0 && <div>{t("components.systemPackageManagers.detectRemoved", { managers: names(removed) })}</div>}
              <div className="mt-1 text-xs opacity-80">{t("components.systemPackageManagers.detectSaveHint")}</div>
            </>
          )}
        </Notice>
      )}
      <ContainerDetectionWarnings warnings={(incomplete ?? detection)?.warnings} />
      {hint && visible.length > 0 && <p role="status" className="text-xs text-amber-700 dark:text-amber-400">{hint}</p>}
      {savedManagers && draft.managersToRemove.size > 0 && (
        <p role="status" className="text-xs text-slate-500 dark:text-slate-400">
          {t("components.systemPackageManagers.removedHint", { managers: names(draft.managersToRemove) })}
        </p>
      )}
      {visible.length === 0 && !needsConnection && (
        <div className="rounded-lg border border-dashed border-border bg-slate-50 px-3 py-2 text-sm text-slate-500 dark:bg-slate-900/60 dark:text-slate-400">
          {detection
            ? t("components.systemForm.noPackageManagersFound")
            : t("components.systemForm.packageManagersNotDetectedYet")}
        </div>
      )}

      {visible.length > 0 && (
        <SettingsList>
          {visible.map((manager) => (
            <PackageManagerRow
              key={manager}
              manager={manager}
              name={label(manager)}
              draft={draft}
              definition={definitions?.find((entry) => entry.name === manager)}
              enabled={isEnabled(manager)}
              detected={detected.includes(manager)}
              isNew={added.includes(manager)}
              locked={!definitions}
            />
          ))}
        </SettingsList>
      )}
    </div>
  );
}
