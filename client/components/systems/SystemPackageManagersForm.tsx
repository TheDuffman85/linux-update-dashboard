import { useState } from "react";
import { useToast } from "../../context/ToastContext";
import { CredentialForm } from "../credentials/CredentialForm";
import { Modal } from "../Modal";
import { ScriptDefinitionsLoadError } from "./ScriptDefinitionsLoadError";
import { useCreateCredential, useCredentials, type CredentialKind } from "../../lib/credentials";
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
import { getSystemPackageManagers, managersInScriptOverrides } from "../../lib/system-package-managers";
import type { System } from "../../lib/systems";
import { useI18n } from "../../lib/i18n";
import { usesPinnedUpdates } from "../../../shared/pinned-updates";

export interface SystemPackageManagersData {
  disabledPkgManagers: string[];
  pkgManagerConfigs: PackageManagerConfigs;
  pkgManagerSecretRefs: PackageManagerSecretRefs;
}

/**
 * Fills in each given custom manager's non-secret entries, with their defaults where
 * unset. They are merged into the manager's settings, so a built-in one such as
 * deb-get's pinned-update setting is kept.
 */
export function withCustomManagerDefaults(
  configs: PackageManagerConfigs,
  managers: Pick<CustomPackageManagerDefinition, "name" | "configEntries">[],
): PackageManagerConfigs {
  const next: PackageManagerConfigs = { ...configs };
  for (const manager of managers) {
    if (manager.configEntries.length === 0) continue;
    const value = next[manager.name];
    const current = value && typeof value === "object" && !Array.isArray(value)
      ? value as CustomPackageManagerConfig
      : {};
    const merged: CustomPackageManagerConfig = { ...current };
    for (const entry of manager.configEntries) {
      if (entry.secret) continue;
      // Stored under the key without the manager's prefix, as the settings are read.
      const storedKey = getLegacyCustomConfigKey(manager.name, entry.key);
      merged[storedKey] = current[entry.key] ?? current[storedKey] ?? entry.defaultValue;
      if (storedKey !== entry.key) delete merged[entry.key];
    }
    next[manager.name] = merged;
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
    | "detectedPkgManagers"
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
  const scriptsData = scripts.data;
  // Without the definitions, custom managers' settings would be saved as empty.
  const definitionsLoaded = scriptsData !== undefined;
  const { data: allCredentials } = useCredentials();
  const createCredential = useCreateCredential();
  const secretCredentials =
    allCredentials?.filter((credential) => credential.kind === "secret") || [];
  const detectedManagers = system.detectedPkgManagers ?? [];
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
  const [createSecretTarget, setCreateSecretTarget] = useState<{ manager: string; key: string } | null>(null);

  const customPackageManagers = scriptsData?.packageManagers ?? [];
  const { visible: visiblePackageManagers, isEnabled: isManagerEnabled, label } = getSystemPackageManagers({
    detected: detectedManagers,
    disabled: disabledManagers,
    configured: [
      ...Object.keys(pkgManagerConfigs),
      ...managersInScriptOverrides(system.scriptOverrides ?? {}),
    ],
    definitions: customPackageManagers,
  });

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

  const packageManagerConfigsWithCustomDefaults = (): PackageManagerConfigs =>
    withCustomManagerDefaults(
      pkgManagerConfigs,
      customPackageManagers.filter((manager) =>
        visiblePackageManagers.includes(manager.name) && isManagerEnabled(manager.name)),
    );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!definitionsLoaded) return;
    onSubmit({
      disabledPkgManagers: [...disabledManagers],
      pkgManagerConfigs: normalizePackageManagerConfigs(
        packageManagerConfigsWithCustomDefaults(),
        customPackageManagers,
        false,
      ) ?? {},
      pkgManagerSecretRefs: normalizePackageManagerSecretRefs(
        pkgManagerSecretRefs,
        customPackageManagers,
      ) ?? {},
    });
  };

  const handleCreateSecret = (data: {
    name: string;
    kind: CredentialKind;
    payload: Record<string, string>;
  }) => {
    if (!createSecretTarget) return;
    const target = createSecretTarget;
    createCredential.mutate(data, {
      onSuccess: (result) => {
        setSecretRef(target.manager, target.key, result.id);
        setCreateSecretTarget(null);
        addToast(t("components.systemForm.secretCreated"), "success");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const inputClass =
    "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
  const labelClass =
    "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";

  return (
    <>
      <form onSubmit={handleSubmit} className="space-y-4">
        <p className="text-xs text-slate-400">
          Enable package managers for this system and adjust manager-specific behavior where it is useful.
        </p>

        <ScriptDefinitionsLoadError scripts={scripts} />

        {visiblePackageManagers.length === 0 && (
          <div className="rounded-lg border border-dashed border-border bg-slate-50 px-3 py-2 text-sm text-slate-500 dark:bg-slate-900/60 dark:text-slate-400">
            {t("components.systemPackageManagers.noneDetected")}
          </div>
        )}

        {visiblePackageManagers.map((manager) => {
          const enabled = isManagerEnabled(manager);
          const title = label(manager);
          const customManager = customPackageManagers.find((entry) => entry.name === manager);
          const customConfigEntries = customManager?.configEntries ?? [];
          const hasExtraSettings =
            (SUPPORTED_PACKAGE_MANAGER_CONFIGS as readonly string[]).includes(manager) ||
            customConfigEntries.length > 0;

          return (
            <div key={manager} className="rounded-lg border border-border p-3 space-y-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
                  {title}
                </div>
                <label className="mt-2 inline-flex items-center gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={() => toggleManager(manager)}
                    className="rounded"
                  />
                  <span className={enabled ? "text-slate-700 dark:text-slate-200" : "text-slate-400"}>
                    Enabled
                  </span>
                </label>
                {!detectedManagers.includes(manager) && (
                  <p className="mt-2 text-xs text-slate-400">
                    Saved config is shown here even though this package manager is not currently detected.
                  </p>
                )}
              </div>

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
                    return (
                      <div key={entry.key}>
                        <label className={labelClass}>{entry.key}</label>
                        <input
                          value={config[entry.key] ?? config[getLegacyCustomConfigKey(manager, entry.key)] ?? entry.defaultValue}
                          onChange={(e) => setCustomManagerConfigValue(manager, entry.key, e.target.value)}
                          className={inputClass}
                        />
                        {entry.description && (
                          <p className="mt-1 text-xs text-slate-400">
                            {entry.description}
                          </p>
                        )}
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
            disabled={loading || !definitionsLoaded}
            className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
          >
            {loading ? <span className="spinner spinner-sm" /> : t("common.save")}
          </button>
        </div>
      </form>

      <Modal
        open={createSecretTarget !== null}
        onClose={() => setCreateSecretTarget(null)}
        title={t("components.systemForm.addSecret")}
        dismissible={!createCredential.isPending}
      >
        <CredentialForm
          kinds={["secret"]}
          onSubmit={handleCreateSecret}
          onCancel={() => setCreateSecretTarget(null)}
          loading={createCredential.isPending}
        />
      </Modal>
    </>
  );
}
