import { useId, type ReactNode } from "react";
import { PackageManagerStatusBadge } from "./PackageManagerStatusBadge";
import { RemoveRowButton, SettingsList, SettingsRow } from "./SettingsRow";
import {
  buildOperationKey,
  isCustomActionEnabled,
  NO_UPGRADE_SCRIPT,
  type ScriptDefinition,
  type ScriptOperation,
  type useScripts,
} from "../../lib/scripts";
import type { ScriptOverridesDraft } from "../../hooks/useScriptOverridesDraft";
import { useI18n } from "../../lib/i18n";

const SCRIPT_OPERATION_LABEL_KEYS: Record<ScriptOperation, string> = {
  detect: "pages.scripts.operation.detect",
  check_updates: "pages.scripts.operation.checkUpdates",
  list_installed_packages: "pages.scripts.operation.listInstalledPackages",
  package_info: "pages.scripts.operation.packageInfo",
  repair_issue: "pages.scripts.operation.repairIssue",
  autoremove: "pages.scripts.operation.autoremove",
  upgrade_all: "pages.scripts.operation.upgradeAll",
  full_upgrade_all: "pages.scripts.operation.fullUpgrade",
  upgrade_selected: "pages.scripts.operation.upgradeSelected",
  system_info: "pages.scripts.operation.systemInfo",
  service_restart_scan: "pages.scripts.operation.serviceRestartScan",
  needrestart_scan: "pages.scripts.operation.needrestartScan",
  reboot: "pages.scripts.operation.reboot",
  restart_services: "pages.scripts.operation.restartServices",
  pre_upgrade: "pages.scripts.operation.preUpgrade",
  post_upgrade: "pages.scripts.operation.postUpgrade",
  custom_action: "pages.scripts.operation.customAction",
};

const PACKAGE_SCRIPT_OPERATIONS: ScriptOperation[] = [
  "detect",
  "check_updates",
  "list_installed_packages",
  "package_info",
  "repair_issue",
  "autoremove",
  "upgrade_all",
  "full_upgrade_all",
  "upgrade_selected",
];
const SYSTEM_SCRIPT_OPERATIONS: ScriptOperation[] = ["system_info", "service_restart_scan", "needrestart_scan", "reboot", "restart_services", "pre_upgrade", "post_upgrade"];

/** The script a system runs for one operation. */
function ScriptSelect({ label, standardLabel, value, options, allowNone = false, onChange }: {
  label: string;
  /** Names what is run without a choice of its own. */
  standardLabel: string;
  value: string;
  options: ScriptDefinition[];
  /** Offers to run no script at all. */
  allowNone?: boolean;
  onChange: (scriptId: string) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1">{label}</label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm"
      >
        <option value="">{standardLabel}</option>
        {allowNone && <option value={NO_UPGRADE_SCRIPT}>{t("components.systemForm.noUpgradeScript")}</option>}
        {options.map((script) => (
          <option key={script.id} value={script.id}>
            {script.name}{script.readonly ? ` (${t("pages.scripts.builtIn2")})` : ""}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * The scripts tab of the form for adding or editing a system: the scripts it runs instead
 * of the standard ones, and its custom actions.
 */
export function SystemFormScripts({
  draft,
  scripts,
  managers,
  detected,
  label,
  loadError,
  onSetManagerScript,
}: {
  draft: ScriptOverridesDraft;
  scripts: ReturnType<typeof useScripts>;
  /** The package managers to choose scripts for. */
  managers: string[];
  detected: string[];
  label: (manager: string) => string;
  /** Shown while the scripts could not be loaded. */
  loadError: ReactNode;
  /** Runs when a script is chosen for a package manager. */
  onSetManagerScript: (manager: string) => void;
}) {
  const { t } = useI18n();
  const scriptsData = scripts.data;
  const scriptOverrides = draft.overrides;
  const operationLabels = Object.fromEntries(
    Object.entries(SCRIPT_OPERATION_LABEL_KEYS).map(([operation, labelKey]) => [
      operation,
      t(labelKey),
    ]),
  ) as Record<ScriptOperation, string>;
  const compatibleScripts = (operation: ScriptOperation, pkgManager: string | null) =>
    (scriptsData?.scripts ?? []).filter(
      (script) => script.operation === operation && script.pkgManager === pkgManager,
    );
  const isUpgradeScriptOperation = (operation: ScriptOperation) =>
    operation === "pre_upgrade" || operation === "post_upgrade";
  const defaultUpgradeScript = (operation: ScriptOperation) =>
    compatibleScripts(operation, null).find((script) => script.isDefault);
  const upgradeScriptApplies = (operation: ScriptOperation) => {
    const override = scriptOverrides[buildOperationKey(operation, null)];
    if (override === NO_UPGRADE_SCRIPT) return false;
    return !!override || !!defaultUpgradeScript(operation);
  };
  // Names the script "Standard" runs, so it is clear which one a system without its
  // own choice gets: the default, else the built-in one, else the oldest custom script.
  const standardScript = (operation: ScriptOperation, pkgManager: string | null) => {
    const standardScripts = scriptsData?.standardScripts;
    if (!standardScripts) return isUpgradeScriptOperation(operation) ? defaultUpgradeScript(operation) : undefined;
    const id = standardScripts[buildOperationKey(operation, pkgManager)];
    return id ? scriptsData?.scripts.find((script) => script.id === id) : undefined;
  };
  const standardScriptLabel = (operation: ScriptOperation, pkgManager: string | null = null) => {
    const script = standardScript(operation, pkgManager);
    if (script) return t("components.systemForm.standardWithDefault", { name: script.name });
    return isUpgradeScriptOperation(operation)
      ? t("components.systemForm.standardNoDefault")
      : t("common.standard");
  };
  const customActionScripts = (scriptsData?.scripts ?? [])
    .filter((script) => script.operation === "custom_action")
    .sort((left, right) => left.name.localeCompare(right.name));
  const setManagerScript = (operation: ScriptOperation, manager: string, scriptId: string) => {
    onSetManagerScript(manager);
    draft.setOverride(operation, manager, scriptId);
  };

  // Without the scripts there is nothing to choose from, and what is chosen has no name.
  if (!scriptsData) {
    return scripts.isError ? loadError : (
      <div className="flex justify-center py-8">
        <span className="spinner !w-5 !h-5 text-blue-500" />
      </div>
    );
  }

  /** What the system runs instead of the standard scripts, so it shows without unfolding. */
  const choices = (operations: ScriptOperation[], pkgManager: string | null) => {
    const chosen = operations.flatMap((operation) => {
      const scriptId = scriptOverrides[buildOperationKey(operation, pkgManager)];
      if (!scriptId) return [];
      const name = scriptId === NO_UPGRADE_SCRIPT
        ? t("components.systemForm.noUpgradeScript")
        : scriptsData.scripts.find((script) => script.id === scriptId)?.name ?? scriptId;
      return [{ operation, name }];
    });
    return (
      <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
        {chosen.length === 0 ? t("common.standard") : chosen.map(({ operation, name }) => (
          <div key={operation} className="break-words">{operationLabels[operation]}: {name}</div>
        ))}
      </div>
    );
  };
  const preWithoutPost = upgradeScriptApplies("pre_upgrade") && !upgradeScriptApplies("post_upgrade") && (
    <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
      {t("components.systemForm.preWithoutPostWarning")}
    </p>
  );
  const enabledActions = customActionScripts.filter((script) => isCustomActionEnabled(script, scriptOverrides));
  const foldLabels = (name: string) => ({
    foldLabel: t("components.systemScripts.title"),
    foldAriaLabel: t("components.systemScripts.titleForName", { name }),
  });

  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-500 dark:text-slate-400">
        {t("components.systemScripts.description")}{" "}
        {t("components.systemScripts.detectHint")}
      </p>

      <SettingsList>
        <SettingsRow
          name={t("components.systemForm.systemOperations")}
          {...foldLabels(t("components.systemForm.systemOperations"))}
          summary={<>{choices(SYSTEM_SCRIPT_OPERATIONS, null)}{preWithoutPost}</>}
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {SYSTEM_SCRIPT_OPERATIONS.map((operation) => (
              <ScriptSelect
                key={operation}
                label={operationLabels[operation]}
                standardLabel={standardScriptLabel(operation)}
                value={scriptOverrides[buildOperationKey(operation, null)] ?? ""}
                options={compatibleScripts(operation, null)}
                allowNone={isUpgradeScriptOperation(operation)}
                onChange={(scriptId) => draft.setOverride(operation, null, scriptId)}
              />
            ))}
          </div>
          {preWithoutPost}
        </SettingsRow>

        <SettingsRow
          name={t("components.systemForm.customActions")}
          {...foldLabels(t("components.systemForm.customActions"))}
          summary={
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 break-words">
              {customActionScripts.length === 0
                ? t("components.systemForm.noCustomActions")
                : enabledActions.map((script) => script.name).join(", ") || t("components.systemForm.customActionsDescription")}
            </p>
          }
        >
          {customActionScripts.length > 0 && (
            <>
              <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
                {t("components.systemForm.customActionsDescription")}
              </p>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {customActionScripts.map((script) => (
                  <label key={script.id} className="flex items-start gap-3 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isCustomActionEnabled(script, scriptOverrides)}
                      onChange={(e) => draft.setCustomActionEnabled(script, e.target.checked)}
                      className="rounded mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-slate-700 dark:text-slate-200 break-words">
                        {script.name}
                      </span>
                      {script.isDefault && (
                        <span className="block text-xs text-slate-400 mt-0.5">
                          {t("components.systemForm.customActionOnAllSystems")}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            </>
          )}
        </SettingsRow>

        {managers.map((manager) => {
          const isDetected = detected.includes(manager);
          const operations = PACKAGE_SCRIPT_OPERATIONS.filter((operation) => {
            const key = buildOperationKey(operation, manager);
            // A manager that is not detected only runs its detection, but a choice
            // saved for another operation stays shown so it can be set back to Standard.
            if (!isDetected && operation !== "detect" && !(key in draft.shown)) return false;
            return compatibleScripts(operation, manager).length > 0 || !!scriptOverrides[key];
          });
          const offForAllSystems = scriptsData.packageManagers.find((entry) => entry.name === manager)?.enabled === false;
          return (
            <SettingsRow
              key={manager}
              name={label(manager)}
              muted={offForAllSystems}
              badges={<PackageManagerStatusBadge detected={isDetected} offForAllSystems={offForAllSystems} />}
              {...foldLabels(label(manager))}
              summary={choices(operations, manager)}
              before={!isDetected && Object.keys(scriptOverrides).some((key) => key.split("/")[0] === manager) && (
                <RemoveRowButton
                  label={t("components.systemScripts.remove")}
                  onClick={() => draft.clearManager(manager)}
                  title={t("components.systemScripts.removeDescription")}
                  aria-label={t("components.systemScripts.removeManager", { name: label(manager) })}
                />
              )}
            >
              {operations.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {operations.map((operation) => (
                    <ScriptSelect
                      key={operation}
                      label={operationLabels[operation]}
                      standardLabel={standardScriptLabel(operation, manager)}
                      value={scriptOverrides[buildOperationKey(operation, manager)] ?? ""}
                      options={compatibleScripts(operation, manager)}
                      onChange={(scriptId) => setManagerScript(operation, manager, scriptId)}
                    />
                  ))}
                </div>
              )}
            </SettingsRow>
          );
        })}
      </SettingsList>
    </div>
  );
}
