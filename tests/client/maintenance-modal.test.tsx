import { describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import type { System } from "../../client/lib/systems";

vi.mock("../../client/components/Modal", () => ({
  Modal: ({ title, children }: { title: string; children: ReactNode }) => <div><h2>{title}</h2>{children}</div>,
}));

import { getInitialMaintenanceSelection, isSelectedForMaintenance, MaintenanceModal } from "../../client/components/dashboard/MaintenanceModal";

const systems = [
  { id: 1, name: "web-1", needsReboot: 1, excludeFromUpgradeAll: 0, autoremoveSupport: { supportedManagers: ["apt", "flatpak"], skippedManagers: [] } },
  { id: 2, name: "web-2", needsReboot: 0, excludeFromUpgradeAll: 0, autoremoveSupport: { supportedManagers: ["apt"], skippedManagers: [] } },
  { id: 3, name: "db-1", needsReboot: 1, excludeFromUpgradeAll: 1, autoremoveSupport: { supportedManagers: ["apt"], skippedManagers: [] } },
] as unknown as System[];

const groups = [
  { key: "1", id: 1, name: "Databases", updatePriority: 1, systems: [systems[2]] },
  { key: "ungrouped", id: null, name: "Ungrouped", updatePriority: 5, systems: [systems[0], { ...systems[1], updatePriority: 7 }] },
];

const render = (props: Partial<Parameters<typeof MaintenanceModal>[0]> = {}) =>
  renderToStaticMarkup(
    <MaintenanceModal kind="reboot" groupName={null} groups={groups} onClose={vi.fn()} onConfirm={vi.fn()} {...props} />,
  );

describe("MaintenanceModal", () => {
  test.each(["reboot", "autoremove"] as const)("preselects all systems for %s, except manual ones", (kind) => {
    const html = render({ kind });
    const isChecked = (name: string) =>
      html.split("<li").map((row) => row.split("</li>")[0]).find((row) => row.includes(`>${name}<`))!.includes('checked=""');
    expect(systems.filter((system) => isChecked(system.name)).map((system) => system.name)).toEqual(["web-1", "web-2"]);
  });

  test("does not count another machine that takes the place of a checked system", () => {
    const system = { id: 1, connectionKey: "web-1", excludeFromUpgradeAll: 0 };
    const selection = getInitialMaintenanceSelection([system]);
    expect(isSelectedForMaintenance(system, selection)).toBe(true);
    expect(isSelectedForMaintenance({ ...system, connectionKey: "replacement" }, selection)).toBe(false);
    // Nothing gets checked by itself while the dialog is open.
    expect(isSelectedForMaintenance({ id: 2, connectionKey: "web-2" }, selection)).toBe(false);
  });

  test("names the group", () => {
    const html = render({ groupName: "Web" });
    expect(html).toContain("Reboot group: Web");
    expect(html).toContain(">Reboot</button>");
    expect(html).toContain("Reboot required");
  });

  test("lists the groups with the priorities that a reboot follows", () => {
    const html = render();
    expect(html.indexOf("Databases")).toBeLessThan(html.indexOf("Ungrouped"));
    expect(html).toContain('aria-label="Select all systems in Databases"');
    expect(html).toContain('title="Lower numbers reboot first. Groups with the same priority reboot in parallel."');
    expect(html).toContain("Priority: 5");
    expect(html).toContain("Priority: 7");
  });

  test("shows the package managers that autoremove covers, but no priorities", () => {
    const html = render({ kind: "autoremove" });
    expect(html).toContain("Databases");
    expect(html).not.toContain("Priority");
    expect(html).toContain(">Autoremove</button>");
    expect(html).toContain("flatpak");
  });

  test("cannot be confirmed without a system", () => {
    const html = render({ groups: [] });
    expect(html).toContain("No system is available for this right now.");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Reboot</);
  });
});
