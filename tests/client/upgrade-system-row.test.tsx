import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { mockUseSystem } = vi.hoisted(() => ({ mockUseSystem: vi.fn() }));

vi.mock("../../client/lib/systems", () => ({ useSystem: mockUseSystem }));

import {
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

function renderUpdates(query: Record<string, unknown>, selection = all, fullUpgrade = false): string {
  mockUseSystem.mockReturnValue({ data: undefined, isError: false, isFetching: false, refetch: vi.fn(), ...query });
  return renderToStaticMarkup(
    <UpgradeSystemUpdates
      systemId={7}
      name="Agent"
      selection={selection}
      fullUpgrade={fullUpgrade}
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
        onSelectionChange={vi.fn()}
        canOverrideMode
        fullUpgradeEnabled
        fullUpgradeSaving={false}
        onToggleFullUpgrade={vi.fn()}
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
      data: { updates: [{ ...update, pkgManager: "docker", packageName: "web", repository: "nginx:latest" }] },
    });

    expect(html).toContain("nginx:latest");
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
