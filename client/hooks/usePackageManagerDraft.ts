import { useState } from "react";
import {
  registryLogins,
  withRegistryLogins,
  type RegistryLogin,
} from "../components/systems/RegistryCredentials";
import {
  getLegacyCustomConfigKey,
  normalizePackageManagerConfigs,
  normalizePackageManagerSecretRefs,
  withoutCustomManagerDefaults,
  type CustomPackageManagerConfig,
  type PackageManagerConfigs,
  type PackageManagerSecretRefs,
} from "../lib/package-manager-configs";
import type { CustomPackageManagerDefinition } from "../lib/scripts";
import type { ContainerEngine } from "../../shared/containers";
import { getSystemPackageManagers, managersInScriptOverrides } from "../lib/system-package-managers";

/** The package manager settings a system has before they are edited. */
export interface SavedPackageManagerSettings {
  disabledPkgManagers?: string[] | null;
  pkgManagerConfigs?: PackageManagerConfigs | null;
  pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
  /** The column older versions kept APT's setting in. */
  autoHideKeptBackUpdates?: number;
  /** Read as they are now: the managers they name are shown. */
  scriptOverrides?: Record<string, string> | null;
}

/** The credential being added for a manager: a config entry's secret, or a registry login. */
type SecretTarget = { manager: string; key: string } | { manager: ContainerEngine; registryIndex: number };

const sameEntries = (left: Iterable<string>, right: Iterable<string>) =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

/**
 * A system's package manager settings while they are edited: which managers are on, and
 * the settings, secrets and registry logins of each. Nothing is saved from here.
 */
export function usePackageManagerDraft(
  saved: SavedPackageManagerSettings,
  definitions: CustomPackageManagerDefinition[],
) {
  // Kept as they were when the editing began, to tell what was changed since.
  const [initial] = useState(() => ({
    disabled: saved.disabledPkgManagers ?? [],
    configs: saved.pkgManagerConfigs
      ?? ((saved.autoHideKeptBackUpdates === 1 ? { apt: { autoHideKeptBackUpdates: true } } : {}) as PackageManagerConfigs),
    secretRefs: saved.pkgManagerSecretRefs ?? {},
  }));
  const [disabledManagers, setDisabledManagers] = useState<Set<string>>(() => new Set(initial.disabled));
  const [configs, setConfigs] = useState<PackageManagerConfigs>(initial.configs);
  const [secretRefs, setSecretRefs] = useState<PackageManagerSecretRefs>(initial.secretRefs);
  const [registryEdits, setRegistryEdits] = useState<Record<string, RegistryLogin[]>>({});
  // Managers that were not detected and whose leftovers are dropped on save.
  const [managersToRemove, setManagersToRemove] = useState<Set<string>>(() => new Set());
  const [secretTarget, setSecretTarget] = useState<SecretTarget | null>(null);

  /** The settings as they are saved. */
  const draftConfigs = normalizePackageManagerConfigs(
    withoutCustomManagerDefaults(configs, definitions),
    definitions,
    false,
  ) ?? {};

  const customConfig = (all: PackageManagerConfigs, manager: string): CustomPackageManagerConfig => {
    const value = all[manager];
    return value && typeof value === "object" && !Array.isArray(value) ? value as CustomPackageManagerConfig : {};
  };

  const registriesOf = (manager: ContainerEngine): RegistryLogin[] =>
    registryEdits[manager] ?? registryLogins(manager, secretRefs[manager]);

  // One that is set up again, as detecting again can find it after all, is not removed any
  // more: saving the removal would drop its new settings too.
  const keepManager = (manager: string) =>
    setManagersToRemove((prev) => prev.has(manager) ? new Set([...prev].filter((name) => name !== manager)) : prev);

  const setSecretRef = (manager: string, key: string, credentialId: number | null) => {
    keepManager(manager);
    setSecretRefs((prev) => {
      const current = { ...(prev[manager] ?? {}) };
      if (credentialId) current[key] = credentialId;
      else delete current[key];
      const next = { ...prev };
      if (Object.keys(current).length > 0) next[manager] = current;
      else delete next[manager];
      return next;
    });
  };

  return {
    disabledManagers,
    configs,
    draftConfigs,
    secretRefs,
    managersToRemove,
    secretTarget,
    setSecretTarget,
    registriesOf,
    setSecretRef,
    keepManager,

    /** The managers to show with those detected, which of them are on, and their names. */
    view: (detected: readonly string[]) => getSystemPackageManagers({
      detected,
      disabled: disabledManagers,
      configured: [
        ...Object.keys(configs),
        ...Object.keys(secretRefs),
        ...managersInScriptOverrides(saved.scriptOverrides ?? {}).filter((manager) => !managersToRemove.has(manager)),
      ],
      definitions,
    }),

    /** What differs from the settings the editing began with. */
    changed: {
      disabled: !sameEntries(initial.disabled, disabledManagers),
      configs: JSON.stringify(configs) !== JSON.stringify(initial.configs),
      secretRefs: Object.keys(registryEdits).length > 0
        || JSON.stringify(secretRefs) !== JSON.stringify(initial.secretRefs),
    },

    toggleManager: (manager: string) => {
      keepManager(manager);
      setDisabledManagers((prev) => {
        const next = new Set(prev);
        if (!next.delete(manager)) next.add(manager);
        return next;
      });
    },

    removeManager: (manager: string) => {
      const without = <T extends object>(prev: T): T => {
        const next = { ...prev };
        delete (next as Record<string, unknown>)[manager];
        return next;
      };
      setManagersToRemove((prev) => new Set(prev).add(manager));
      setDisabledManagers((prev) => new Set([...prev].filter((name) => name !== manager)));
      setConfigs(without);
      setSecretRefs(without);
      setRegistryEdits(without);
    },

    setManagerConfig: <T extends keyof PackageManagerConfigs>(
      manager: T,
      value: PackageManagerConfigs[T] | undefined,
    ) => {
      keepManager(String(manager));
      setConfigs((prev) => {
        const next = { ...prev };
        if (!value || Object.keys(value).length === 0) delete next[manager];
        else next[manager] = value;
        return next;
      });
    },

    setCustomConfigValue: (manager: string, key: string, value: string) => {
      keepManager(manager);
      setConfigs((prev) => ({ ...prev, [manager]: { ...customConfig(prev, manager), [key]: value } }));
    },

    resetCustomConfigValue: (manager: string, key: string) => {
      setConfigs((prev) => {
        const next = { ...customConfig(prev, manager) };
        delete next[key];
        delete next[getLegacyCustomConfigKey(manager, key)];
        return { ...prev, [manager]: next };
      });
    },

    setRegistries: (manager: ContainerEngine, rows: RegistryLogin[]) => {
      keepManager(manager);
      setRegistryEdits((prev) => ({ ...prev, [manager]: rows }));
    },

    /** Assigns the credential added for `secretTarget`. */
    assignNewSecret: (target: SecretTarget, credentialId: number) => {
      if ("registryIndex" in target) {
        setRegistryEdits((prev) => ({
          ...prev,
          [target.manager]: (prev[target.manager] ?? []).map((row, i) =>
            i === target.registryIndex ? { ...row, credentialId } : row),
        }));
      } else {
        setSecretRef(target.manager, target.key, credentialId);
      }
    },

    /** The secret assignments as they are saved, or null if a registry login is invalid. */
    collectSecretRefs: (): PackageManagerSecretRefs | null => {
      const refs = { ...secretRefs };
      for (const [manager, rows] of Object.entries(registryEdits)) {
        const assignments = withRegistryLogins(refs[manager], rows);
        if (!assignments) return null;
        refs[manager] = assignments;
      }
      return normalizePackageManagerSecretRefs(refs, definitions) ?? {};
    },
  };
}

export type PackageManagerDraft = ReturnType<typeof usePackageManagerDraft>;
