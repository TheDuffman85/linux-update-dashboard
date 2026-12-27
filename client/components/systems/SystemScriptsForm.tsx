import { useState } from "react";
import { PackageManagerStatusBadge } from "./PackageManagerStatusBadge";
import {
  buildOperationKey,
  isCustomActionEnabled,
  NO_UPGRADE_SCRIPT,
  useScripts,
  withCustomActionEnabled,
  type ScriptDefinition,
  type ScriptOperation,
} from "../../lib/scripts";
import { getSystemPackageManagers } from "../../lib/system-package-managers";
import type { System } from "../../lib/systems";
import { useI18n } from "../../lib/i18n";
import { ScriptDefinitionsLoadError } from "./ScriptDefinitionsLoadError";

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

/**
 * The overrides that turn `before` into `after`: each changed key, with null for one
 * that was removed. Untouched overrides are left out, so one whose script is gone
 * cannot keep the others from being saved.
 */
export function getScriptOverrideChanges(
  before: Record<string, string>,
  after: Record<string, string>,
): Record<string, string | null> {
  const changes: Record<string, string | null> = {};
  for (const key of Object.keys(before)) {
    if (!(key in after)) changes[key] = null;
  }
  for (const [key, value] of Object.entries(after)) {
    if (before[key] !== value) changes[key] = value;
  }
  return changes;
}

/** The scripts a system runs instead of the standard ones, and its custom actions. */
export function SystemScriptsForm({
  system,
  onSubmit,
  onCancel,
  loading = false,
}: {
  system: Pick<System, "detectedPkgManagers" | "disabledPkgManagers" | "pkgManagerConfigs" | "pkgManagerSecretRefs" | "scriptOverrides">;
  /** Receives only the overrides that changed, with null for a removed one. */
  onSubmit: (changes: Record<string, string | null>) => void;
  onCancel: () => void;
  loading?: boolean;
}) {
  const { t } = useI18n();
  const scripts = useScripts();
  const scriptsData = scripts.data;
  // Without the scripts there is nothing to choose from, so nothing to save yet.
  const scriptsLoaded = scriptsData !== undefined;
  const initialOverrides = system.scriptOverrides ?? {};
  const [scriptOverrides, setScriptOverrides] = useState<Record<string, string>>(initialOverrides);
  // Managers not detected whose script choices were all set back to Standard here.
  const [clearedManagers, setClearedManagers] = useState<Set<string>>(() => new Set());
  // The saved overrides still shown, so a choice set back to Standard keeps its field.
  const shownOverrideKeys = new Set(
    Object.keys(initialOverrides).filter((key) => !clearedManagers.has(key.split("/")[0])),
  );

  const { visible, isEnabled, label } = getSystemPackageManagers({
    detected: system.detectedPkgManagers ?? [],
    disabled: new Set(system.disabledPkgManagers ?? []),
    configured: [
      ...Object.keys(system.pkgManagerConfigs ?? {}),
      ...Object.keys(system.pkgManagerSecretRefs ?? {}),
      ...[...shownOverrideKeys].map((key) => key.split("/")[0]).filter((manager) => manager !== "system"),
    ],
    definitions: scriptsData?.packageManagers ?? [],
  });
  const detected = new Set(system.detectedPkgManagers ?? []);
  const visibleScriptPackageManagers = visible.filter((manager) => isEnabled(manager) || !detected.has(manager));
  const packageScriptOperations = PACKAGE_SCRIPT_OPERATIONS;
  const systemScriptOperations = SYSTEM_SCRIPT_OPERATIONS;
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
  const setCustomActionEnabled = (script: ScriptDefinition, enabled: boolean) => {
    setScriptOverrides((prev) => withCustomActionEnabled(prev, script, enabled));
  };
  const setScriptOverride = (operation: ScriptOperation, pkgManager: string | null, scriptId: string) => {
    const key = buildOperationKey(operation, pkgManager);
    setScriptOverrides((prev) => {
      const next = { ...prev };
      if (scriptId) next[key] = scriptId;
      else delete next[key];
      return next;
    });
  };

  /** Sets every script choice of a manager that is not detected back to Standard. */
  const clearManagerOverrides = (manager: string) => {
    setClearedManagers((prev) => new Set(prev).add(manager));
    setScriptOverrides((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([key]) => key.split("/")[0] !== manager)),
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!scriptsLoaded) return;
    onSubmit(getScriptOverrideChanges(initialOverrides, scriptOverrides));
  };

  const inputClass =
    "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
  const labelClass =
    "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <p className="text-xs text-slate-400">
        {t("components.systemScripts.description")}{" "}
        {t("components.systemScripts.detectHint")}
      </p>

      <ScriptDefinitionsLoadError scripts={scripts} />

      <div className="rounded-lg border border-border p-3 space-y-3">
        <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
          {t("components.systemForm.systemOperations")}
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {systemScriptOperations.map((operation) => {
            const key = buildOperationKey(operation, null);
            const options = compatibleScripts(operation, null);
            return (
              <div key={key}>
                <label className={labelClass}>{operationLabels[operation]}</label>
                <select
                  value={scriptOverrides[key] ?? ""}
                  onChange={(e) => setScriptOverride(operation, null, e.target.value)}
                  className={inputClass}
                >
                  <option value="">{standardScriptLabel(operation)}</option>
                  {isUpgradeScriptOperation(operation) && (
                    <option value={NO_UPGRADE_SCRIPT}>{t("components.systemForm.noUpgradeScript")}</option>
                  )}
                  {options.map((script) => (
                    <option key={script.id} value={script.id}>
                      {script.name}{script.readonly ? ` (${t("pages.scripts.builtIn2")})` : ""}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
        {upgradeScriptApplies("pre_upgrade") && !upgradeScriptApplies("post_upgrade") && (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            {t("components.systemForm.preWithoutPostWarning")}
          </p>
        )}
      </div>

      <div className="rounded-lg border border-border p-3 space-y-3">
        <div>
          <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
            {t("components.systemForm.customActions")}
          </div>
          <p className="mt-1 text-xs text-slate-400">
            {t("components.systemForm.customActionsDescription")}
          </p>
        </div>
        {customActionScripts.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t("components.systemForm.noCustomActions")}
          </p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {customActionScripts.map((script) => (
              <label key={script.id} className="flex items-start gap-3 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  checked={isCustomActionEnabled(script, scriptOverrides)}
                  onChange={(e) => setCustomActionEnabled(script, e.target.checked)}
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
        )}
      </div>

      {visibleScriptPackageManagers.map((manager) => (
        <div key={`scripts-${manager}`} className="rounded-lg border border-border p-3 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium text-slate-700 dark:text-slate-200">
              {label(manager)}
              <PackageManagerStatusBadge
                detected={detected.has(manager)}
                offForAllSystems={scriptsData?.packageManagers.find((entry) => entry.name === manager)?.enabled === false}
              />
            </div>
            {!detected.has(manager) && Object.keys(scriptOverrides).some((key) => key.split("/")[0] === manager) && (
              <button
                type="button"
                onClick={() => clearManagerOverrides(manager)}
                title={t("components.systemScripts.removeDescription")}
                aria-label={t("components.systemScripts.removeManager", { name: label(manager) })}
                className="shrink-0 px-2 py-1 text-xs rounded-lg border border-border text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 transition-colors"
              >
                {t("components.systemScripts.remove")}
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {packageScriptOperations.map((operation) => {
              const key = buildOperationKey(operation, manager);
              // A manager that is not detected only runs its detection, but a choice
              // saved for another operation stays shown so it can be set back to Standard.
              if (!detected.has(manager) && operation !== "detect" && !shownOverrideKeys.has(key)) return null;
              const options = compatibleScripts(operation, manager);
              if (options.length === 0 && !scriptOverrides[key]) return null;
              return (
                <div key={key}>
                  <label className={labelClass}>{operationLabels[operation]}</label>
                  <select
                    value={scriptOverrides[key] ?? ""}
                    onChange={(e) => setScriptOverride(operation, manager, e.target.value)}
                    className={inputClass}
                  >
                    <option value="">{standardScriptLabel(operation, manager)}</option>
                    {options.map((script) => (
                      <option key={script.id} value={script.id}>
                        {script.name}{script.readonly ? ` (${t("pages.scripts.builtIn2")})` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
        </div>
      ))}

      <div className="flex justify-end gap-3 pt-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
        >
          {t("common.cancel")}
        </button>
        <button
          type="submit"
          disabled={loading || !scriptsLoaded}
          className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
        >
          {loading ? <span className="spinner spinner-sm" /> : t("common.save")}
        </button>
      </div>
    </form>
  );
}
