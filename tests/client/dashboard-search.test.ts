import { describe, expect, test } from "vitest";
import {
  dashboardSearchFiltersRunning,
  dashboardSearchIncludesHidden,
  filterDashboardSystems,
  filterSystemsByStatus,
  isDashboardStatusFilterActive,
  type RunningSelection,
  updateRunningSelection,
  parseDashboardSearch,
  quoteDashboardSearchText,
  toggleDashboardStatusFilter,
} from "../../client/lib/dashboard-search";

type TestSystem = Parameters<typeof filterSystemsByStatus>[0][number] & { id: number };

const system = (id: number, overrides: Partial<TestSystem> = {}): TestSystem => ({
  id,
  updateCount: 0,
  isReachable: 1,
  needsReboot: 0,
  osLifecycleStatus: "supported",
  lastCheck: null,
  ...overrides,
});

const ids = (systems: TestSystem[]) => systems.map((s) => s.id);

describe("dashboard status search", () => {
  test("separates known filter tokens from free text", () => {
    expect(parseDashboardSearch("  web  IS:Updates -is:reboot is:bogus prod ")).toEqual({
      filters: [
        { filter: "updates", negated: false },
        { filter: "reboot", negated: true },
      ],
      hosts: [],
      text: "web is:bogus prod",
    });
    expect(parseDashboardSearch("Host:web1.example.com:2222 is:hidden db")).toEqual({
      filters: [{ filter: "hidden", negated: false }],
      hosts: ["web1.example.com:2222"],
      text: "db",
    });
    expect(parseDashboardSearch("host:").text).toBe("host:");
    expect(parseDashboardSearch("is:offline is:outdated").filters.map((f) => f.filter))
      .toEqual(["unreachable", "updates"]);
  });

  test("reads a term in double quotes as text", () => {
    expect(parseDashboardSearch('"host:prod" "is:updates" -is:reboot "" db')).toEqual({
      filters: [{ filter: "reboot", negated: true }],
      hosts: [],
      text: 'host:prod is:updates "" db',
    });
  });

  test("quotes the terms that would not be read as text", () => {
    expect(quoteDashboardSearchText("  host:prod   web is:updates -is:reboot is:bogus \"x\" \"\" ")).toBe(
      '"host:prod" web "is:updates" "-is:reboot" is:bogus ""x"" ""',
    );
    for (const text of ["host:prod", "is:updates web", '"quoted"', '"""']) {
      expect(parseDashboardSearch(quoteDashboardSearchText(text))).toEqual({ filters: [], hosts: [], text });
    }
    expect(toggleDashboardStatusFilter('"host:prod" web', "updates")).toBe('is:updates "host:prod" web');
  });

  test("keeps names of inherited object properties as text", () => {
    expect(parseDashboardSearch("is:constructor -is:valueof is:tostring")).toEqual({
      filters: [],
      hosts: [],
      text: "is:constructor -is:valueof is:tostring",
    });
    expect(() => filterSystemsByStatus([system(1)], parseDashboardSearch("is:constructor").filters))
      .not.toThrow();
  });

  test("filters with the same rules as the dashboard stats", () => {
    const systems = [
      system(1),
      system(2, { updateCount: 3 }),
      system(3, { updateCount: 3, lastCheck: { status: "failed", error: "x", startedAt: "", completedAt: null } }),
      system(4, { isReachable: -1 }),
      system(5, { needsReboot: 1 }),
      system(6, { osLifecycleStatus: "eol" }),
      system(7, { isReachable: 0 }),
      system(8, { osLifecycleStatus: "support_ended" }),
    ];
    const run = (search: string) => ids(filterSystemsByStatus(systems, parseDashboardSearch(search).filters));

    expect(run("is:uptodate")).toEqual([1, 5, 8]);
    expect(run("is:updates")).toEqual([2]);
    expect(run("is:issues")).toEqual([3]);
    expect(run("is:unreachable")).toEqual([4]);
    expect(run("is:reboot")).toEqual([5]);
    expect(run("is:os-warning")).toEqual([6, 8]);
    expect(run("is:uptodate is:os-warning")).toEqual([8]);
    expect(run("is:updates is:issues")).toEqual([]);
    expect(run("-is:uptodate -is:unreachable")).toEqual([2, 3, 6, 7]);
    expect(run("")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("filters host key and package manager problems, which have no card", () => {
    const systems = [
      system(1, { hostKeyStatus: "verified", packageIssueCount: 0 }),
      system(2, { hostKeyStatus: "needs_approval" }),
      system(3, { hostKeyStatus: "verification_disabled" }),
      system(4, { hostKeyStatus: "verified", packageIssueCount: 2 }),
      system(5),
    ];
    const run = (search: string) => ids(filterSystemsByStatus(systems, parseDashboardSearch(search).filters));

    expect(run("is:hostkey")).toEqual([2, 3]);
    expect(run("is:host-key")).toEqual([2, 3]);
    expect(run("is:pkg-issue")).toEqual([4]);
    expect(run("is:package-issues")).toEqual([4]);
    expect(run("-is:hostkey -is:pkg-issue")).toEqual([1, 5]);
    // They look for problems, so they leave hidden systems out like the card filters do.
    expect(dashboardSearchIncludesHidden("is:hostkey")).toBe(false);
  });

  test("filters systems with a running or queued operation", () => {
    const systems = [
      system(1),
      system(2, { activeOperation: { type: "upgrade_all", startedAt: "" } }),
      system(3, { activeOperation: { type: "upgrade_all", startedAt: "", phase: "queued" } }),
      system(4, { activeOperation: { type: "check", startedAt: "" } }),
      system(5, { activeOperation: null }),
    ];
    const run = (search: string) => ids(filterSystemsByStatus(systems, parseDashboardSearch(search).filters));

    expect(run("is:running")).toEqual([2, 3, 4]);
    expect(run("is:active")).toEqual([2, 3, 4]);
    expect(run("-is:running")).toEqual([1, 5]);
    expect(dashboardSearchIncludesHidden("is:running")).toBe(false);
    expect(dashboardSearchFiltersRunning("web is:running")).toBe(true);
    expect(dashboardSearchFiltersRunning("-is:running")).toBe(false);
    expect(dashboardSearchFiltersRunning("running")).toBe(false);
  });

  test("keeps listing systems whose operation ended under is:running only", () => {
    const systems = [
      system(1),
      system(2, { activeOperation: { type: "upgrade_all", startedAt: "" } }),
      system(3, { needsReboot: 1 }),
    ];
    const keptRunningIds = new Set([3]);
    const run = (search: string) =>
      ids(filterSystemsByStatus(systems, parseDashboardSearch(search).filters, { mode: "live", ids: keptRunningIds }));

    expect(run("is:running")).toEqual([2, 3]);
    expect(run("is:running is:reboot")).toEqual([3]);
    expect(run("-is:running")).toEqual([1, 3]);
    expect(run("is:reboot")).toEqual([3]);
  });

  test("adds running systems to the kept ones while is:running is on and forgets them when it is removed", () => {
    const empty: RunningSelection = { mode: "live", ids: new Set() };
    const kept = updateRunningSelection(empty, { filtering: true, wasFiltering: false, runningIds: [1, 2] });
    expect([...kept.ids]).toEqual([1, 2]);
    const more = updateRunningSelection(kept, { filtering: true, wasFiltering: true, runningIds: [2, 3] });
    expect([...more.ids]).toEqual([1, 2, 3]);
    expect(updateRunningSelection(more, { filtering: true, wasFiltering: true, runningIds: [3] })).toBe(more);
    expect(updateRunningSelection(more, { filtering: false, wasFiltering: true, runningIds: [3] })).toEqual(empty);
  });

  test("a batch keeps its submitted systems through a refresh until the running filter is cleared", () => {
    const batch: RunningSelection = { mode: "batch", ids: new Set([1]) };
    const systems = [system(1), system(2, { activeOperation: { type: "check", startedAt: "" } })];
    const filters = parseDashboardSearch("is:running").filters;
    // The selection can be seeded before the search change takes effect.
    expect(updateRunningSelection(batch, { filtering: false, wasFiltering: false, runningIds: [] })).toBe(batch);
    const duringRefresh = updateRunningSelection(batch, { filtering: true, wasFiltering: true, runningIds: [2] });
    expect(ids(filterSystemsByStatus(systems, filters, duringRefresh))).toEqual([1]);
    const afterRefresh = updateRunningSelection(duringRefresh, { filtering: true, wasFiltering: true, runningIds: [] });
    expect(ids(filterSystemsByStatus([system(1), system(2)], filters, afterRefresh))).toEqual([1]);

    const cleared = updateRunningSelection(afterRefresh, { filtering: false, wasFiltering: true, runningIds: [2] });
    expect(ids(filterSystemsByStatus(systems, [], cleared))).toEqual([1, 2]);
    expect(ids(filterSystemsByStatus(systems, filters, cleared))).toEqual([2]);
  });

  test("toggles a single card filter while keeping free text", () => {
    expect(toggleDashboardStatusFilter("", "updates")).toBe("is:updates");
    expect(toggleDashboardStatusFilter("web", "updates")).toBe("is:updates web");
    expect(toggleDashboardStatusFilter("is:updates web", "updates")).toBe("web");
    expect(toggleDashboardStatusFilter("is:reboot web", "updates")).toBe("is:updates web");
    expect(toggleDashboardStatusFilter("is:outdated", "updates")).toBe("");
    expect(toggleDashboardStatusFilter("-is:updates web", "updates")).toBe("is:updates web");
    expect(toggleDashboardStatusFilter("is:reboot is:issues web", null)).toBe("web");
  });

  test("marks a card active only when it is the sole positive filter", () => {
    expect(isDashboardStatusFilterActive("is:updates web", "updates")).toBe(true);
    expect(isDashboardStatusFilterActive("-is:updates", "updates")).toBe(false);
    expect(isDashboardStatusFilterActive("is:updates is:reboot", "updates")).toBe(false);
  });

  test("finds hidden systems only for text, host and is:hidden searches", () => {
    expect(dashboardSearchIncludesHidden("")).toBe(false);
    expect(dashboardSearchIncludesHidden("is:updates")).toBe(false);
    expect(dashboardSearchIncludesHidden("-is:hidden")).toBe(false);
    expect(dashboardSearchIncludesHidden("is:hidden")).toBe(true);
    expect(dashboardSearchIncludesHidden("web")).toBe(true);
    expect(dashboardSearchIncludesHidden("host:web1")).toBe(true);
  });

  test("applies status, host and text parts of a search together", () => {
    const t = (key: string) => key;
    const searchable = (id: number, name: string, hostname: string, overrides: Partial<TestSystem> = {}) => ({
      ...system(id, overrides),
      name,
      hostname,
      port: id === 3 ? 2222 : 22,
      osName: "Debian",
    });
    const systems = [
      searchable(1, "web", "web1.example.com"),
      searchable(2, "db", "db.example.com", { hidden: 1 }),
      searchable(3, "web-alt", "WEB1.example.com", { updateCount: 2 }),
    ];

    expect(ids(filterDashboardSystems(systems, "host:web1.example.com", t))).toEqual([1, 3]);
    expect(ids(filterDashboardSystems(systems, "host:web1.example.com:2222", t))).toEqual([3]);
    expect(ids(filterDashboardSystems(systems, "host:web1.example.com host:db.example.com", t))).toEqual([1, 2, 3]);
    expect(ids(filterDashboardSystems(systems, "host:web1.example.com is:updates", t))).toEqual([3]);
    expect(ids(filterDashboardSystems(systems, "is:hidden", t))).toEqual([2]);
    expect(ids(filterDashboardSystems(systems, "alt", t))).toEqual([3]);
  });

  test("keeps host terms when a card filter is toggled", () => {
    expect(toggleDashboardStatusFilter("host:web1 db", "updates")).toBe("is:updates host:web1 db");
    expect(toggleDashboardStatusFilter("is:updates host:web1", "updates")).toBe("host:web1");
  });
});
