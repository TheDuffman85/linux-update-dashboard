import type { CustomPackageManagerDefinition } from "./scripts";

export const PACKAGE_MANAGER_LABELS: Record<string, string> = {
  apt: "APT",
  dnf: "DNF",
  yum: "YUM",
  pacman: "Pacman",
  apk: "APK",
  flatpak: "Flatpak",
  snap: "Snap",
  "deb-get": "deb-get",
};

export const PACKAGE_MANAGER_ORDER = ["apt", "dnf", "yum", "pacman", "apk", "flatpak", "snap", "deb-get"];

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
