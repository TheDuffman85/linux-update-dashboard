import { useState } from "react";
import { useToast } from "../../context/ToastContext";
import { CredentialForm } from "../credentials/CredentialForm";
import { Badge } from "../Badge";
import { Modal } from "../Modal";
import { PackageManagerStatusBadge } from "./PackageManagerStatusBadge";
import { ScriptDefinitionsLoadError } from "./ScriptDefinitionsLoadError";
import { ContainerDetectionWarnings } from "./ContainerDetectionWarnings";
import { RegistryCredentials, registryCredentialKinds, registryLogins, withRegistryLogins, type RegistryLogin } from "./RegistryCredentials";
import { useCreateCredential, useCredentials, type CredentialInput } from "../../lib/credentials";
import {
  getLegacyCustomConfigKey,
  normalizePackageManagerConfigs,
  normalizePackageManagerSecretRefs,
  SUPPORTED_PACKAGE_MANAGER_CONFIGS,
  type CustomPackageManagerConfig,
  type PackageManagerConfigs,
  type PackageManagerSecretRefs,
} from "../../lib/package-manager-configs";
import { useScripts, type CustomPackageManagerDefinition } from "../../lib/scripts";
import {
  compareDetectedPackageManagers,
  getSystemPackageManagers,
  managersInScriptOverrides,
} from "../../lib/system-package-managers";
import { useSettingsResponse } from "../../lib/settings";
import { useDetectSystemPackageManagers, type System } from "../../lib/systems";
import { useI18n } from "../../lib/i18n";
import { isContainerEngine, MAX_IMAGE_AGE_HOURS, type ContainerDetectionWarning } from "../../../shared/containers";
import { usesPinnedUpdates } from "../../../shared/pinned-updates";

export interface SystemPackageManagersData {
  disabledPkgManagers: string[];
  /** Only after the managers were detected again in the dialog. */
  detectedPkgManagers?: string[];
  /** The revision that detection came with, so saving it can clear a pending re-detection. */
  detectionRevision?: string;
  pkgManagerConfigs: PackageManagerConfigs;
  pkgManagerSecretRefs: PackageManagerSecretRefs;
  /** Managers the dialog removed: the server drops their script overrides too. */
  removedPkgManagers?: string[];
}

/** The value a system set for a manager's config entry, if it set one. */
export function getOwnConfigValue(
  config: CustomPackageManagerConfig,
  manager: string,
  key: string,
): string | undefined {
  return config[key] ?? config[getLegacyCustomConfigKey(manager, key)];
}

/**
 * Keeps only the non-secret entries a system set to something other than their
 * default. An entry left at its default is not stored, so the system follows the
 * default when the package manager's definition changes it. Other settings of the
 * manager, such as deb-get's pinned-update setting, are kept as they are.
 */
export function withoutCustomManagerDefaults(
  configs: PackageManagerConfigs,
  managers: Pick<CustomPackageManagerDefinition, "name" | "configEntries">[],
): PackageManagerConfigs {
  const next: PackageManagerConfigs = { ...configs };
  for (const manager of managers) {
    if (manager.configEntries.length === 0) continue;
    const value = next[manager.name];
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const current = value as CustomPackageManagerConfig;
    const kept: CustomPackageManagerConfig = { ...current };
    for (const entry of manager.configEntries) {
      if (entry.secret) continue;
      // Stored under the key without the manager's prefix, as the settings are read.
      const storedKey = getLegacyCustomConfigKey(manager.name, entry.key);
      const own = getOwnConfigValue(current, manager.name, entry.key);
      delete kept[entry.key];
      delete kept[storedKey];
      if (own !== undefined && own !== entry.defaultValue) kept[storedKey] = own;
    }
    if (Object.keys(kept).length > 0) next[manager.name] = kept;
    else delete next[manager.name];
  }
  return next;
}

/** The system's package managers: which ones are on, and their settings. */
export function SystemPackageManagersForm({
  system,
  onSubmit,
  onCancel,
  loading = false,
}: {
  system: Pick<
    System,
    | "id"
    | "detectedPkgManagers"
    | "pkgManagersDetectionStale"
    | "disabledPkgManagers"
    | "pkgManagerConfigs"
    | "pkgManagerSecretRefs"
    | "autoHideKeptBackUpdates"
    | "scriptOverrides"
  >;
  onSubmit: (data: SystemPackageManagersData) => void;
  onCancel: () => void;
  loading?: boolean;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const scripts = useScripts();
  const watchtowerImage = useSettingsResponse().data?.watchtowerImage;
  const scriptsData = scripts.data;
  // Without the definitions, custom managers' settings would be saved as empty.
  const definitionsLoaded = scriptsData !== undefined;
  const { data: allCredentials } = useCredentials();
  const createCredential = useCreateCredential();
  const secretCredentials =
    allCredentials?.filter((credential) => credential.kind === "secret") || [];
  const savedDetectedManagers = system.detectedPkgManagers ?? [];
  const detect = useDetectSystemPackageManagers();
  // What detecting again found, kept here until the dialog is saved.
  const [redetected, setRedetected] = useState<{
    managers: string[];
    revision: string;
    configs: PackageManagerConfigs;
    warnings?: ContainerDetectionWarning[];
  } | null>(null);
  const [disabledManagers, setDisabledManagers] = useState<Set<string>>(
    () => new Set(system.disabledPkgManagers ?? [])
  );
  const [pkgManagerConfigs, setPkgManagerConfigs] = useState<PackageManagerConfigs>(
    () => system.pkgManagerConfigs
      ?? (system.autoHideKeptBackUpdates === 1 ? { apt: { autoHideKeptBackUpdates: true } } : {})
  );
  const [pkgManagerSecretRefs, setPkgManagerSecretRefs] = useState<PackageManagerSecretRefs>(
    () => system.pkgManagerSecretRefs ?? {}
  );
  const [registryEdits, setRegistryEdits] = useState<Record<string, RegistryLogin[]>>({});
  const [createSecretTarget, setCreateSecretTarget] = useState<
    { manager: string; key: string } | { manager: string; registryIndex: number } | null
  >(null);
  const creatingRegistryLogin = createSecretTarget && "registryIndex" in createSecretTarget;
  // Managers that were not detected and whose leftovers are dropped on save.
  const [managersToRemove, setManagersToRemove] = useState<Set<string>>(() => new Set());

  const customPackageManagers = scriptsData?.packageManagers ?? [];
  const draftConfigs = normalizePackageManagerConfigs(
    withoutCustomManagerDefaults(pkgManagerConfigs, customPackageManagers),
    customPackageManagers,
    false,
  ) ?? {};

  // Removing a manager drops its settings, but that does not make the detection
  // stale: only managers it did not find can be removed.
  const configKey = (configs: PackageManagerConfigs) =>
    JSON.stringify(Object.fromEntries(Object.entries(configs).filter(([manager]) => !managersToRemove.has(manager))));
  const preview = redetected && configKey(redetected.configs) === configKey(draftConfigs) ? redetected : null;
  const redetectedManagers = preview?.managers ?? null;
  const detectedManagers = redetectedManagers ?? savedDetectedManagers;
  const { added: addedManagers, removed: removedManagers } = compareDetectedPackageManagers(
    savedDetectedManagers,
    detectedManagers,
  );
  const { visible: visiblePackageManagers, isEnabled: isManagerEnabled, label } = getSystemPackageManagers({
    detected: detectedManagers,
    disabled: disabledManagers,
    configured: [
      ...Object.keys(pkgManagerConfigs),
      ...Object.keys(pkgManagerSecretRefs),
      ...managersInScriptOverrides(system.scriptOverrides ?? {}).filter((manager) => !managersToRemove.has(manager)),
    ],
    definitions: customPackageManagers,
  });

  const globallyDisabled = customPackageManagers.filter((manager) => manager.enabled === false);

  const removeManager = (manager: string) => {
    setManagersToRemove((prev) => new Set(prev).add(manager));
    setDisabledManagers((prev) => {
      const next = new Set(prev);
      next.delete(manager);
      return next;
    });
    setPkgManagerConfigs((prev) => {
      const next = { ...prev };
      delete next[manager];
      return next;
    });
    setPkgManagerSecretRefs((prev) => {
      const next = { ...prev };
      delete next[manager];
      return next;
    });
  };

  const toggleManager = (manager: string) => {
    const enabled = isManagerEnabled(manager);
    setDisabledManagers((prev) => {
      const next = new Set(prev);
      if (enabled) next.add(manager);
      else next.delete(manager);
      return next;
    });
  };

  const setManagerConfig = <T extends keyof PackageManagerConfigs>(
    manager: T,
    value: PackageManagerConfigs[T] | undefined,
  ) => {
    setPkgManagerConfigs((prev) => {
      const next = { ...prev };
      if (!value || Object.keys(value).length === 0) {
        delete next[manager];
      } else {
        next[manager] = value;
      }
      return next;
    });
  };

  const setCustomManagerConfigValue = (manager: string, key: string, value: string) => {
    setPkgManagerConfigs((prev) => {
      const current = prev[manager] && typeof prev[manager] === "object" && !Array.isArray(prev[manager])
        ? prev[manager] as CustomPackageManagerConfig
        : {};
      return {
        ...prev,
        [manager]: {
          ...current,
          [key]: value,
        },
      };
    });
  };

  const setSecretRef = (manager: string, key: string, credentialIdValue: number | null) => {
    setPkgManagerSecretRefs((prev) => {
      const current = { ...(prev[manager] ?? {}) };
      if (credentialIdValue) {
        current[key] = credentialIdValue;
      } else {
        delete current[key];
      }
      const next = { ...prev };
      if (Object.keys(current).length > 0) {
        next[manager] = current;
      } else {
        delete next[manager];
      }
      return next;
    });
  };

  const resetCustomManagerConfigValue = (manager: string, key: string) => {
    setPkgManagerConfigs((prev) => {
      const current = prev[manager] && typeof prev[manager] === "object" && !Array.isArray(prev[manager])
        ? prev[manager] as CustomPackageManagerConfig
        : {};
      const next = { ...current };
      delete next[key];
      delete next[getLegacyCustomConfigKey(manager, key)];
      return { ...prev, [manager]: next };
    });
  };

  const handleDetect = () => {
    detect.mutate({ id: system.id, pkgManagerConfigs: draftConfigs }, {
      onSuccess: ({ detected, detectionRevision, detectionWarnings }) =>
        setRedetected({ managers: detected, revision: detectionRevision, configs: draftConfigs, warnings: detectionWarnings }),
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!definitionsLoaded || detect.isPending) return;
    const refs = { ...pkgManagerSecretRefs };
    for (const [manager, rows] of Object.entries(registryEdits)) {
      if (managersToRemove.has(manager)) continue;
      const assignments = withRegistryLogins(refs[manager], rows);
      if (!assignments) {
        addToast(t("components.systemForm.invalidRegistry"), "danger");
        return;
      }
      refs[manager] = assignments;
    }
    onSubmit({
      disabledPkgManagers: [...disabledManagers],
      ...(preview
        ? { detectedPkgManagers: preview.managers, detectionRevision: preview.revision }
        : {}),
      pkgManagerConfigs: draftConfigs,
      pkgManagerSecretRefs: normalizePackageManagerSecretRefs(refs, customPackageManagers) ?? {},
      ...(managersToRemove.size > 0 ? { removedPkgManagers: [...managersToRemove] } : {}),
    });
  };

  const handleCreateSecret = (data: CredentialInput) => {
    if (!createSecretTarget) return;
    const target = createSecretTarget;
    createCredential.mutate(data, {
      onSuccess: (result) => {
        if ("registryIndex" in target) {
          setRegistryEdits(prev => ({
            ...prev,
            [target.manager]: prev[target.manager].map((row, i) =>
              i === target.registryIndex ? { ...row, credentialId: result.id } : row),
          }));
        } else {
          setSecretRef(target.manager, target.key, result.id);
        }
        setCreateSecretTarget(null);
        addToast(t(creatingRegistryLogin ? "components.systemForm.credentialCreated" : "components.systemForm.secretCreated"), "success");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const inputClass =
    "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
  const managerFieldsClass =
    "min-w-0 disabled:opacity-50 disabled:[&_label]:cursor-not-allowed disabled:[&_button]:pointer-events-none";
  const labelClass =
    "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";

  return (
    <>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <p className="text-xs text-slate-400">
            Enable package managers for this system and adjust manager-specific behavior where it is useful.
          </p>
          <button
            type="button"
            onClick={handleDetect}
            disabled={!definitionsLoaded || detect.isPending || loading}
            title={t("components.systemPackageManagers.detectAgainDescription")}
            className="inline-flex shrink-0 items-center gap-2 px-3 py-1.5 text-xs rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
          >
            {detect.isPending && <span className="spinner spinner-sm" />}
            {detect.isPending
              ? t("components.systemPackageManagers.detecting")
              : t("components.systemPackageManagers.detectAgain")}
          </button>
        </div>

        {globallyDisabled.length > 0 && (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t("components.systemPackageManagers.globallyDisabledHint", {
              managers: globallyDisabled.map((manager) => label(manager.name)).join(", "),
            })}
          </p>
        )}

        {redetected && !preview && (
          <p role="status" className="text-xs text-slate-500 dark:text-slate-400">
            {t("components.systemPackageManagers.previewSettingsChanged")}
          </p>
        )}

        {!redetected && system.pkgManagersDetectionStale === 1 && (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t("components.systemPackageManagers.detectionPending")}
          </p>
        )}

        {redetectedManagers && (
          <div
            role="status"
            className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-800 dark:border-blue-900 dark:bg-blue-950/40 dark:text-blue-200"
          >
            {addedManagers.length === 0 && removedManagers.length === 0 ? (
              t("components.systemPackageManagers.detectUnchanged")
            ) : (
              <>
                {addedManagers.length > 0 && (
                  <div>
                    {t("components.systemPackageManagers.detectAdded", {
                      managers: addedManagers.map(label).join(", "),
                    })}
                  </div>
                )}
                {removedManagers.length > 0 && (
                  <div>
                    {t("components.systemPackageManagers.detectRemoved", {
                      managers: removedManagers.map(label).join(", "),
                    })}
                  </div>
                )}
                <div className="text-xs mt-1 opacity-80">
                  {t("components.systemPackageManagers.detectSaveHint")}
                </div>
              </>
            )}
          </div>
        )}

        <ContainerDetectionWarnings warnings={preview?.warnings} />
        <ScriptDefinitionsLoadError scripts={scripts} />

        {managersToRemove.size > 0 && (
          <p role="status" className="text-xs text-slate-500 dark:text-slate-400">
            {t("components.systemPackageManagers.removedHint", {
              managers: [...managersToRemove].map(label).join(", "),
            })}
          </p>
        )}

        {visiblePackageManagers.length === 0 && (
          <div className="rounded-lg border border-dashed border-border bg-slate-50 px-3 py-2 text-sm text-slate-500 dark:bg-slate-900/60 dark:text-slate-400">
            {t("components.systemPackageManagers.noneDetected")}
          </div>
        )}

        {visiblePackageManagers.map((manager) => {
          const enabled = isManagerEnabled(manager);
          const title = label(manager);
          const customManager = customPackageManagers.find((entry) => entry.name === manager);
          // Off on the Scripts page, so nothing here has an effect. The settings are kept.
          const offForAllSystems = customManager?.enabled === false;
          const customConfigEntries = customManager?.configEntries ?? [];
          const hasExtraSettings =
            (SUPPORTED_PACKAGE_MANAGER_CONFIGS as readonly string[]).includes(manager) ||
            customConfigEntries.length > 0;
          const usesWatchtower =
            isContainerEngine(manager) && pkgManagerConfigs[manager]?.watchtowerEnabled === true;
          const registries = isContainerEngine(manager)
            ? registryEdits[manager] ?? registryLogins(manager, pkgManagerSecretRefs[manager])
            : [];

          return (
            <div key={manager} className="rounded-lg border border-border p-3 space-y-3">
              <div className="min-w-0">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium text-slate-700 dark:text-slate-200">
                    {title}
                    {addedManagers.includes(manager) && (
                      <Badge variant="info" small>{t("components.systemPackageManagers.newBadge")}</Badge>
                    )}
                    <PackageManagerStatusBadge
                      detected={detectedManagers.includes(manager)}
                      offForAllSystems={offForAllSystems}
                    />
                  </div>
                  {!detectedManagers.includes(manager) && (
                    <button
                      type="button"
                      onClick={() => removeManager(manager)}
                      title={t("components.systemPackageManagers.removeDescription")}
                      aria-label={t("components.systemPackageManagers.removeManager", { name: title })}
                      className="shrink-0 px-2 py-1 text-xs rounded-lg border border-border text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 transition-colors"
                    >
                      {t("components.systemPackageManagers.remove")}
                    </button>
                  )}
                </div>
                <fieldset disabled={offForAllSystems} className={managerFieldsClass}>
                  <label className="mt-2 inline-flex items-center gap-2 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={() => toggleManager(manager)}
                      className="rounded"
                    />
                    <span className={enabled ? "text-slate-700 dark:text-slate-200" : "text-slate-400"}>
                      {t("common.enabled")}
                    </span>
                  </label>
                </fieldset>
              </div>

              <fieldset disabled={offForAllSystems} className={`space-y-3 ${managerFieldsClass}`}>
                {isContainerEngine(manager) && (
                  <div className="space-y-2">
                    <label className="flex items-start gap-3 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={usesWatchtower}
                        onChange={event => setManagerConfig(manager, {
                          ...pkgManagerConfigs[manager],
                          watchtowerEnabled: event.target.checked,
                        })}
                        className="rounded mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="block text-slate-700 dark:text-slate-200">
                          {t("components.systemForm.useWatchtower")}
                        </span>
                        <span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          {t("components.systemForm.watchtowerRequired")}
                        </span>
                      </span>
                    </label>
                    {!usesWatchtower && (
                      <p className="ms-6 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                        {t("components.systemForm.watchtowerOff")}
                      </p>
                    )}
                    <div className="ms-6 text-xs text-slate-500 dark:text-slate-400">
                      <p>{t("components.systemForm.watchtowerPull")}</p>
                      {watchtowerImage && (
                        <code dir="ltr" className="mt-1 inline-block break-all rounded bg-slate-100 px-1.5 py-0.5 dark:bg-slate-900">
                          {watchtowerImage}
                        </code>
                      )}
                    </div>
                    {usesWatchtower && (
                      <label className="ms-6 block">
                        <span className="block text-sm text-slate-700 dark:text-slate-200">
                          {t("components.systemForm.watchtowerMinImageAge")}
                        </span>
                        <input
                          type="number"
                          min={0}
                          max={MAX_IMAGE_AGE_HOURS}
                          step={1}
                          placeholder="0"
                          value={pkgManagerConfigs[manager]?.watchtowerMinImageAgeHours ?? ""}
                          onChange={event => setManagerConfig(manager, {
                            ...pkgManagerConfigs[manager],
                            watchtowerMinImageAgeHours: event.target.value === "" ? undefined : Number(event.target.value),
                          })}
                          className={`${inputClass} mt-1 max-w-32`}
                        />
                        <span className="mt-1 block text-xs text-slate-500 dark:text-slate-400">
                          {t("components.systemForm.watchtowerMinImageAgeDescription")}
                        </span>
                      </label>
                    )}
                    {(usesWatchtower || registries.length > 0) && (
                      <RegistryCredentials
                        rows={registries}
                        credentials={allCredentials ?? []}
                        onChange={rows => setRegistryEdits(prev => ({ ...prev, [manager]: rows }))}
                        onCreate={registryIndex => {
                          setRegistryEdits(prev => ({ ...prev, [manager]: registries }));
                          setCreateSecretTarget({ manager, registryIndex });
                        }}
                      />
                    )}
                    {usesWatchtower && (
                      <p className="ms-6 text-xs text-amber-700 dark:text-amber-400">
                        {t("components.systemForm.watchtowerWarning")}
                      </p>
                    )}
                  </div>
                )}

                {manager === "apt" && (
                  <>
                    <label className="flex items-start gap-3 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={pkgManagerConfigs.apt?.autoHideKeptBackUpdates === true}
                        onChange={(e) =>
                          setManagerConfig("apt", {
                            ...pkgManagerConfigs.apt,
                            autoHideKeptBackUpdates: e.target.checked,
                          })
                        }
                        className="rounded mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="block text-slate-700 dark:text-slate-200">
                          {t("components.systemForm.autoHideKeptBackPackages")}
                        </span>
                        <span className="block text-xs text-slate-400 mt-0.5">
                          {t("components.systemForm.autoHideKeptBackPackagesDescription")}
                        </span>
                      </span>
                    </label>
                  </>
                )}

                {manager === "dnf" && (
                  <>
                    <label className="flex items-start gap-3 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={pkgManagerConfigs.dnf?.refreshMetadataOnCheck === true}
                        onChange={(e) =>
                          setManagerConfig("dnf", {
                            ...pkgManagerConfigs.dnf,
                            refreshMetadataOnCheck: e.target.checked,
                          })
                        }
                        className="rounded mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="block text-slate-700 dark:text-slate-200">
                          {t("components.systemForm.refreshMetadataDuringChecks")}
                        </span>
                        <span className="block text-xs text-slate-400 mt-0.5">
                          {t("components.systemForm.refreshMetadataDuringChecksDescription")}
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-3 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={pkgManagerConfigs.dnf?.autoAcceptNewSigningKeysOnCheck === true}
                        onChange={(e) =>
                          setManagerConfig("dnf", {
                            ...pkgManagerConfigs.dnf,
                            autoAcceptNewSigningKeysOnCheck: e.target.checked,
                          })
                        }
                        className="rounded mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="block text-slate-700 dark:text-slate-200">
                          Allow automatic acceptance of new repository signing keys during update checks
                        </span>
                        <span className="block text-xs text-slate-400 mt-0.5">
                          Disabled by default. Enable only if you trust the configured repositories and want unattended checks to import newly presented signing keys.
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-3 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={pkgManagerConfigs.dnf?.autoAcceptEulaOnUpgrade === true}
                        onChange={(e) =>
                          setManagerConfig("dnf", {
                            ...pkgManagerConfigs.dnf,
                            autoAcceptEulaOnUpgrade: e.target.checked,
                          })
                        }
                        className="rounded mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="block text-slate-700 dark:text-slate-200">
                          Allow automatic EULA acceptance during upgrades
                        </span>
                        <span className="block text-xs text-slate-400 mt-0.5">
                          Prepends `ACCEPT_EULA=Y` to DNF upgrade commands for packages that require unattended license acceptance, such as `msodbcsql18`.
                        </span>
                      </span>
                    </label>
                  </>
                )}

                {manager === "yum" && (
                  <>
                    <label className="flex items-start gap-3 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={pkgManagerConfigs.yum?.autoAcceptNewSigningKeysOnCheck === true}
                        onChange={(e) =>
                          setManagerConfig("yum", {
                            ...pkgManagerConfigs.yum,
                            autoAcceptNewSigningKeysOnCheck: e.target.checked,
                          })
                        }
                        className="rounded mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="block text-slate-700 dark:text-slate-200">
                          Allow automatic acceptance of new repository signing keys during update checks
                        </span>
                        <span className="block text-xs text-slate-400 mt-0.5">
                          Disabled by default. Enable only if you trust the configured repositories and want unattended checks to import newly presented signing keys.
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-3 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={pkgManagerConfigs.yum?.autoAcceptEulaOnUpgrade === true}
                        onChange={(e) =>
                          setManagerConfig("yum", {
                            ...pkgManagerConfigs.yum,
                            autoAcceptEulaOnUpgrade: e.target.checked,
                          })
                        }
                        className="rounded mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="block text-slate-700 dark:text-slate-200">
                          Allow automatic EULA acceptance during upgrades
                        </span>
                        <span className="block text-xs text-slate-400 mt-0.5">
                          Prepends `ACCEPT_EULA=Y` to YUM upgrade commands for packages that require unattended license acceptance, such as `msodbcsql18`.
                        </span>
                      </span>
                    </label>
                  </>
                )}

                {manager === "pacman" && (
                  <label className="flex items-start gap-3 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pkgManagerConfigs.pacman?.refreshDatabasesOnCheck !== false}
                      onChange={(e) =>
                        setManagerConfig("pacman", {
                          ...pkgManagerConfigs.pacman,
                          refreshDatabasesOnCheck: e.target.checked,
                        })
                      }
                      className="rounded mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-slate-700 dark:text-slate-200">
                        {t("components.systemForm.refreshPackageDatabasesDuringChecks")}
                      </span>
                      <span className="block text-xs text-slate-400 mt-0.5">
                        {t("components.systemForm.refreshPackageDatabasesDuringChecksDescription")}
                      </span>
                    </span>
                  </label>
                )}

                {manager === "pkg" && (
                  <label className="flex items-start gap-3 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pkgManagerConfigs.pkg?.allowPfSenseFirmwareUpgrade === true}
                      onChange={(e) =>
                        setManagerConfig("pkg", {
                          ...pkgManagerConfigs.pkg,
                          allowPfSenseFirmwareUpgrade: e.target.checked,
                        })
                      }
                      className="rounded mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-slate-700 dark:text-slate-200">
                        {t("components.systemForm.allowPfSenseFirmwareUpgrade")}
                      </span>
                      <span className="block text-xs text-amber-700 dark:text-amber-400 mt-0.5">
                        {t("components.systemForm.pfSenseFirmwareWarning")}
                      </span>
                    </span>
                  </label>
                )}

                {manager === "apk" && (
                  <label className="flex items-start gap-3 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pkgManagerConfigs.apk?.refreshIndexesOnCheck !== false}
                      onChange={(e) =>
                        setManagerConfig("apk", {
                          ...pkgManagerConfigs.apk,
                          refreshIndexesOnCheck: e.target.checked,
                        })
                      }
                      className="rounded mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-slate-700 dark:text-slate-200">
                        {t("components.systemForm.refreshPackageIndexesDuringChecks")}
                      </span>
                      <span className="block text-xs text-slate-400 mt-0.5">
                        {t("components.systemForm.refreshPackageIndexesDuringChecksDescription")}
                      </span>
                    </span>
                  </label>
                )}

                {manager === "flatpak" && (
                  <label className="flex items-start gap-3 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pkgManagerConfigs.flatpak?.refreshAppstreamOnCheck !== false}
                      onChange={(e) =>
                        setManagerConfig("flatpak", {
                          ...pkgManagerConfigs.flatpak,
                          refreshAppstreamOnCheck: e.target.checked,
                        })
                      }
                      className="rounded mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-slate-700 dark:text-slate-200">
                        {t("components.systemForm.refreshAppstreamDataDuringChecks")}
                      </span>
                      <span className="block text-xs text-slate-400 mt-0.5">
                        {t("components.systemForm.refreshAppstreamDataDuringChecksDescription")}
                      </span>
                    </span>
                  </label>
                )}

                {usesPinnedUpdates(manager) && (
                  <label className="flex items-start gap-3 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={(pkgManagerConfigs[manager] as { autoHideKeptBackUpdates?: unknown } | undefined)?.autoHideKeptBackUpdates !== false}
                      onChange={(e) =>
                        setPkgManagerConfigs((prev) => ({
                          ...prev,
                          [manager]: {
                            ...(prev[manager] as Record<string, unknown> | undefined),
                            autoHideKeptBackUpdates: e.target.checked,
                          } as PackageManagerConfigs[string],
                        }))
                      }
                      className="rounded mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-slate-700 dark:text-slate-200">
                        {t("components.systemForm.autoHidePinnedPackages")}
                      </span>
                      <span className="block text-xs text-slate-400 mt-0.5">
                        {t("components.systemForm.autoHidePinnedPackagesDescription")}
                      </span>
                    </span>
                  </label>
                )}

                {customConfigEntries.length > 0 && (
                  <div className="space-y-3">
                    {customConfigEntries.map((entry) => {
                      const config = pkgManagerConfigs[manager] && typeof pkgManagerConfigs[manager] === "object" && !Array.isArray(pkgManagerConfigs[manager])
                        ? pkgManagerConfigs[manager] as CustomPackageManagerConfig
                        : {};
                      if (entry.secret) {
                        const refKey = getLegacyCustomConfigKey(manager, entry.key);
                        const selectedSecretId = pkgManagerSecretRefs[manager]?.[refKey] ?? 0;
                        return (
                          <div key={entry.key}>
                            <label className={labelClass}>
                              {entry.key}{" "}
                              <span className="normal-case tracking-normal text-slate-400">
                                ({t("components.systemForm.secretEntry")})
                              </span>
                            </label>
                            <div className="flex items-center gap-3">
                              <select
                                value={selectedSecretId}
                                onChange={(e) => setSecretRef(manager, refKey, Number(e.target.value) || null)}
                                className={`${inputClass} flex-1`}
                                aria-label={entry.key}
                              >
                                <option value={0}>{t("components.systemForm.noSecretAssigned")}</option>
                                {secretCredentials.map((credential) => (
                                  <option key={credential.id} value={credential.id}>
                                    {credential.name}
                                  </option>
                                ))}
                                {selectedSecretId > 0 && !secretCredentials.some((credential) => credential.id === selectedSecretId) && (
                                  <option value={selectedSecretId}>#{selectedSecretId}</option>
                                )}
                              </select>
                              <button
                                type="button"
                                onClick={() => setCreateSecretTarget({ manager, key: refKey })}
                                className="shrink-0 rounded-lg border border-border px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-700"
                              >
                                {t("components.systemForm.newSecret")}
                              </button>
                            </div>
                            <p className="mt-1 text-xs text-slate-400">
                              {entry.description ? `${entry.description} ` : ""}
                              {t("components.systemForm.secretEntryHint", { envVar: entry.envVar ?? "" })}
                              {entry.sudoEnvKeep ? ` ${t("components.systemForm.secretEntrySudoHint")}` : ""}
                            </p>
                            {secretCredentials.length === 0 && (
                              <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                                {t("components.systemForm.noSecretCredentials")}
                              </p>
                            )}
                          </div>
                        );
                      }
                      const own = getOwnConfigValue(config, manager, entry.key);
                      const overridesDefault = own !== undefined && own !== entry.defaultValue;
                      return (
                        <div key={entry.key}>
                          <div className="flex items-baseline justify-between gap-3">
                            <label className={labelClass}>{entry.key}</label>
                            {overridesDefault && (
                              <button
                                type="button"
                                onClick={() => resetCustomManagerConfigValue(manager, entry.key)}
                                className="mb-1 text-xs text-blue-600 hover:underline dark:text-blue-400"
                              >
                                {t("components.systemPackageManagers.resetToDefault")}
                              </button>
                            )}
                          </div>
                          <input
                            value={own ?? entry.defaultValue}
                            onChange={(e) => setCustomManagerConfigValue(manager, entry.key, e.target.value)}
                            className={inputClass}
                            aria-label={entry.key}
                          />
                          {entry.description && (
                            <p className="mt-1 text-xs text-slate-400">
                              {entry.description}
                            </p>
                          )}
                          <p className="mt-1 text-xs text-slate-400">
                            {overridesDefault
                              ? t("components.systemPackageManagers.ownValue", { value: entry.defaultValue || "—" })
                              : t("components.systemPackageManagers.followsDefault")}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                )}

                {!hasExtraSettings && (
                  <p className="text-xs text-slate-400">
                    No additional settings for this package manager yet.
                  </p>
                )}
              </fieldset>
            </div>
          );
        })}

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
            disabled={loading || !definitionsLoaded || detect.isPending}
            className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
          >
            {loading ? <span className="spinner spinner-sm" /> : t("common.save")}
          </button>
        </div>
      </form>

      <Modal
        open={createSecretTarget !== null}
        onClose={() => setCreateSecretTarget(null)}
        title={t(creatingRegistryLogin ? "components.systemForm.newCredential" : "components.systemForm.addSecret")}
        dismissible={!createCredential.isPending}
      >
        <CredentialForm
          kinds={createSecretTarget && "registryIndex" in createSecretTarget
            ? registryCredentialKinds(registryEdits[createSecretTarget.manager]?.[createSecretTarget.registryIndex]?.host ?? "")
            : ["secret"]}
          onSubmit={handleCreateSecret}
          onCancel={() => setCreateSecretTarget(null)}
          loading={createCredential.isPending}
        />
      </Modal>
    </>
  );
}
