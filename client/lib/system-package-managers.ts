import type { PackageManagerDraft } from "../hooks/usePackageManagerDraft";
import type { PackageManagerConfigs, PackageManagerSecretRefs } from "./package-manager-configs";
import type { CustomPackageManagerDefinition, ScriptDefinition } from "./scripts";
import { BUILTIN_PACKAGE_MANAGER_LABELS, BUILTIN_PACKAGE_MANAGERS } from "../../shared/package-managers";

export const PACKAGE_MANAGER_LABELS = BUILTIN_PACKAGE_MANAGER_LABELS;
export const PACKAGE_MANAGER_ORDER = BUILTIN_PACKAGE_MANAGERS;

function sortPackageManagers(a: string, b: string): number {
  const leftIndex = PACKAGE_MANAGER_ORDER.indexOf(a);
  const rightIndex = PACKAGE_MANAGER_ORDER.indexOf(b);
  if (leftIndex === -1 && rightIndex === -1) return a.localeCompare(b);
  if (leftIndex === -1) return 1;
  if (rightIndex === -1) return -1;
  return leftIndex - rightIndex;
}

/**
 * The package managers a system's settings show, and which of them are on. A manager
 * shows when it was detected or the system holds settings or script overrides for it,
 * as long as the manager definition still exists.
 */
export function getSystemPackageManagers({
  detected,
  disabled,
  configured,
  definitions,
}: {
  detected: readonly string[];
  disabled: ReadonlySet<string>;
  /** Managers the system holds settings or script overrides for. */
  configured: readonly string[];
  /** The package managers from the scripts list, built-in and custom. */
  definitions: readonly CustomPackageManagerDefinition[];
}) {
  const supported = new Set([...PACKAGE_MANAGER_ORDER, ...definitions.map((manager) => manager.name)]);
  const labels = new Map(definitions.map((manager) => [manager.name, manager.label]));

  const isEnabled = (manager: string) => !disabled.has(manager);
  const visible = Array.from(new Set([...detected, ...configured, ...disabled]))
    .filter((manager) => manager && manager !== "system")
    .filter((manager) => supported.has(manager))
    .sort(sortPackageManagers);

  return {
    visible,
    isEnabled,
    label: (manager: string) => PACKAGE_MANAGER_LABELS[manager] ?? labels.get(manager) ?? manager,
  };
}

/** The package managers a system's script overrides name. */
export function managersInScriptOverrides(overrides: Record<string, string>): string[] {
  return Object.keys(overrides).map((key) => key.split("/")[0]).filter((manager) => manager && manager !== "system");
}

/** What detecting a system's package managers again changed against the saved list. */
export function compareDetectedPackageManagers(
  saved: readonly string[],
  found: readonly string[],
): { added: string[]; removed: string[] } {
  return {
    added: found.filter((manager) => !saved.includes(manager)),
    removed: saved.filter((manager) => !found.includes(manager)),
  };
}

/**
 * The settings a detection can depend on. Those of a built-in manager do not change
 * whether it is found, unless it has a detection script of its own that can use them.
 */
export function getDetectionSettings(
  configs: PackageManagerConfigs,
  definitions: readonly CustomPackageManagerDefinition[],
  scripts: readonly Pick<ScriptDefinition, "readonly" | "operation" | "pkgManager">[],
): Record<string, string> {
  const withOwnDetection = new Set(
    scripts.filter((script) => !script.readonly && script.operation === "detect").map((script) => script.pkgManager),
  );
  return Object.fromEntries(
    definitions
      .filter((manager) => !manager.builtin || withOwnDetection.has(manager.name))
      .filter((manager) => configs[manager.name] !== undefined)
      .map((manager) => [manager.name, JSON.stringify(Object.entries(configs[manager.name] ?? {}).sort())]),
  );
}

/** The managers whose settings are no longer those they were looked for with. */
export function managersChangedSinceDetection(
  before: Record<string, string>,
  now: Record<string, string>,
  removed: ReadonlySet<string>,
): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(now)])]
    .filter((manager) => !removed.has(manager) && before[manager] !== now[manager]);
}

/** What a form saves about the managers it detected. */
export interface DetectionToSave {
  detectedPkgManagers?: string[];
  detectionRevision?: string;
  redetectPkgManagers?: boolean;
}

/**
 * What to save of a detection. Nothing is said about managers that were not detected here,
 * as an update check can have stored newer ones since. One that did not finish, or that
 * settings were changed after, is repeated at the next update check.
 */
export function getDetectionToSave({ detection, changed, incomplete, saved }: {
  detection: { managers: string[]; revision?: string } | null;
  /** Managers whose settings changed since: whether they are there is not known. */
  changed: readonly string[];
  /** A later detection did not finish. */
  incomplete: boolean;
  /** The managers stored for the system. */
  saved: readonly string[];
}): DetectionToSave {
  const redetect = incomplete || changed.length > 0 ? { redetectPkgManagers: true } : {};
  if (!detection) return redetect;
  return {
    detectedPkgManagers: [
      ...detection.managers.filter((manager) => !changed.includes(manager)),
      ...saved.filter((manager) => changed.includes(manager)),
    ],
    detectionRevision: detection.revision,
    ...redetect,
  };
}

/** Whether the connection and options of an existing system's form are as they were, so only the rest is saved. */
export function keepsConnectionAndOptions({ initial, entered, sudoPassword, hostKeyApprovalUnsaved }: {
  /** The connection and options as the form was opened with them, and as they are now. */
  initial: string;
  entered: string;
  sudoPassword: string;
  /** An approved host key is only stored with the rest of the system. */
  hostKeyApprovalUnsaved: boolean;
}): boolean {
  return entered === initial && !sudoPassword && !hostKeyApprovalUnsaved;
}

/**
 * What to save of an existing system's package managers: only what was changed, as an
 * update check can have stored newer ones since the form was opened.
 */
export function getChangedPackageManagerFields(
  draft: Pick<PackageManagerDraft, "changed" | "disabledManagers" | "draftConfigs" | "managersToRemove">,
  detection: DetectionToSave,
  secretRefs: PackageManagerSecretRefs,
) {
  const { changed, disabledManagers, draftConfigs, managersToRemove } = draft;
  return {
    ...detection,
    ...(changed.disabled ? { disabledPkgManagers: [...disabledManagers] } : {}),
    ...(changed.configs ? { pkgManagerConfigs: draftConfigs } : {}),
    ...(changed.secretRefs ? { pkgManagerSecretRefs: secretRefs } : {}),
    ...(managersToRemove.size > 0 ? { removedPkgManagers: [...managersToRemove] } : {}),
  };
}
