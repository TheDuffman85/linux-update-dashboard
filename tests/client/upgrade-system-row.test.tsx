import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { mockUseSystem } = vi.hoisted(() => ({ mockUseSystem: vi.fn() }));

vi.mock("../../client/lib/systems", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/systems")>(), useSystem: mockUseSystem }));

import {
  countUpdatesInRun,
  getRunManagers,
  selectAllInRun,
  toggleUpdateSelection,
  UpgradeSystemRow,
  UpgradeSystemUpdates,
  type UpgradeSelection,
} from "../../client/components/dashboard/UpgradeSystemRow";
import type { System } from "../../client/lib/systems";

const update = {
  id: 1,
  systemId: 7,
  pkgManager: "apt",
  packageName: "openssl",
  currentVersion: "3.0.1",
  newVersion: "3.0.2",
  architecture: "amd64",
  repository: "bookworm-security",
  isSecurity: 1,
  isKeptBack: 0,
  cachedAt: "2026-05-18 10:00:00",
};

const all: UpgradeSelection = { isSelected: true, excluded: [] };

function renderUpdates(query: Record<string, unknown>, selection = all, fullUpgrade = false, manager: string | null = null, activeManagers = ["apt"]): string {
  mockUseSystem.mockReturnValue({ data: undefined, isError: false, isFetching: false, refetch: vi.fn(), ...query });
  return renderToStaticMarkup(
    <UpgradeSystemUpdates
      systemId={7}
      name="Agent"
      selection={selection}
      fullUpgrade={fullUpgrade}
      activeManagers={activeManagers}
      manager={manager}
      onManagerChange={vi.fn()}
      onSelectionChange={vi.fn()}
    />,
  );
}

describe("UpgradeSystemRow", () => {
  beforeEach(() => {
    mockUseSystem.mockReset();
  });

  test("does not load the updates while collapsed", () => {
    const html = renderToStaticMarkup(
      <UpgradeSystemRow
        system={{ id: 7, name: "Agent", updateCount: 2, securityCount: 1, keptBackCount: 0, updatePriority: 1 } as System}
        expanded={false}
        onToggleExpanded={vi.fn()}
        selection={all}
        updatesInRun={2}
        onSelectionChange={vi.fn()}
        canOverrideMode
        fullUpgradeEnabled
        fullUpgradeSaving={false}
        onToggleFullUpgrade={vi.fn()}
        manager={null}
      />,
    );

    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("2 updates");
    expect(html).not.toContain("<table");
    expect(mockUseSystem).not.toHaveBeenCalled();
  });

  test("lists the available updates with their versions and flags", () => {
    const html = renderUpdates({
      data: {
        updates: [
          update,
          { ...update, id: 2, packageName: "linux-image", newVersion: null, isSecurity: 0, isKeptBack: 1 },
        ],
      },
    });

    expect(mockUseSystem).toHaveBeenCalledWith(7);
    expect(html).toContain("openssl");
    expect(html).toContain("3.0.1");
    expect(html).toContain("3.0.2");
    expect(html).toContain("linux-image");
    expect(html.match(/>security</g)).toHaveLength(1);
    expect(html.match(/>kept back</g)).toHaveLength(1);
    expect(html).not.toContain("bookworm-security");
  });

  test("shows the image of a container update", () => {
    const html = renderUpdates({
      data: { updates: [{ ...update, pkgManager: "docker", packageName: "web", repository: "nginx:latest", newVersionLabel: "1.31.11" }] },
    });

    expect(html).toContain("nginx:latest");
    expect(html).toContain(">1.31.11<");
  });

  test("offers a package manager filter only when there are several managers", () => {
    const docker = { ...update, id: 2, pkgManager: "docker", packageName: "web" };
    const filtered = renderUpdates({ data: { updates: [docker, update, { ...update, id: 3, packageName: "curl" }] } });
    const buttons = [...filtered.matchAll(/<button[^>]*aria-pressed="(\w+)"[^>]*>(\w+)<span[^>]*>(\d+)</g)]
      .map(([, pressed, name, count]) => [pressed, name, count]);
    expect(buttons).toEqual([["true", "All", "3"], ["false", "apt", "2"], ["false", "docker", "1"]]);

    expect(renderUpdates({ data: { updates: [update] } })).not.toContain("Filter by package manager");
  });

  test("offers the active package managers that have no updates as well", () => {
    const html = renderUpdates({ data: { updates: [update] } }, all, false, null, ["apt", "docker"]);
    expect(html).toMatch(/>docker<span[^>]*>0</);

    const empty = renderUpdates({ data: { updates: [update] } }, all, false, "docker", ["apt", "docker"]);
    expect(empty).toContain("Filter by package manager");
    expect(empty).toContain("No updates available");
    expect(empty).not.toContain("<table");
  });

  test("lists the managers that a run can be limited to", () => {
    expect(getRunManagers(["apt", "docker", "apt"], { docker: 2 }, null)).toEqual(["apt", "docker"]);
    // Neither remaining updates nor the chosen limit may disappear from the filter.
    expect(getRunManagers(["apt"], { snap: 1 }, "docker")).toEqual(["apt", "snap", "docker"]);
  });

  test("lists only the updates of the manager that the run is limited to", () => {
    const docker = { ...update, id: 2, pkgManager: "docker", packageName: "web" };
    const html = renderUpdates({ data: { updates: [update, docker] } }, all, false, "docker");
    expect(html).toContain(">web<");
    expect(html).not.toContain("openssl");
    expect(html).toContain("Filter by package manager");
    // The limit stays visible when the last update of the manager is gone.
    expect(renderUpdates({ data: { updates: [update] } }, all, false, "docker")).toContain('aria-pressed="true"');
  });

  test("tells loading, failed and empty apart", () => {
    expect(renderUpdates({})).toContain("Loading updates…");

    const failed = renderUpdates({ isError: true });
    expect(failed).toContain("Could not load updates.");
    expect(failed).toContain("Try again");

    expect(renderUpdates({ data: { updates: [] } })).toContain("No updates available");
    // A failed background refresh keeps the updates that were loaded before.
    expect(renderUpdates({ data: { updates: [update] }, isError: true })).toContain("openssl");
  });

  test("unchecks excluded updates, and disables those the upgrade skips anyway", () => {
    const keptBack = { ...update, id: 2, packageName: "linux-image", isKeptBack: 1 };
    const boxes = (selection: UpgradeSelection, fullUpgrade = false) =>
      (renderUpdates({ data: { updates: [update, keptBack] } }, selection, fullUpgrade).match(/<input[^>]*>/g) ?? [])
        .map((tag) => `${tag.includes('checked=""') ? "on" : "off"}${tag.includes('disabled=""') ? " disabled" : ""}`);

    expect(boxes(all)).toEqual(["on", "off disabled"]);
    expect(boxes(all, true)).toEqual(["on", "on"]);
    expect(boxes({ isSelected: true, excluded: [{ pkgManager: "apt", packageName: "openssl" }] }, true)).toEqual(["off", "on"]);
    expect(boxes({ isSelected: false, excluded: [] }, true)).toEqual(["off", "off"]);
  });
});

describe("a run limited to one package manager", () => {
  const system = { updateCount: 5, updateCountsByManager: { apt: 3, docker: 2 } };
  const curl = { pkgManager: "apt", packageName: "curl" };
  const web = { pkgManager: "docker", packageName: "web" };
  const selection = { isSelected: true, excluded: [curl, web] };

  test("counts only the updates of that manager", () => {
    expect(countUpdatesInRun(system, selection, null, false)).toBe(3);
    expect(countUpdatesInRun(system, selection, "apt", false)).toBe(2);
    expect(countUpdatesInRun(system, selection, "snap", false)).toBe(0);
    expect(countUpdatesInRun(system, { ...selection, isSelected: false }, "apt", false)).toBe(0);
    expect(countUpdatesInRun(system, all, "constructor", false)).toBe(0);
  });

  test("does not subtract an update that was left out and is gone by now", () => {
    const bash = { pkgManager: "apt", packageName: "bash", isKeptBack: 0 };
    const kernel = { pkgManager: "apt", packageName: "linux", isKeptBack: 1 };
    const left = { updateCount: 1, updateCountsByManager: { apt: 1 } };
    const withoutCurl = { isSelected: true, excluded: [curl] };
    expect(countUpdatesInRun(left, withoutCurl, "apt", false, [bash])).toBe(1);
    expect(countUpdatesInRun(left, withoutCurl, null, false, [bash])).toBe(1);
    // Upgrading by name skips what is kept back, unless it is a full upgrade.
    expect(countUpdatesInRun(left, withoutCurl, "apt", false, [kernel])).toBe(0);
    expect(countUpdatesInRun(left, withoutCurl, "apt", true, [kernel])).toBe(1);
  });

  test("checking everything keeps what was left out of other managers", () => {
    expect(selectAllInRun(selection, "apt")).toEqual({ isSelected: true, excluded: [web] });
    expect(selectAllInRun(selection, null)).toEqual({ isSelected: true, excluded: [] });
  });
});

describe("toggleUpdateSelection", () => {
  const a = { pkgManager: "apt", packageName: "a", isKeptBack: 0 };
  const b = { pkgManager: "apt", packageName: "b", isKeptBack: 0 };
  const keptBack = { pkgManager: "apt", packageName: "c", isKeptBack: 1 };
  const snapA = { pkgManager: "snap", packageName: "a", isKeptBack: 0 };
  const key = ({ pkgManager, packageName }: typeof a) => ({ pkgManager, packageName });

  test("leaves out one update and takes it back in", () => {
    const without = toggleUpdateSelection([a, b, snapA], a, all, false);
    expect(without).toEqual({ isSelected: true, excluded: [key(a)] });
    expect(toggleUpdateSelection([a, b, snapA], a, without, false)).toEqual(all);
  });

  test("unchecking the last update that would be upgraded deselects the system", () => {
    const without = toggleUpdateSelection([a, b, keptBack], a, all, false);
    expect(toggleUpdateSelection([a, b, keptBack], b, without, false)).toEqual({ isSelected: false, excluded: [] });
    expect(toggleUpdateSelection([a, b, keptBack], b, without, true)).toEqual({ isSelected: true, excluded: [key(a), key(b)] });
  });

  test("checking an update of a deselected system selects only that update", () => {
    expect(toggleUpdateSelection([a, b], b, { isSelected: false, excluded: [] }, false))
      .toEqual({ isSelected: true, excluded: [key(a)] });
  });
});
