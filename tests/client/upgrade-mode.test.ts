import { describe, expect, test } from "vitest";
import {
  getFullUpgradeState,
  isDefaultFullUpgradeEnabled,
  supportsDefaultUpgradeModeOverride,
} from "../../client/lib/upgrade-mode";
import type { System } from "../../client/lib/systems";

const system = (values: Record<string, unknown>) => values as unknown as System;

describe("default upgrade mode", () => {
  test("is offered only while APT or DNF is enabled", () => {
    expect(supportsDefaultUpgradeModeOverride(system({ detectedPkgManagers: ["flatpak", "dnf"] }))).toBe(true);
    expect(supportsDefaultUpgradeModeOverride(system({ detectedPkgManagers: ["pacman"] }))).toBe(false);
    expect(supportsDefaultUpgradeModeOverride(system({
      detectedPkgManagers: ["apt", "flatpak"],
      disabledPkgManagers: ["apt"],
    }))).toBe(false);
  });

  test("is read from the dashboard's JSON string and the system page's object alike", () => {
    const pkgManagerConfigs = { apt: { defaultUpgradeMode: "full-upgrade" } };
    for (const configs of [pkgManagerConfigs, JSON.stringify(pkgManagerConfigs)]) {
      expect(isDefaultFullUpgradeEnabled(system({ pkgManager: "apt", pkgManagerConfigs: configs }))).toBe(true);
      expect(isDefaultFullUpgradeEnabled(system({ pkgManager: "dnf", pkgManagerConfigs: configs }))).toBe(false);
    }
  });

  test("is summed up for several systems", () => {
    expect(getFullUpgradeState([], {})).toBe(false);
    expect(getFullUpgradeState([1, 2], { 3: true })).toBe(false);
    expect(getFullUpgradeState([1, 2], { 1: true })).toBe("mixed");
    expect(getFullUpgradeState([1, 2], { 1: true, 2: true, 3: false })).toBe(true);
  });
});
