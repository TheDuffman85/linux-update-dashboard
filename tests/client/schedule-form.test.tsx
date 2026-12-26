import { describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Schedule } from "../../client/lib/schedules";

const systems = [
  { id: 1, name: "web", pkgManager: "apt", detectedPkgManagers: ["apt", "dockcheck"], disabledPkgManagers: null },
  { id: 2, name: "db", pkgManager: "dnf", detectedPkgManagers: ["dnf", "snap"], disabledPkgManagers: ["snap"] },
];

vi.mock("../../client/lib/systems", () => ({
  useSystems: () => ({ data: systems }),
  useVisibleSystems: () => ({ data: systems }),
}));
vi.mock("../../client/lib/notifications", () => ({ useNotifications: () => ({ data: [] }) }));
vi.mock("../../client/lib/scripts", () => ({ useScripts: () => ({ data: { scripts: [] } }) }));
vi.mock("../../client/lib/date-time", () => ({ useDateTime: () => ({ timeFormat: "24h", formatDateTime: () => "date" }) }));
vi.mock("../../client/context/ToastContext", () => ({ useToast: () => ({ addToast: vi.fn() }) }));

import { getSelectableManagers } from "../../client/lib/schedules";
import { ScheduleForm } from "../../client/pages/Schedules";

function renderForm(
  type: Schedule["type"],
  config: Schedule["config"],
  systemIds: number[] | null = null,
  configUnreadable = false,
) {
  const schedule = { id: 1, name: "Nightly", type, enabled: true, systemIds, config, configUnreadable } as Schedule;
  return renderToStaticMarkup(<ScheduleForm initial={schedule} onSubmit={vi.fn()} onCancel={vi.fn()} />);
}

/** The package managers offered, with whether each is checked. */
function getManagers(html: string): Record<string, boolean> {
  const group = html.split('id="schedule-package-managers"')[1] ?? "";
  return Object.fromEntries(Array.from(
    group.matchAll(/<input type="checkbox"([^>]*)\/><span>([^<]+)<\/span>/g),
    ([, attributes, name]) => [name, attributes.includes("checked")],
  ));
}

describe("package managers of an update schedule", () => {
  test("come from the systems in its scope, without disabled ones", () => {
    expect(getSelectableManagers(systems, null, [])).toEqual(["apt", "dnf", "dockcheck"]);
    expect(getSelectableManagers(systems, [1], [])).toEqual(["apt", "dockcheck"]);
    expect(getSelectableManagers(systems, [1], ["dnf", "apt"])).toEqual(["apt", "dnf", "dockcheck"]);
  });

  test("are only listed when the schedule is limited to some", () => {
    const html = renderForm("update", { cron: "0 3 * * *" });
    expect(html).toContain("All package managers");
    expect(getManagers(html)).toEqual({});
  });

  test("show the saved choice, also of one that no system has anymore", () => {
    const html = renderForm("update", { cron: "0 3 * * *", pkgManagers: ["apt", "gone"] }, [1]);
    expect(getManagers(html)).toEqual({ apt: true, dockcheck: false, gone: true });
  });

  test("cannot be chosen for other schedule types", () => {
    expect(renderForm("autoremove", { cron: "0 3 * * *" })).not.toContain("All package managers");
  });
});

describe("a schedule whose stored configuration cannot be read", () => {
  test("opens with a warning and without the stand-in time, so it cannot be saved unnoticed", () => {
    const config = { cron: "0 3 * * 0", onlyIfRequired: true };
    const intact = renderForm("reboot", config);
    expect(intact).not.toContain("damaged");
    expect(intact).toContain('<option value="0 3 * * 0" selected="">');

    const damaged = renderForm("reboot", config, null, true);
    expect(damaged).toContain("damaged");
    expect(damaged).toContain('<option value="custom" selected="">');
    expect(damaged).toMatch(/<input class="[^"]*font-mono[^"]*" placeholder="0 3 \* \* 0" value=""\/>/);
    expect(damaged).not.toContain("Next runs");
  });
});
