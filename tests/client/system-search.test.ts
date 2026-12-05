import { describe, expect, test, vi } from "vitest";
import { translateForLanguage } from "../../client/lib/i18n";
import { filterSystems, findSystemsByHost } from "../../client/lib/system-search";

describe("system search", () => {
  test("matches identities, OS, and displayed status badges in the active language", () => {
    const base = {
      id: 1,
      name: "Alpha",
      hostname: "alpha.local",
      port: 22,
      osName: "Debian" as string | null,
      isReachable: 1,
      hidden: 0,
      osLifecycleStatus: "supported" as const,
      osLifecycleLabel: "",
      hostKeyStatus: "verified" as const,
      proxyJumpChain: [] as Array<{ id: number; name: string }>,
      needsReboot: 0,
      packageIssueCount: 0,
    };
    const systems = [
      base,
      { ...base, id: 2, name: "Beta", hostname: "192.0.2.20", port: 2222, osName: null, isReachable: -1, hidden: 1, osLifecycleStatus: "eol" as const, hostKeyStatus: "needs_approval" as const, proxyJumpChain: [{ id: 3, name: "Gateway" }], needsReboot: 1, packageIssueCount: 1 },
      { ...base, id: 3, name: "Gamma", hostname: "gamma.local", osName: "Alpine", isReachable: 0, hostKeyStatus: "verification_disabled" as const },
    ];
    const t = (key: string, values?: Record<string, string | number>) => translateForLanguage("en", key, values);
    for (const query of ["  ALPha  ", "alpha.local", "debian", "online", "approved"]) {
      expect(filterSystems(systems, query, t).map((system) => system.id), query).toEqual([1]);
    }
    for (const query of ["192.0.2.20:2222", "offline", "hidden", "eol", "needs approval", "via Gateway", "reboot required", "pkg issue"]) {
      expect(filterSystems(systems, query, t).map((system) => system.id), query).toEqual([2]);
    }
    expect(filterSystems(systems, "verification off", t).map((system) => system.id)).toEqual([3]);
    expect(filterSystems(systems, "unknown", t).map((system) => system.id)).toEqual([3]);
    expect(filterSystems(systems, "", t)).toBe(systems);
    expect(filterSystems(systems, "  ", t)).toBe(systems);
    expect(filterSystems([...systems].reverse(), "a", t).map((system) => system.id)).toEqual([3, 2, 1]);
    expect(filterSystems(systems, "nonexistent", t)).toEqual([]);
    expect(filterSystems(systems, "Reihenfolge", t)).toEqual([]);
    const de = (key: string, values?: Record<string, string | number>) => translateForLanguage("de", key, values);
    expect(filterSystems(systems, de("pages.systemsList.hidden"), de).map((system) => system.id)).toEqual([2]);
  });

  test("searches dashboard payloads without ProxyJump or host-key status metadata", () => {
    const systems = [
      { id: 1, name: "Alpha", hostname: "alpha.local", port: 22, osName: "Debian", isReachable: 1 },
      { id: 2, name: "Beta", hostname: "192.0.2.20", port: 2222, osName: null, isReachable: -1 },
    ];
    const t = vi.fn((key: string, values?: Record<string, string | number>) => {
      expect(typeof key).toBe("string");
      return translateForLanguage("en", key, values);
    });
    expect(filterSystems(systems, "alpha", t).map((system) => system.id)).toEqual([1]);
    expect(filterSystems(systems, "192.0.2.20:2222", t).map((system) => system.id)).toEqual([2]);
    expect(filterSystems(systems, "offline", t).map((system) => system.id)).toEqual([2]);
    expect(filterSystems(systems, "debian", t).map((system) => system.id)).toEqual([1]);
    expect(filterSystems(systems, "approved", t)).toEqual([]);
    expect(filterSystems(systems, "missing", t)).toEqual([]);
    expect(filterSystems(systems, "", t)).toBe(systems);
  });

  test("finds systems for host links by exact hostname or hostname:port, not by name", () => {
    const systems = [
      { id: 1, name: "Alpha", hostname: "alpha.local", port: 22 },
      { id: 2, name: "Alpha Flatpak", hostname: "alpha.local", port: 2222 },
      { id: 3, name: "beta.local", hostname: "192.0.2.30", port: 22 },
    ];
    expect(findSystemsByHost(systems, " ALPHA.local ").map((system) => system.id)).toEqual([1, 2]);
    expect(findSystemsByHost(systems, "alpha.local:2222").map((system) => system.id)).toEqual([2]);
    expect(findSystemsByHost(systems, "192.0.2.30").map((system) => system.id)).toEqual([3]);
    expect(findSystemsByHost(systems, "alpha")).toEqual([]);
    expect(findSystemsByHost(systems, "beta.local")).toEqual([]);
    expect(findSystemsByHost(systems, "alpha.loc")).toEqual([]);
    expect(findSystemsByHost(systems, "  ")).toEqual([]);
  });
});
