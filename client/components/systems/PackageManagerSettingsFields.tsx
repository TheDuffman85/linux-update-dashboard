import type { ReactNode } from "react";
import { CredentialForm } from "../credentials/CredentialForm";
import { Modal } from "../Modal";
import { RegistryCredentials, registryCredentialKinds } from "./RegistryCredentials";
import { useToast } from "../../context/ToastContext";
import type { PackageManagerDraft } from "../../hooks/usePackageManagerDraft";
import { useCreateCredential, useCredentials } from "../../lib/credentials";
import {
  getLegacyCustomConfigKey,
  getOwnConfigValue,
  overridesConfigDefault,
  SUPPORTED_PACKAGE_MANAGER_CONFIGS,
  type CustomPackageManagerConfig,
  type CustomPackageManagerConfigEntry,
  type PackageManagerConfigs,
} from "../../lib/package-manager-configs";
import type { CustomPackageManagerDefinition } from "../../lib/scripts";
import { useSettingsResponse } from "../../lib/settings";
import { useI18n } from "../../lib/i18n";
import { isContainerEngine, MAX_IMAGE_AGE_HOURS, WATCHTOWER_ARGS_KEY } from "../../../shared/containers";
import { usesPinnedUpdates } from "../../../shared/pinned-updates";

/** Whether there is anything to set for a manager besides turning it on or off. */
export function hasPackageManagerSettings(manager: string, definition?: CustomPackageManagerDefinition): boolean {
  return (SUPPORTED_PACKAGE_MANAGER_CONFIGS as readonly string[]).includes(manager)
    || (definition?.configEntries.length ?? 0) > 0;
}

const inputClass =
  "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
const labelClass =
  "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";

/** A config entry a system can set a value of its own for. */
function ConfigEntryInput({
  manager,
  draft,
  entry,
  label,
  name,
  description,
  placeholder,
}: {
  manager: string;
  draft: PackageManagerDraft;
  entry: CustomPackageManagerConfigEntry;
  label: ReactNode;
  name: string;
  description?: string;
  placeholder?: string;
}) {
  const { t } = useI18n();
  const value = draft.configs[manager];
  const config = value && typeof value === "object" && !Array.isArray(value) ? value as CustomPackageManagerConfig : {};
  const own = getOwnConfigValue(config, manager, entry.key);
  const overridesDefault = overridesConfigDefault(own, entry);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        {label}
        {overridesDefault && (
          <button
            type="button"
            onClick={() => draft.resetCustomConfigValue(manager, entry.key)}
            className="mb-1 text-xs text-blue-600 hover:underline dark:text-blue-400"
          >
            {t("components.systemPackageManagers.resetToDefault")}
          </button>
        )}
      </div>
      <input
        value={own ?? entry.defaultValue}
        onChange={(e) => draft.setCustomConfigValue(manager, entry.key, e.target.value)}
        className={inputClass}
        aria-label={name}
        placeholder={placeholder}
      />
      {description && (
        <p className="mt-1 text-xs text-slate-400">
          {description}
        </p>
      )}
      <p className="mt-1 text-xs text-slate-400">
        {overridesDefault
          ? t("components.systemPackageManagers.ownValue", { value: entry.defaultValue || "—" })
          : t("components.systemPackageManagers.followsDefault")}
      </p>
    </div>
  );
}

/** The settings of one package manager on a system, without its on/off control. */
export function PackageManagerSettingsFields({
  manager,
  draft,
  definition,
}: {
  manager: string;
  draft: PackageManagerDraft;
  definition?: CustomPackageManagerDefinition;
}) {
  const { t } = useI18n();
  const watchtowerImage = useSettingsResponse().data?.watchtowerImage;
  const { data: allCredentials } = useCredentials();
  const secretCredentials = allCredentials?.filter((credential) => credential.kind === "secret") || [];
  const { configs: pkgManagerConfigs, setManagerConfig } = draft;
  const allConfigEntries = definition?.configEntries ?? [];
  const watchtowerArgs = isContainerEngine(manager) && allConfigEntries.find((entry) => entry.key === WATCHTOWER_ARGS_KEY);
  const customConfigEntries = allConfigEntries.filter((entry) => entry !== watchtowerArgs);
  const usesWatchtower = isContainerEngine(manager) && pkgManagerConfigs[manager]?.watchtowerEnabled === true;
  const registries = isContainerEngine(manager) ? draft.registriesOf(manager) : [];

  return (
    <>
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
          {usesWatchtower && (
            <label className="ms-6 flex items-start gap-3 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={pkgManagerConfigs[manager]?.watchtowerIncludeStopped === true}
                onChange={event => setManagerConfig(manager, {
                  ...pkgManagerConfigs[manager],
                  watchtowerIncludeStopped: event.target.checked,
                })}
                className="rounded mt-0.5"
              />
              <span className="min-w-0">
                <span className="block text-slate-700 dark:text-slate-200">
                  {t("components.systemForm.watchtowerIncludeStopped")}
                </span>
                <span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t("components.systemForm.watchtowerIncludeStoppedDescription")}
                </span>
              </span>
            </label>
          )}
          {usesWatchtower && watchtowerArgs && (
            <div className="ms-6">
              <ConfigEntryInput
                manager={manager}
                draft={draft}
                entry={watchtowerArgs}
                label={(
                  <span className="block text-sm text-slate-700 dark:text-slate-200">
                    {t("components.systemForm.watchtowerArgs")}
                  </span>
                )}
                name={t("components.systemForm.watchtowerArgs")}
                description={t("components.systemForm.watchtowerArgsDescription")}
                placeholder="--cleanup --stop-timeout 1m"
              />
            </div>
          )}
          {(usesWatchtower || registries.length > 0) && (
            <RegistryCredentials
              rows={registries}
              credentials={allCredentials ?? []}
              onChange={rows => draft.setRegistries(manager, rows)}
              onCreate={registryIndex => {
                draft.setRegistries(manager, registries);
                draft.setSecretTarget({ manager, registryIndex });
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
                {t("components.systemForm.acceptSigningKeysDuringChecks")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.acceptSigningKeysDuringChecksDescription")}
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
                {t("components.systemForm.acceptEulaDuringUpgrades")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.acceptEulaDuringUpgradesDescription", { manager: "DNF" })}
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
                {t("components.systemForm.acceptSigningKeysDuringChecks")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.acceptSigningKeysDuringChecksDescription")}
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
                {t("components.systemForm.acceptEulaDuringUpgrades")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.acceptEulaDuringUpgradesDescription", { manager: "YUM" })}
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
              setManagerConfig(manager, {
                ...(pkgManagerConfigs[manager] as Record<string, unknown> | undefined),
                autoHideKeptBackUpdates: e.target.checked,
              } as PackageManagerConfigs[string])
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
            if (entry.secret) {
              const refKey = getLegacyCustomConfigKey(manager, entry.key);
              const selectedSecretId = draft.secretRefs[manager]?.[refKey] ?? 0;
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
                      onChange={(e) => draft.setSecretRef(manager, refKey, Number(e.target.value) || null)}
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
                      onClick={() => draft.setSecretTarget({ manager, key: refKey })}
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
              <ConfigEntryInput
                key={entry.key}
                manager={manager}
                draft={draft}
                entry={entry}
                label={<label className={labelClass}>{entry.key}</label>}
                name={entry.key}
                description={entry.description}
              />
            );
          })}
        </div>
      )}
    </>
  );
}

/** Adds the secret or registry login a manager's settings asked for. It holds a form, so it goes outside of theirs. */
export function PackageManagerSecretModal({ draft }: { draft: PackageManagerDraft }) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const createCredential = useCreateCredential();
  const { secretTarget: target, setSecretTarget } = draft;
  const forRegistry = target !== null && "registryIndex" in target;

  return (
    <Modal
      open={target !== null}
      onClose={() => setSecretTarget(null)}
      title={t(forRegistry ? "components.systemForm.newCredential" : "components.systemForm.addSecret")}
      dismissible={!createCredential.isPending}
    >
      <CredentialForm
        kinds={forRegistry
          ? registryCredentialKinds(draft.registriesOf(target.manager)[target.registryIndex]?.host ?? "")
          : ["secret"]}
        onSubmit={(data) => {
          if (!target) return;
          createCredential.mutate(data, {
            onSuccess: (result) => {
              draft.assignNewSecret(target, result.id);
              setSecretTarget(null);
              addToast(t(forRegistry ? "components.systemForm.credentialCreated" : "components.systemForm.secretCreated"), "success");
            },
            onError: (err) => addToast(err.message, "danger"),
          });
        }}
        onCancel={() => setSecretTarget(null)}
        loading={createCredential.isPending}
      />
    </Modal>
  );
}
