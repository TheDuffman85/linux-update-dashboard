import type { System } from "./systems";

/** Whether some of the systems default to a full upgrade, all of them, or none. */
export type FullUpgradeState = boolean | "mixed";

type ManagedSystem = Pick<System, "pkgManager" | "detectedPkgManagers" | "disabledPkgManagers">;
type UpgradeModeSystem = ManagedSystem & Pick<System, "pkgManagerConfigs">;

function parseManagerList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

function parseConfigObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function getConfigEntry(configs: Record<string, unknown>, manager: string): Record<string, unknown> {
  const entry = configs[manager];
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? entry as Record<string, unknown>
    : {};
}

/** The package managers found on a system that are not turned off. */
export function getActiveManagers(system: ManagedSystem): string[] {
  const detectedManagers = parseManagerList(system.detectedPkgManagers);
  const disabledManagers = parseManagerList(system.disabledPkgManagers);
  const detected = detectedManagers.length
    ? detectedManagers
    : system.pkgManager
      ? [system.pkgManager]
      : [];
  const disabled = new Set(disabledManagers);
  return detected.filter((manager) => !disabled.has(manager));
}

/** Whether a system has a default upgrade mode to change, which only APT and DNF do. */
/** Whether a full upgrade can be chosen for an upgrade, limited to one package manager or not. */
export function supportsDefaultUpgradeModeOverride(system: UpgradeModeSystem, manager: string | null = null): boolean {
  const managers = getActiveManagers(system).filter((name) => manager === null || name === manager);
  return managers.includes("apt") || managers.includes("dnf");
}

export function isDefaultFullUpgradeEnabled(system: UpgradeModeSystem): boolean {
  const managers = getActiveManagers(system);
  const configs = parseConfigObject(system.pkgManagerConfigs);
  return (
    managers.includes("apt") &&
    getConfigEntry(configs, "apt").defaultUpgradeMode === "full-upgrade"
  ) || (
    managers.includes("dnf") &&
    getConfigEntry(configs, "dnf").defaultUpgradeMode === "distro-sync"
  );
}

export function getFullUpgradeState(systemIds: number[], selections: Record<number, boolean>): FullUpgradeState {
  const enabled = systemIds.filter((id) => selections[id]).length;
  if (enabled === 0) return false;
  return enabled === systemIds.length ? true : "mixed";
}
