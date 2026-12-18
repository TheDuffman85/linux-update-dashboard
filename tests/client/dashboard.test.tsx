import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { ReactNode } from "react";

const {
  mockUseDashboardStats,
  mockUseDashboardSystems,
  mockUseDashboardLinkLookup,
  mockUseRefreshCache,
  mockUseUpgradeAllBatch,
  mockUseTrackedUpgradeBatch,
  mockUseDashboardGroups,
  mockUseCreateDashboardGroup,
  mockUseUpdateDashboardGroup,
  mockUseUpdateDashboardGroupPriority,
  mockUseUpdateSystemPriority,
  mockUseDeleteDashboardGroup,
  mockUseReorderDashboardGroups,
  mockUseUpdateSystemDashboardGroups,
  mockUseUpdateSystemUpgradeAllExclusion,
  mockUseUpdateSystemUpgradeMode,
  mockUseToast,
  mockUseUpgrade,
  mockUseAuth,
} = vi.hoisted(() => ({
  mockUseDashboardStats: vi.fn(),
  mockUseDashboardSystems: vi.fn(),
  mockUseDashboardLinkLookup: vi.fn(),
  mockUseRefreshCache: vi.fn(),
  mockUseUpgradeAllBatch: vi.fn(),
  mockUseTrackedUpgradeBatch: vi.fn(),
  mockUseDashboardGroups: vi.fn(),
  mockUseCreateDashboardGroup: vi.fn(),
  mockUseUpdateDashboardGroup: vi.fn(),
  mockUseUpdateDashboardGroupPriority: vi.fn(),
  mockUseUpdateSystemPriority: vi.fn(),
  mockUseDeleteDashboardGroup: vi.fn(),
  mockUseReorderDashboardGroups: vi.fn(),
  mockUseUpdateSystemDashboardGroups: vi.fn(),
  mockUseUpdateSystemUpgradeAllExclusion: vi.fn(),
  mockUseUpdateSystemUpgradeMode: vi.fn(),
  mockUseToast: vi.fn(),
  mockUseUpgrade: vi.fn(),
  mockUseAuth: vi.fn(),
}));

vi.mock("../../client/lib/dashboard", () => ({
  useDashboardStats: mockUseDashboardStats,
  useDashboardSystems: mockUseDashboardSystems,
  useDashboardLinkLookup: mockUseDashboardLinkLookup,
}));

vi.mock("../../client/lib/updates", () => ({
  useCheckUpdates: () => ({ mutateAsync: vi.fn() }),
  useRefreshCache: mockUseRefreshCache,
  useUpgradeAllBatch: mockUseUpgradeAllBatch,
  useTrackedUpgradeBatch: mockUseTrackedUpgradeBatch,
}));

vi.mock("../../client/lib/systems", () => ({
  useDashboardGroups: mockUseDashboardGroups,
  useCreateDashboardGroup: mockUseCreateDashboardGroup,
  useUpdateDashboardGroup: mockUseUpdateDashboardGroup,
  useUpdateDashboardGroupPriority: mockUseUpdateDashboardGroupPriority,
  useUpdateSystemPriority: mockUseUpdateSystemPriority,
  useDeleteDashboardGroup: mockUseDeleteDashboardGroup,
  useReorderDashboardGroups: mockUseReorderDashboardGroups,
  useUpdateSystemDashboardGroups: mockUseUpdateSystemDashboardGroups,
  useUpdateSystemUpgradeAllExclusion: mockUseUpdateSystemUpgradeAllExclusion,
  useUpdateSystemUpgradeMode: mockUseUpdateSystemUpgradeMode,
  useRunGroupPostUpgradeScript: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
  useDismissGroupPostUpgradePending: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateDashboardGroupScripts: () => ({ mutate: vi.fn(), isPending: false }),
  useSystems: () => ({ data: [] }),
  useFetchSystem: () => vi.fn(),
  useRebootSystem: () => ({ mutateAsync: vi.fn() }),
  useCreateSystem: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateSystem: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateSystemPackageManagers: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateSystemScriptOverrides: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteSystem: () => ({ mutate: vi.fn(), isPending: false }),
  useSudoersPreview: () => ({ data: undefined, isLoading: false }),
}));

vi.mock("../../client/lib/settings", () => ({
  useSettings: () => ({ data: undefined }),
}));

vi.mock("../../client/context/ToastContext", () => ({
  useToast: mockUseToast,
}));

vi.mock("../../client/context/UpgradeContext", () => ({
  useUpgrade: mockUseUpgrade,
}));

vi.mock("../../client/context/AuthContext", () => ({
  useAuth: mockUseAuth,
}));

vi.mock("../../client/components/Layout", () => ({
  Layout: ({
    title,
    actions,
    children,
  }: {
    title: ReactNode;
    actions?: ReactNode;
    children: ReactNode;
  }) => (
    <div>
      <div>{title}</div>
      <div>{actions}</div>
      <main>{children}</main>
    </div>
  ),
}));

import Dashboard, {
  canToggleUpgradePreset,
  compareUpgradeModalGroups,
  compareUpgradeModalSystems,
  getFullUpgradeSelectionState,
  getInitialFullUpgradeSelections,
  getPreselectedUpgradeIds,
  getDashboardUpgradeToast,
  getGroupActionCandidates,
  getGroupSelectionState,
  isPreselectedForUpgradeAll,
  isSystemInUpgradeScope,
  isUpgradeAllSubmitDisabled,
  isUpgradePresetSelected,
  runGroupMaintenanceTargets,
  selectDashboardSystems,
  setFullUpgradeSelectionForSystems,
  GroupRebootConfirmDialog,
  UpgradeModalGroupHeading,
} from "../../client/pages/Dashboard";
import {
  compareSystemsByName,
  DashboardSystemGroups,
  MaintenanceActions,
} from "../../client/components/dashboard/DashboardSystemGroups";
import * as menuButton from "../../client/hooks/useMenuButton";
import type { System } from "../../client/lib/systems";

function getOpeningButtonTag(html: string, text: string): string {
  const textIndex = html.indexOf(text);
  expect(textIndex).toBeGreaterThan(-1);
  const buttonIndex = html.lastIndexOf("<button", textIndex);
  expect(buttonIndex).toBeGreaterThan(-1);
  const buttonEnd = html.indexOf(">", buttonIndex);
  expect(buttonEnd).toBeGreaterThan(-1);
  return html.slice(buttonIndex, buttonEnd + 1);
}

function hasDisabledAttribute(tag: string): boolean {
  return /\sdisabled(?:=|\s|>)/.test(tag);
}

describe("Dashboard", () => {
  beforeEach(() => {
    mockUseAuth.mockReturnValue({ isReadOnly: false });
    mockUseDashboardLinkLookup.mockReturnValue({ lookup: null, retry: vi.fn() });
    mockUseDashboardStats.mockReturnValue({
      data: {
        total: 1,
        upToDate: 0,
        needsUpdates: 1,
        unreachable: 0,
        checkIssues: 0,
        totalUpdates: 7,
        needsReboot: 0,
        lifecycleWarnings: 0,
      },
    });
    mockUseDashboardSystems.mockReturnValue({
      data: [
        {
          id: 1,
          name: "Alpha",
          hostname: "alpha.local",
          port: 22,
          osName: "Debian",
          isReachable: 1,
          updateCount: 7,
          securityCount: 2,
          keptBackCount: 0,
          cacheAge: null,
          cacheTimestamp: null,
          isStale: false,
          lastCheck: null,
          activeOperation: null,
          excludeFromUpgradeAll: 0,
          dashboardGroupId: null,
          dashboardOrder: 1,
          pkgManager: "apt",
          detectedPkgManagers: ["apt"],
          disabledPkgManagers: [],
          pkgManagerConfigs: null,
          supportsFullUpgrade: true,
        },
      ],
      dataUpdatedAt: Date.now(),
    });
    mockUseRefreshCache.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mockUseTrackedUpgradeBatch.mockReturnValue({ batchId: null, progress: {}, dismiss: vi.fn() });
    mockUseUpgradeAllBatch.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
    });
    mockUseDashboardGroups.mockReturnValue({
      data: {
        groups: [],
        ungroupedSortOrder: 1_000_000,
        ungroupedUpdatePriority: 99,
      },
    });
    mockUseCreateDashboardGroup.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
      isPending: false,
    });
    mockUseUpdateDashboardGroup.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
      isPending: false,
    });
    mockUseUpdateDashboardGroupPriority.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
      isPending: false,
    });
    mockUseUpdateSystemPriority.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
      isPending: false,
    });
    mockUseDeleteDashboardGroup.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
      isPending: false,
    });
    mockUseReorderDashboardGroups.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
      isPending: false,
    });
    mockUseUpdateSystemDashboardGroups.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
      isPending: false,
    });
    mockUseUpdateSystemUpgradeAllExclusion.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: vi.fn(),
      isPending: false,
    });
    mockUseUpdateSystemUpgradeMode.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      variables: undefined,
    });
    mockUseToast.mockReturnValue({ addToast: vi.fn() });
    mockUseUpgrade.mockReturnValue({
      upgradeAll: vi.fn(),
      isUpgrading: () => false,
      removeUpgrading: vi.fn(),
      upgradingSystems: new Map(),
      upgradingCount: 0,
    });
  });

  test("does not show the total update count on the Upgrade All dashboard button", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("Upgrade All");
    expect(html).not.toContain("Upgrade All (7)");
  });

  test("offers full upgrade beside Upgrade All only when a supported system has updates", () => {
    vi.spyOn(menuButton, "useMenuButton").mockReturnValue({
      open: true,
      setOpen: vi.fn(),
      containerRef: { current: null },
      triggerRef: { current: null },
      listRef: { current: null },
      closeAndFocusTrigger: vi.fn(),
      handleMenuKeyDown: vi.fn(),
      handleTriggerKeyDown: vi.fn(),
    });
    const render = () => renderToStaticMarkup(<MemoryRouter><Dashboard /></MemoryRouter>);
    expect(render()).toContain('role="menuitem" tabindex="-1" aria-label="Use full upgrade where supported"');

    const current = mockUseDashboardSystems();
    mockUseDashboardSystems.mockReturnValue({
      ...current,
      data: current.data.map((system: System) => ({
        ...system,
        pkgManager: "pacman",
        detectedPkgManagers: ["pacman"],
      })),
    });
    expect(render()).not.toContain('aria-label="Use full upgrade where supported"');
  });

  test("hides upgrade, refresh, and edit controls for read-only users", () => {
    mockUseAuth.mockReturnValue({ isReadOnly: true });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("Alpha");
    expect(html).not.toContain("Upgrade All");
    expect(html).not.toContain("Refresh All");
    expect(html).not.toContain("Edit mode");
  });

  test("distinguishes loading and failed requests from an empty fleet", () => {
    const render = () => renderToStaticMarkup(<MemoryRouter><Dashboard /></MemoryRouter>);
    mockUseDashboardSystems.mockReturnValue({ isLoading: true });
    const pending = render();
    expect(pending).toContain("Loading systems…");
    expect(pending).not.toContain("No systems configured yet");

    mockUseDashboardSystems.mockReturnValue({ isError: true });
    const failed = render();
    expect(failed).toContain("Could not load systems.");
    expect(failed).toContain("Try again");
    expect(failed).not.toContain("No systems configured yet");
  });

  test("opens the add system form from the empty dashboard instead of linking away", () => {
    mockUseDashboardSystems.mockReturnValue({ ...mockUseDashboardSystems(), data: [] });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("No systems configured yet");
    expect(getOpeningButtonTag(html, "Add System")).toContain('type="button"');
    expect(html).not.toContain('href="/systems"');
  });

  test("offers adding systems always and editing them in edit mode, never to read-only users", () => {
    const systems = mockUseDashboardSystems().data as System[];
    const render = (editMode: boolean, canEdit = true, loadingSystemId: number | null = null) => renderToStaticMarkup(
      <DashboardSystemGroups
        systems={systems}
        groups={[]}
        ungroupedSortOrder={0}
        ungroupedUpdatePriority={99}
        editMode={editMode}
        canEdit={canEdit}
        onToggleEditMode={vi.fn()}
        onCreateGroup={vi.fn()}
        onAddSystem={canEdit ? vi.fn() : undefined}
        onSystemAction={canEdit ? vi.fn() : undefined}
        loadingSystemId={loadingSystemId}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
        saveGroupOrder={vi.fn()}
        saveGroupUpdatePriority={vi.fn()}
        saveSystemUpdatePriority={vi.fn()}
        saveSystemUpgradeAllExclusion={vi.fn()}
        saveSystemPlacements={vi.fn()}
        onError={vi.fn()}
        renderSystem={(system) => <span>{system.name}</span>}
      />,
    );

    const editing = render(true);
    expect(editing).toContain("Add System");
    expect(editing).toContain('aria-label="Add system to Ungrouped"');
    expect(editing).toContain('aria-label="Edit system Alpha"');
    // The card has the system page's split button: edit plus a menu with the other actions.
    expect(editing).toContain('aria-label="More actions for Alpha"');
    expect(editing).toContain('aria-haspopup="menu"');
    expect(hasDisabledAttribute(getOpeningButtonTag(render(true, true, 1), 'aria-label="More actions for Alpha"'))).toBe(true);
    expect(render(true, true, 1)).toMatch(/aria-label="Edit system Alpha"[^>]*>\s*<span class="spinner/);
    expect(hasDisabledAttribute(getOpeningButtonTag(render(true, true, 1), 'aria-label="Edit system Alpha"'))).toBe(true);

    // Adding a system is not a layout change, so the button is there outside Edit mode too.
    const viewing = render(false);
    expect(viewing).toContain("Add System");
    expect(getOpeningButtonTag(viewing, "Add System")).toContain('type="button"');
    expect(viewing).not.toContain("Add system to");
    expect(viewing).not.toContain("Edit system Alpha");
    expect(viewing).not.toContain("More actions for Alpha");

    const readOnly = render(true, false);
    expect(readOnly).not.toContain("Add System");
    expect(readOnly).not.toContain("Add system to");
    expect(readOnly).not.toContain("Edit system Alpha");
  });

  test.each([
    ["has updates", { updateCount: 0 }],
    ["with updates can be changed", { updateCount: 7, readOnly: 1 }],
  ])("disables the Upgrade All launcher when no system %s", (_, overrides) => {
    const current = mockUseDashboardSystems();
    mockUseDashboardSystems.mockReturnValue({
      ...current,
      data: current.data.map((system: System) => ({ ...system, ...overrides })),
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(hasDisabledAttribute(getOpeningButtonTag(html, "Upgrade All"))).toBe(
      true,
    );
  });

  test("renders dashboard totals and status filters", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("Total Systems");
    expect(html).toContain("Total Updates");
    expect(html).toContain("Need Updates");
    expect(html).toContain('aria-label="Search systems"');
    expect(html.indexOf("data-dashboard-edit-toolbar")).toBeLessThan(html.indexOf('aria-label="Search systems"'));
    expect(html.indexOf('aria-label="Search systems"')).toBeLessThan(html.indexOf("Edit mode"));
    expect(html).not.toContain("Showing 1 of 1 systems");
    expect(getOpeningButtonTag(html, "Need Updates")).toContain('aria-pressed="false"');
    expect(html).toContain('placeholder="Search systems or filter, e.g. is:updates"');
    expect(html).not.toMatch(/<button[^>]*>(?:(?!<\/button>).)*Total Updates/);
  });

  test("defaults to rows and restores the grid preference for read-only users too", () => {
    mockUseAuth.mockReturnValue({ isReadOnly: true });
    const render = () => renderToStaticMarkup(<MemoryRouter><Dashboard /></MemoryRouter>);
    const list = render();
    expect(list).toContain('class="systems-list"');
    expect(getOpeningButtonTag(list, "List view")).toContain('aria-pressed="true"');

    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => key === "ludash.dashboard.grid-view" ? "true" : null },
    });
    try {
      const grid = render();
      expect(grid).toContain('class="systems-grid"');
      expect(getOpeningButtonTag(grid, "Grid view")).toContain('aria-pressed="true"');
      expect(grid).toContain('href="/systems/1#activity"');
      expect(grid).not.toContain("Edit mode");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("keeps a selected optional filter available even after its count drops to zero", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/dashboard?search=is%3Areboot"]}><Dashboard /></MemoryRouter>,
    );
    expect(getOpeningButtonTag(html, "Needs Reboot")).toContain('aria-pressed="true"');
    expect(getOpeningButtonTag(html, "Total Systems")).toContain('type="button"');
  });

  test("links system cards directly to the detail page sections", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain('href="/systems/1"');
    expect(html).toContain('href="/systems/1#available-updates"');
    expect(html).toContain('href="/systems/1#installed-packages"');
    expect(html).toContain('href="/systems/1#activity"');
    expect(html).toContain('aria-label="Alpha: Available Updates"');
    expect(html).toContain('aria-label="Alpha: Installed Packages"');
    expect(html).toContain('aria-label="Alpha: Activity"');
  });

  test("shows hidden systems only in Edit mode and for searches that look for them", () => {
    const systems = [{ id: 1, hidden: 0 }, { id: 2, hidden: 1 }];
    const ids = (editMode: boolean, search = "") =>
      selectDashboardSystems(systems, { editMode, search }).map((system) => system.id);
    expect(ids(false)).toEqual([1]);
    expect(ids(true)).toEqual([1, 2]);
    expect(ids(false, "is:hidden")).toEqual([1, 2]);
    expect(ids(false, "is:updates")).toEqual([1]);
    // A search turns Edit mode off, so a status filter leaves hidden systems out again.
    expect(ids(true, "is:updates")).toEqual([1]);
  });

  test("leaves hidden systems out until a search or is:hidden asks for them", () => {
    const base: System = mockUseDashboardSystems().data[0];
    mockUseDashboardSystems.mockReturnValue({
      data: [base, { ...base, id: 2, name: "Shadow", hostname: "shadow.local", hidden: 1 }],
      dataUpdatedAt: Date.now(),
    });
    const render = (entry: string) =>
      renderToStaticMarkup(<MemoryRouter initialEntries={[entry]}><Dashboard /></MemoryRouter>);

    expect(render("/dashboard")).not.toContain("Shadow");

    const hiddenOnly = render("/dashboard?search=is%3Ahidden");
    expect(hiddenOnly).toContain("Shadow");
    expect(hiddenOnly).toContain(">Hidden<");
    expect(hiddenOnly).not.toContain('href="/systems/1"');
    // Hidden cards get a dashed border.
    expect(hiddenOnly).toMatch(/class="[^"]*border-dashed[^"]*"><a[^>]*href="\/systems\/2"/);

    expect(render("/dashboard?search=shad")).toContain("Shadow");
    expect(render("/dashboard?search=is%3Aupdates")).not.toContain("Shadow");
  });

  test("lists exact host matches from host= links and keeps them in the search field", () => {
    const base: System = mockUseDashboardSystems().data[0];
    mockUseDashboardSystems.mockReturnValue({
      data: [base, { ...base, id: 2, name: "Alpha Mirror", hostname: "alpha.local.example" }],
      dataUpdatedAt: Date.now(),
    });
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/dashboard?host=ALPHA.local"]}><Dashboard /></MemoryRouter>,
    );
    expect(html).toContain('value="host:ALPHA.local"');
    expect(html).toContain('href="/systems/1"');
    expect(html).not.toContain('href="/systems/2"');
  });

  test("shows host key, jump host and package issue badges and finds systems by them", () => {
    const base: System = mockUseDashboardSystems().data[0];
    mockUseDashboardSystems.mockReturnValue({
      data: [
        { ...base, hostKeyStatus: "verified", proxyJumpChain: [], packageIssueCount: 0 },
        { ...base, id: 2, name: "Pending", hostKeyStatus: "needs_approval", proxyJumpChain: [], packageIssueCount: 0 },
        { ...base, id: 3, name: "Unverified", hostKeyStatus: "verification_disabled", proxyJumpChain: [], packageIssueCount: 0 },
        { ...base, id: 4, name: "Behind", hostKeyStatus: "verified", proxyJumpChain: [{ id: 9, name: "Bastion" }], packageIssueCount: 0 },
        { ...base, id: 5, name: "Broken", hostKeyStatus: "verified", proxyJumpChain: [], packageIssueCount: 2 },
      ],
      dataUpdatedAt: Date.now(),
    });
    const render = (entry: string) =>
      renderToStaticMarkup(<MemoryRouter initialEntries={[entry]}><Dashboard /></MemoryRouter>);
    const cardIds = (html: string) =>
      [...html.matchAll(/<a [^>]*href="\/systems\/(\d+)"/g)].map((match) => Number(match[1]));

    const html = render("/dashboard");
    expect(html).toContain(">Needs approval<");
    expect(html).toContain(">Verification off<");
    expect(html).toContain(">via Bastion<");
    expect(html).toContain(">pkg issue<");
    // A verified host key is the norm and gets no badge.
    expect(html).not.toContain(">Approved<");

    expect(cardIds(render("/dashboard?search=needs%20approval"))).toEqual([2]);
    expect(cardIds(render("/dashboard?search=verification%20off"))).toEqual([3]);
    expect(cardIds(render("/dashboard?search=bastion"))).toEqual([4]);
    expect(cardIds(render("/dashboard?search=pkg%20issue"))).toEqual([5]);
  });

  test("redirects dashboard links with redirect=1 only when the link's own lookup finds exactly one system", () => {
    const base: System = mockUseDashboardSystems().data[0];
    const fresh = [
      base,
      { ...base, id: 2, name: "Alpha Flatpak", hostname: "alpha.local", hidden: 1 },
      { ...base, id: 3, name: "Gamma", hostname: "gamma.local", hidden: 1 },
    ];
    // The cache still gives gamma.local to another system: only the lookup counts.
    mockUseDashboardSystems.mockReturnValue({
      data: [{ ...base, id: 9, name: "Old Gamma", hostname: "gamma.local" }],
      dataUpdatedAt: Date.now(),
    });
    mockUseDashboardLinkLookup.mockImplementation((linkKey: string | null) => ({
      lookup: linkKey !== null ? { status: "done", systems: fresh } : null,
      retry: vi.fn(),
    }));
    const render = (entry: string) =>
      renderToStaticMarkup(<MemoryRouter initialEntries={[entry]}><Dashboard /></MemoryRouter>);

    // A single match, hidden or not, renders the redirect instead of the dashboard.
    for (const entry of ["/dashboard?host=gamma.local&redirect=1", "/dashboard?search=flatpak&redirect=true"]) {
      expect(render(entry), entry).not.toContain('aria-label="Search systems"');
    }
    expect(mockUseDashboardLinkLookup).toHaveBeenCalledWith(expect.any(String));
    // Several matches, including hidden ones, open the filtered dashboard.
    expect(render("/dashboard?host=alpha.local&redirect=1")).toContain('aria-label="Search systems"');
    // Without redirect=1 nothing redirects, and the dashboard shows the cached systems.
    const plain = render("/dashboard?host=gamma.local");
    expect(plain).toContain('aria-label="Search systems"');
    expect(plain).toContain('href="/systems/9"');
  });

  test("shows the link's lookup state, not cached systems or the empty state, until it ends", () => {
    const base: System = mockUseDashboardSystems().data[0];
    const render = (status: "pending" | "failed", cached: System[]) => {
      mockUseDashboardSystems.mockReturnValue({ data: cached, dataUpdatedAt: Date.now() });
      mockUseDashboardLinkLookup.mockReturnValue({ lookup: { status }, retry: vi.fn() });
      return renderToStaticMarkup(
        <MemoryRouter initialEntries={["/dashboard?host=gamma.local&redirect=1"]}><Dashboard /></MemoryRouter>,
      );
    };
    const cached = [{ ...base, id: 3, name: "Gamma", hostname: "gamma.local" }];

    const pending = render("pending", cached);
    expect(pending).toContain('role="status"');
    expect(pending).toContain('aria-label="Search systems"');
    expect(pending).not.toContain('href="/systems/3"');

    const failed = render("failed", cached);
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("Try again");
    expect(failed).not.toContain('href="/systems/3"');

    // With nothing cached, the lookup state stands in for "No systems configured yet".
    for (const status of ["pending", "failed"] as const) {
      const html = render(status, []);
      expect(html).toContain(status === "pending" ? 'role="status"' : "Try again");
      expect(html).not.toContain("No systems configured yet");
    }
    const noLink = (() => {
      mockUseDashboardLinkLookup.mockReturnValue({ lookup: null, retry: vi.fn() });
      return renderToStaticMarkup(<MemoryRouter initialEntries={["/dashboard"]}><Dashboard /></MemoryRouter>);
    })();
    expect(noLink).toContain("No systems configured yet");
  });

  test("filters dashboard groups, reveals collapsed matches, and disables editing during search", () => {
    const base: System = mockUseDashboardSystems().data[0];
    const systems = [
      { ...base, dashboardGroupId: 1, osLifecycleStatus: "supported" as const, osLifecycleLabel: "" },
      { ...base, id: 2, name: "Beta", hostname: "192.0.2.20", port: 2222, dashboardGroupId: 2, osLifecycleStatus: "supported" as const, osLifecycleLabel: "" },
    ];
    const renderSearch = (search: string, editMode = false, grouped = true) => renderToStaticMarkup(
      <DashboardSystemGroups
        systems={systems}
        groups={grouped ? [
          { id: 1, name: "Primary", sortOrder: 0, updatePriority: 1, createdAt: "", updatedAt: "" },
          { id: 2, name: "Secondary", sortOrder: 1, updatePriority: 2, createdAt: "", updatedAt: "" },
        ] : []}
        ungroupedSortOrder={2}
        ungroupedUpdatePriority={99}
        editMode={editMode}
        search={search}
        onToggleEditMode={vi.fn()}
        onCreateGroup={vi.fn()}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
        saveGroupOrder={vi.fn()}
        saveGroupUpdatePriority={vi.fn()}
        saveSystemUpdatePriority={vi.fn()}
        saveSystemUpgradeAllExclusion={vi.fn()}
        saveSystemPlacements={vi.fn()}
        onError={vi.fn()}
        renderSystem={(system) => <span data-test-system={system.id}>{system.name}</span>}
      />,
    );
    vi.stubGlobal("window", { localStorage: { getItem: (key: string) => key.endsWith("collapsed-groups") ? '["1"]' : null } });
    try {
      const matches = renderSearch("  ALPHA  ", true);
      expect(matches).toContain('data-test-system="1"');
      expect(matches).not.toContain('data-test-system="2"');
      expect(matches).toContain("Primary");
      expect(matches).not.toContain("Secondary");
      expect(matches).not.toContain('draggable="true"');
      expect(hasDisabledAttribute(getOpeningButtonTag(matches, "Edit mode"))).toBe(true);
      expect(renderSearch("")).not.toContain('data-test-system="1"');
      expect(renderSearch("")).toContain('data-test-system="2"');
      expect(renderSearch("192.0.2.20:2222")).toContain('data-test-system="2"');
      expect(renderSearch("missing")).toContain("No systems match your search.");
      expect(renderSearch("missing")).not.toContain("No systems configured yet");
      expect(renderSearch("alpha", false, false)).toContain('data-test-system="1"');
      expect(renderSearch("alpha", false, false)).not.toContain('data-test-system="2"');
      systems[1] = { ...systems[1], updateCount: 0 };
      const updatesOnly = renderSearch("is:updates");
      expect(updatesOnly).toContain('data-test-system="1"');
      expect(updatesOnly).not.toContain('data-test-system="2"');
      expect(renderSearch("-is:updates")).toContain('data-test-system="2"');
      expect(renderSearch("is:updates beta")).toContain("No systems match your search.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("offers collapse all or expand all for dashboard groups", () => {
    const base: System = mockUseDashboardSystems().data[0];
    const systems = [
      { ...base, dashboardGroupId: 1 },
      { ...base, id: 2, name: "Beta", dashboardGroupId: 2 },
    ];
    const renderGroups = (
      collapsed: string[],
      { editMode = false, search = "", grouped = true } = {},
    ) => {
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (key: string) =>
            key.endsWith("collapsed-groups") ? JSON.stringify(collapsed) : null,
        },
      });
      return renderToStaticMarkup(
        <DashboardSystemGroups
          systems={systems}
          groups={grouped ? [
            { id: 1, name: "Primary", sortOrder: 0, updatePriority: 1, createdAt: "", updatedAt: "" },
            { id: 2, name: "Secondary", sortOrder: 1, updatePriority: 2, createdAt: "", updatedAt: "" },
          ] : []}
          ungroupedSortOrder={2}
          ungroupedUpdatePriority={99}
          editMode={editMode}
          search={search}
          onToggleEditMode={vi.fn()}
          onCreateGroup={vi.fn()}
          onRenameGroup={vi.fn()}
          onDeleteGroup={vi.fn()}
          saveGroupOrder={vi.fn()}
          saveGroupUpdatePriority={vi.fn()}
          saveSystemUpdatePriority={vi.fn()}
          saveSystemUpgradeAllExclusion={vi.fn()}
          saveSystemPlacements={vi.fn()}
          onError={vi.fn()}
          renderSystem={(system) => <span data-test-system={system.id}>{system.name}</span>}
        />,
      );
    };
    try {
      const partlyCollapsed = renderGroups(["1"]);
      expect(partlyCollapsed).toContain("Collapse all");
      expect(partlyCollapsed).not.toContain("Expand all");

      const allCollapsed = renderGroups(["1", "2"]);
      expect(allCollapsed).toContain("Expand all");
      expect(allCollapsed).not.toContain("Collapse all");
      expect(allCollapsed).not.toContain('data-test-system="1"');
      expect(allCollapsed).not.toContain('data-test-system="2"');

      expect(hasDisabledAttribute(getOpeningButtonTag(renderGroups([], { search: "is:updates" }), "Collapse all"))).toBe(true);
      expect(renderGroups([], { editMode: true })).not.toContain("Collapse all");
      expect(renderGroups([], { grouped: false })).not.toContain("Collapse all");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("shows the service restart filter and explains each count in a tooltip", () => {
    mockUseDashboardStats.mockReturnValue({
      data: {
        total: 1,
        upToDate: 1,
        needsUpdates: 0,
        unreachable: 0,
        checkIssues: 0,
        totalUpdates: 0,
        needsReboot: 0,
        servicesNeedRestart: 1,
        lifecycleWarnings: 0,
      },
    });
    mockUseDashboardSystems.mockReturnValue({ data: [], dataUpdatedAt: Date.now() });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("Need Service Restart");
    expect(getOpeningButtonTag(html, "Need Service Restart")).toContain('aria-pressed="false"');
    for (const filter of ["uptodate", "updates", "restart", "issues", "unreachable"]) {
      expect(html).toContain(`Click to toggle the is:${filter} filter.`);
    }
    expect(html).toContain('title="Systems whose last update check failed or ended with a warning.');
    expect(html).toContain('title="All systems on the dashboard."');
    expect(html).toContain('title="Pending updates across all systems, not counting hidden updates."');
    expect(html).not.toContain("is:reboot");
    expect(html).not.toContain("is:os-warning");
  });

  test("shows batch progress on the full dashboard", () => {
    const [alpha] = mockUseDashboardSystems().data;
    mockUseDashboardSystems.mockReturnValue({ data: [alpha, { ...alpha, id: 2, name: "Beta" }] });
    mockUseTrackedUpgradeBatch.mockReturnValue({
      batchId: 8, progress: { data: { total: 5, finished: 2, failed: 0 } },
    });
    const html = renderToStaticMarkup(<MemoryRouter><Dashboard /></MemoryRouter>);
    expect(html).toContain("2 of 5 finished");
    expect(html).toContain(">Alpha<");
    expect(html).toContain(">Beta<");
    expect(html).not.toContain("0 failed");
    expect(html).not.toContain(">Dismiss<");

    mockUseTrackedUpgradeBatch.mockReturnValue({
      batchId: 8, progress: { data: { total: 5, finished: 5, failed: 1 } },
    });
    const finished = renderToStaticMarkup(<MemoryRouter><Dashboard /></MemoryRouter>);
    expect(finished).toContain("5 of 5 finished");
    expect(finished).toContain("1 failed");
    expect(finished).toContain(">Dismiss<");
  });

  test("shows OS warnings as amber and labels Debian LTS warnings without dates", () => {
    mockUseDashboardStats.mockReturnValue({
      data: {
        total: 1,
        upToDate: 0,
        needsUpdates: 0,
        unreachable: 0,
        checkIssues: 0,
        totalUpdates: 0,
        needsReboot: 0,
        lifecycleWarnings: 1,
      },
    });
    mockUseDashboardSystems.mockReturnValue({
      data: [
        {
          id: 1,
          name: "Alpha",
          hostname: "alpha.local",
          port: 22,
          osName: "Debian",
          isReachable: 1,
          updateCount: 0,
          securityCount: 0,
          keptBackCount: 0,
          osLifecycleStatus: "support_ended",
          osLifecycleEolDate: "2028-06-30",
          osLifecycleDaysUntilEol: 744,
          osLifecycleDaysUntilSupportEnd: -6,
          osLifecycleLabel: "Debian 12 is in LTS until 2028-06-30",
          cacheAge: null,
          cacheTimestamp: null,
          isStale: false,
          lastCheck: null,
          activeOperation: null,
          excludeFromUpgradeAll: 0,
          dashboardGroupId: null,
          dashboardOrder: 1,
          pkgManager: "apt",
          detectedPkgManagers: ["apt"],
          disabledPkgManagers: [],
          pkgManagerConfigs: null,
          supportsFullUpgrade: true,
        },
      ],
      dataUpdatedAt: Date.now(),
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("bg-amber-100");
    expect(html).toContain("Up to date");
    expect(html).toContain("LTS");
    expect(html).not.toContain("In LTS");
    expect(html).not.toContain("LTS until 2028-06-30");
    expect(html).toContain("bg-green-500");
    expect(html).not.toContain("Support ended");
  });

  test("uses a short lifecycle badge without remaining days for upcoming support end", () => {
    mockUseDashboardSystems.mockReturnValue({
      data: [
        {
          id: 1,
          name: "Alpha",
          hostname: "alpha.local",
          port: 22,
          osName: "Debian",
          isReachable: 1,
          updateCount: 0,
          securityCount: 0,
          keptBackCount: 0,
          osLifecycleStatus: "support_ending",
          osLifecycleEolDate: "2030-06-30",
          osLifecycleDaysUntilEol: 1491,
          osLifecycleDaysUntilSupportEnd: 23,
          osLifecycleLabel:
            "Debian 13 security support ends in 23 days; LTS until 2030-06-30",
          cacheAge: null,
          cacheTimestamp: null,
          isStale: false,
          lastCheck: null,
          activeOperation: null,
          excludeFromUpgradeAll: 0,
          dashboardGroupId: null,
          dashboardOrder: 1,
          pkgManager: "apt",
          detectedPkgManagers: ["apt"],
          disabledPkgManagers: [],
          pkgManagerConfigs: null,
          supportsFullUpgrade: true,
        },
      ],
      dataUpdatedAt: Date.now(),
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("Security support ending soon");
    expect(html).not.toContain("23d");
  });

  test("keeps the lifecycle badge next to pending updates and shows EOL without up to date", () => {
    const makeCardSystem = (overrides: Record<string, unknown>) => ({
      id: 1,
      name: "Alpha",
      hostname: "alpha.local",
      port: 22,
      osName: "Debian",
      isReachable: 1,
      updateCount: 0,
      securityCount: 0,
      keptBackCount: 0,
      osLifecycleEolDate: "2028-06-30",
      cacheAge: null,
      cacheTimestamp: null,
      isStale: false,
      lastCheck: null,
      activeOperation: null,
      excludeFromUpgradeAll: 0,
      dashboardGroupId: null,
      dashboardOrder: 1,
      pkgManager: "apt",
      detectedPkgManagers: ["apt"],
      disabledPkgManagers: [],
      pkgManagerConfigs: null,
      supportsFullUpgrade: true,
      ...overrides,
    });
    const renderCard = (overrides: Record<string, unknown>) => {
      mockUseDashboardSystems.mockReturnValue({
        data: [makeCardSystem(overrides)],
        dataUpdatedAt: Date.now(),
      });
      return renderToStaticMarkup(
        <MemoryRouter>
          <Dashboard />
        </MemoryRouter>,
      );
    };

    const withUpdates = renderCard({
      updateCount: 3,
      osLifecycleStatus: "support_ended",
      osLifecycleLabel: "Rocky Linux 8 regular support ended; EOL 2029-05-31",
    });
    expect(withUpdates).toContain("3 updates");
    expect(withUpdates).toContain("Regular support ended");

    const withSecurityUpdates = renderCard({
      updateCount: 3,
      securityCount: 2,
      keptBackCount: 1,
      osLifecycleStatus: "support_ended",
      osLifecycleLabel: "Rocky Linux 8 regular support ended; EOL 2029-05-31",
    });
    const updatesIndex = withSecurityUpdates.indexOf("3 updates");
    const securityIndex = withSecurityUpdates.indexOf("2 security");
    const keptBackIndex = withSecurityUpdates.indexOf("1 kept back");
    const lifecycleIndex = withSecurityUpdates.indexOf("Regular support ended");
    expect(updatesIndex).toBeGreaterThan(-1);
    expect(securityIndex).toBeGreaterThan(updatesIndex);
    expect(keptBackIndex).toBeGreaterThan(securityIndex);
    expect(lifecycleIndex).toBeGreaterThan(keptBackIndex);

    const eol = renderCard({
      osLifecycleStatus: "eol",
      osLifecycleLabel: "Debian 10 is EOL",
    });
    expect(eol).toContain("bg-red-500");
    expect(eol).toContain("EOL");
    expect(eol).not.toContain("bg-green-500");
    // The success badge variant, used by "Up to date".
    expect(eol).not.toContain("bg-green-100");
  });

  test("keeps the Upgrade All launcher available when the only updated system is busy", () => {
    mockUseDashboardSystems.mockReturnValue({
      data: [
        {
          id: 1,
          name: "Alpha",
          hostname: "alpha.local",
          port: 22,
          osName: "Debian",
          isReachable: 1,
          updateCount: 7,
          securityCount: 2,
          keptBackCount: 0,
          cacheAge: null,
          cacheTimestamp: null,
          isStale: false,
          lastCheck: null,
          activeOperation: {
            type: "upgrade_all",
            startedAt: "2026-05-18 10:00:00",
          },
          excludeFromUpgradeAll: 0,
          dashboardGroupId: null,
          dashboardOrder: 1,
          pkgManager: "apt",
          detectedPkgManagers: ["apt"],
          disabledPkgManagers: [],
          pkgManagerConfigs: null,
          supportsFullUpgrade: true,
        },
      ],
      dataUpdatedAt: Date.now(),
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(hasDisabledAttribute(getOpeningButtonTag(html, "Refresh All"))).toBe(true);
    expect(hasDisabledAttribute(getOpeningButtonTag(html, "Upgrade All"))).toBe(
      false,
    );
  });

  test("keeps Upgrade All available for idle systems while another system is busy", () => {
    const baseSystem = {
      hostname: "system.local",
      port: 22,
      osName: "Debian",
      isReachable: 1,
      updateCount: 7,
      securityCount: 0,
      keptBackCount: 0,
      cacheAge: null,
      cacheTimestamp: null,
      isStale: false,
      lastCheck: null,
      excludeFromUpgradeAll: 0,
      dashboardGroupId: null,
      pkgManager: "apt",
      detectedPkgManagers: ["apt"],
      disabledPkgManagers: [],
      pkgManagerConfigs: null,
      supportsFullUpgrade: true,
    };
    mockUseDashboardSystems.mockReturnValue({
      data: [
        {
          ...baseSystem,
          id: 1,
          name: "Busy",
          dashboardOrder: 1,
          activeOperation: {
            type: "check",
            startedAt: "2026-05-18 10:00:00",
          },
        },
        {
          ...baseSystem,
          id: 2,
          name: "Idle",
          dashboardOrder: 2,
          activeOperation: null,
        },
      ],
      dataUpdatedAt: Date.now(),
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(hasDisabledAttribute(getOpeningButtonTag(html, "Upgrade All"))).toBe(
      false,
    );
  });

  test("does not show the dashboard upgrade action as upgrading during refresh", () => {
    mockUseRefreshCache.mockReturnValue({ mutate: vi.fn(), isPending: true });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("Refreshing...");
    expect(
      hasDisabledAttribute(getOpeningButtonTag(html, "Refreshing...")),
    ).toBe(true);
    expect(hasDisabledAttribute(getOpeningButtonTag(html, "Upgrade All"))).toBe(
      false,
    );
    expect(html).not.toContain("Upgrading...");
  });

  test("does not show the dashboard upgrade action as upgrading during active system checks", () => {
    mockUseDashboardSystems.mockReturnValue({
      data: [
        {
          id: 1,
          name: "Alpha",
          hostname: "alpha.local",
          port: 22,
          osName: "Debian",
          isReachable: 1,
          updateCount: 7,
          securityCount: 2,
          keptBackCount: 0,
          cacheAge: null,
          cacheTimestamp: null,
          isStale: false,
          lastCheck: null,
          activeOperation: {
            type: "check",
            startedAt: "2026-05-18 10:00:00",
          },
          excludeFromUpgradeAll: 0,
          dashboardGroupId: null,
          dashboardOrder: 1,
          pkgManager: "apt",
          detectedPkgManagers: ["apt"],
          disabledPkgManagers: [],
          pkgManagerConfigs: null,
          supportsFullUpgrade: true,
        },
      ],
      dataUpdatedAt: Date.now(),
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    expect(html).toContain("Refreshing...");
    expect(
      hasDisabledAttribute(getOpeningButtonTag(html, "Refreshing...")),
    ).toBe(true);
    expect(hasDisabledAttribute(getOpeningButtonTag(html, "Upgrade All"))).toBe(
      false,
    );
    expect(html).not.toContain("Upgrading...");
  });

  test("disables the modal Upgrade All submit without a selection or during submission", () => {
    expect(isUpgradeAllSubmitDisabled(1, true)).toBe(true);
    expect(isUpgradeAllSubmitDisabled(1, false)).toBe(false);
    expect(isUpgradeAllSubmitDisabled(0, false)).toBe(true);
  });

  test("treats recovered upgrade warnings as informational dashboard toasts", () => {
    expect(getDashboardUpgradeToast("Alpha", "warning")).toEqual({
      message: "Alpha: Upgrade state resynced after backend restart",
      type: "info",
    });
  });

  test("only allows Upgrade All presets for systems with current updates", () => {
    const systemWithoutUpdates = { id: 1, updateCount: 0 };
    const systemWithUpdates = { id: 2, updateCount: 1 };

    expect(isUpgradePresetSelected(systemWithoutUpdates, [1])).toBe(true);
    expect(canToggleUpgradePreset(systemWithoutUpdates)).toBe(false);
    expect(canToggleUpgradePreset(systemWithUpdates)).toBe(true);
  });

  test("derives the Upgrade All initial selection from the saved preselection", () => {
    expect(isPreselectedForUpgradeAll({ excludeFromUpgradeAll: 0 })).toBe(true);
    expect(isPreselectedForUpgradeAll({ excludeFromUpgradeAll: 1 })).toBe(false);
    expect(getPreselectedUpgradeIds([
      { id: 1, excludeFromUpgradeAll: 0 },
      { id: 2, excludeFromUpgradeAll: 1 },
      { id: 3, excludeFromUpgradeAll: 0 },
    ])).toEqual([1, 3]);
    expect(getPreselectedUpgradeIds([{ id: 2, excludeFromUpgradeAll: 1 }])).toEqual([]);
  });

  test("allows manual changes to reboot preselections and disables an empty confirmation", () => {
    const target = {
      scope: { groupId: 1, name: "Web" },
      systems: [{ id: 1, name: "Alpha" }, { id: 2, name: "Bravo" }],
    };
    const renderDialog = (selectedIds: number[]) => renderToStaticMarkup(
      <GroupRebootConfirmDialog
        target={target}
        selectedIds={selectedIds}
        onSelectionChange={vi.fn()}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    const selected = renderDialog([1]);
    const boxes = selected.match(/<input[^>]*>/g) ?? [];
    expect(boxes).toHaveLength(3);
    expect(boxes[1]).toContain('checked=""');
    expect(boxes[2]).not.toContain('checked=""');
    expect(hasDisabledAttribute(getOpeningButtonTag(selected, ">Reboot</button>"))).toBe(false);

    const manuallySelected = renderDialog([2]);
    expect((manuallySelected.match(/<input[^>]*>/g) ?? [])[2]).toContain('checked=""');
    expect(hasDisabledAttribute(getOpeningButtonTag(renderDialog([]), ">Reboot</button>"))).toBe(true);
  });

  test("sets full-upgrade mode for supported selected systems together", () => {
    const apt = {
      id: 1,
      pkgManager: "apt",
      detectedPkgManagers: ["apt"],
      disabledPkgManagers: [],
    };
    const dnf = {
      id: 2,
      pkgManager: "dnf",
      detectedPkgManagers: ["dnf"],
      disabledPkgManagers: [],
    };
    const pacman = {
      id: 3,
      pkgManager: "pacman",
      detectedPkgManagers: ["pacman"],
      disabledPkgManagers: [],
    };

    expect(getFullUpgradeSelectionState([apt, dnf], { 1: true, 2: false })).toBe("some");
    expect(getFullUpgradeSelectionState([apt, dnf], { 1: true, 2: true })).toBe("all");
    expect(getFullUpgradeSelectionState([pacman], {})).toBe("none");
    expect(setFullUpgradeSelectionForSystems([apt, dnf, pacman], { 3: false }, true))
      .toEqual({ 1: true, 2: true, 3: false });
    expect(setFullUpgradeSelectionForSystems([apt, dnf], { 1: true, 2: true }, false))
      .toEqual({ 1: false, 2: false });
  });

  test("opens a group full upgrade with supported systems in full mode without changing their saved defaults", () => {
    const systems = [
      { id: 1, pkgManager: "apt", detectedPkgManagers: ["apt"], disabledPkgManagers: [], pkgManagerConfigs: null },
      { id: 2, pkgManager: "dnf", detectedPkgManagers: ["dnf"], disabledPkgManagers: [], pkgManagerConfigs: null },
      { id: 3, pkgManager: "pacman", detectedPkgManagers: ["pacman"], disabledPkgManagers: [], pkgManagerConfigs: null },
      {
        id: 4, pkgManager: "apt", detectedPkgManagers: ["apt"], disabledPkgManagers: [],
        pkgManagerConfigs: { apt: { defaultUpgradeMode: "full-upgrade" } },
      },
    ] satisfies Array<Pick<System, "id" | "pkgManager" | "detectedPkgManagers" | "disabledPkgManagers" | "pkgManagerConfigs">>;

    expect(getInitialFullUpgradeSelections(systems, true)).toEqual({ 1: true, 2: true, 3: false, 4: true });
    expect(getInitialFullUpgradeSelections(systems, false)).toEqual({ 1: false, 2: false, 3: false, 4: true });
  });

  test("limits upgrade candidates to the requested group scope", () => {
    const knownGroupIds = new Set([1, 2]);

    expect(isSystemInUpgradeScope({ dashboardGroupId: 2 }, null, knownGroupIds)).toBe(true);
    expect(isSystemInUpgradeScope({ dashboardGroupId: 1 }, { groupId: 1, name: "Prod" }, knownGroupIds)).toBe(true);
    expect(isSystemInUpgradeScope({ dashboardGroupId: 2 }, { groupId: 1, name: "Prod" }, knownGroupIds)).toBe(false);
    expect(isSystemInUpgradeScope({ dashboardGroupId: null }, { groupId: 1, name: "Prod" }, knownGroupIds)).toBe(false);
    expect(isSystemInUpgradeScope({ dashboardGroupId: null }, { groupId: null, name: "Ungrouped" }, knownGroupIds)).toBe(true);
    expect(isSystemInUpgradeScope({ dashboardGroupId: 9 }, { groupId: null, name: "Ungrouped" }, knownGroupIds)).toBe(true);
    expect(isSystemInUpgradeScope({ dashboardGroupId: 1 }, { groupId: null, name: "Ungrouped" }, knownGroupIds)).toBe(false);
  });

  test("selects visible idle group systems for refresh and only writable reboot-required systems for reboot", () => {
    const systems = [
      { id: 1, dashboardGroupId: 1, hidden: 0, readOnly: 0, needsReboot: 1, activeOperation: null },
      { id: 2, dashboardGroupId: 1, hidden: 0, readOnly: 1, needsReboot: 1, activeOperation: null },
      { id: 3, dashboardGroupId: 1, hidden: 0, readOnly: 0, needsReboot: 0, activeOperation: null },
      { id: 4, dashboardGroupId: 1, hidden: 1, readOnly: 0, needsReboot: 1, activeOperation: null },
      { id: 5, dashboardGroupId: 2, hidden: 0, readOnly: 0, needsReboot: 1, activeOperation: null },
      { id: 6, dashboardGroupId: 1, hidden: 0, readOnly: 0, needsReboot: 1, activeOperation: { type: "check" } },
      { id: 7, dashboardGroupId: 1, hidden: 0, readOnly: 0, needsReboot: 1, activeOperation: null },
    ] as System[];
    const scope = { groupId: 1, name: "Web" };
    const isUpgrading = (id: number) => id === 7;
    expect(getGroupActionCandidates(systems, scope, new Set([1, 2]), "refresh", isUpgrading).map((system) => system.id))
      .toEqual([1, 2, 3]);
    expect(getGroupActionCandidates(systems, scope, new Set([1, 2]), "reboot", isUpgrading).map((system) => system.id))
      .toEqual([1]);
  });

  test("runs group reboots in parallel and retains each failure", async () => {
    let finishFirst!: (result: { success: boolean; message: string }) => void;
    const reboot = vi.fn((id: number) => id === 1
      ? new Promise<{ success: boolean; message: string }>((resolve) => { finishFirst = resolve; })
      : Promise.resolve({ success: false, message: "Reboot blocked" }));
    const run = { refresh: vi.fn(), reboot };
    const messages = { refreshFailed: "Refresh failed", refreshWarning: "Refresh warning" };

    const pending = runGroupMaintenanceTargets([{ id: 1 }, { id: 2 }], "reboot", run, messages);
    expect(reboot).toHaveBeenCalledTimes(2);
    finishFirst({ success: true, message: "Sent" });
    const results = await pending;
    expect(results[0]).toEqual({ status: "fulfilled", value: null });
    expect(results[1]).toMatchObject({ status: "rejected", reason: { message: "Reboot blocked" } });
  });

  test("distinguishes group refresh warnings and failures", async () => {
    const results = await runGroupMaintenanceTargets(
      [{ id: 1 }, { id: 2 }],
      "refresh",
      {
        refresh: async (id) => id === 1
          ? { updateCount: 0, status: "warning", error: "Partial check" }
          : { updateCount: 0, status: "failed", error: "Connection failed" },
        reboot: vi.fn(),
      },
      { refreshFailed: "Refresh failed", refreshWarning: "Refresh warning" },
    );
    expect(results[0]).toEqual({ status: "fulfilled", value: "Partial check" });
    expect(results[1]).toMatchObject({ status: "rejected", reason: { message: "Connection failed" } });
  });

  test("derives the per-group selection state in the Upgrade All modal", () => {
    expect(getGroupSelectionState([1, 2], [1, 2, 3])).toBe("all");
    expect(getGroupSelectionState([1, 2], [2])).toBe("some");
    expect(getGroupSelectionState([1, 2], [3])).toBe("none");
  });

  test("renders a select-all checkbox in the Upgrade All modal heading", () => {
    const partial = renderToStaticMarkup(
      <UpgradeModalGroupHeading
        name="Production"
        systemCount={2}
        updatePriority={1}
        selectionState="some"
        onToggleSelection={vi.fn()}
      />,
    );
    const all = renderToStaticMarkup(
      <UpgradeModalGroupHeading
        name="Production"
        systemCount={2}
        updatePriority={1}
        selectionState="all"
        onToggleSelection={vi.fn()}
      />,
    );

    expect(partial).toContain('type="checkbox"');
    expect(partial).toContain('aria-label="Select all systems in Production"');
    expect(all).toContain('aria-label="Deselect all systems in Production"');
    expect(all).toMatch(/checked=""/);
  });

  test("shows the group upgrade priority in the Upgrade All modal heading", () => {
    const html = renderToStaticMarkup(
      <UpgradeModalGroupHeading
        name="Production"
        systemCount={3}
        updatePriority={4}
      />,
    );

    expect(html).toContain("Production");
    expect(html).toContain("Priority: 4");
    expect(html).toContain('class="ml-auto mr-3"');
    expect(html).toContain("bg-slate-100");
    expect(html).toContain(
      'title="Lower numbers upgrade first. Groups with the same priority upgrade in parallel."',
    );
  });

  test("orders Upgrade All groups by priority and then dashboard position", () => {
    const dashboardOrder = new Map([
      [1, 0],
      [2, 1],
      [3, 2],
    ]);
    const groups = [
      { id: 1, name: "First on dashboard", updatePriority: 3 },
      { id: 2, name: "Second on dashboard", updatePriority: 1 },
      { id: 3, name: "Third on dashboard", updatePriority: 1 },
      { id: null, name: "Ungrouped", updatePriority: 2 },
    ];

    expect(
      groups
        .sort((a, b) => compareUpgradeModalGroups(a, b, dashboardOrder, 3))
        .map((group) => group.name),
    ).toEqual([
      "Second on dashboard",
      "Third on dashboard",
      "Ungrouped",
      "First on dashboard",
    ]);
  });

  test("orders systems by priority within an Upgrade All group", () => {
    const systems = [
      {
        id: 1,
        name: "First on dashboard",
        dashboardOrder: 1,
        updatePriority: 3,
      },
      {
        id: 2,
        name: "Second on dashboard",
        dashboardOrder: 2,
        updatePriority: 1,
      },
      {
        id: 3,
        name: "Third on dashboard",
        dashboardOrder: 3,
        updatePriority: 1,
      },
    ] as System[];

    expect(
      systems.sort(compareUpgradeModalSystems).map((system) => system.name),
    ).toEqual([
      "Second on dashboard",
      "Third on dashboard",
      "First on dashboard",
    ]);
  });

  test("renders dashboard groups in saved order and keeps Ungrouped last", () => {
    const systems = [
      {
        id: 1,
        name: "Alpha",
        dashboardGroupId: 2,
        dashboardOrder: 2,
        sortOrder: 1,
      },
      {
        id: 2,
        name: "Bravo",
        dashboardGroupId: null,
        dashboardOrder: 1,
        sortOrder: 2,
      },
      {
        id: 3,
        name: "Charlie",
        dashboardGroupId: 2,
        dashboardOrder: 1,
        sortOrder: 3,
      },
    ] as System[];
    const html = renderToStaticMarkup(
      <DashboardSystemGroups
        systems={systems}
        groups={[
          {
            id: 2,
            name: "Production",
            sortOrder: 0,
            updatePriority: 4,
            createdAt: "",
            updatedAt: "",
          },
          {
            id: 1,
            name: "Empty",
            sortOrder: 1,
            updatePriority: 8,
            createdAt: "",
            updatedAt: "",
          },
        ]}
        ungroupedSortOrder={2}
        ungroupedUpdatePriority={7}
        editMode={false}
        onToggleEditMode={vi.fn()}
        onCreateGroup={vi.fn()}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
        saveGroupOrder={vi.fn().mockResolvedValue(undefined)}
        saveGroupUpdatePriority={vi.fn().mockResolvedValue(undefined)}
        saveSystemPlacements={vi.fn().mockResolvedValue(undefined)}
        saveSystemUpdatePriority={vi.fn().mockResolvedValue(undefined)}
        saveSystemUpgradeAllExclusion={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
        renderSystem={(system) => <span>{system.name}</span>}
      />,
    );

    expect(html.indexOf("Production")).toBeLessThan(html.indexOf("Bravo"));
    expect(html).toContain("Charlie");
    expect(html).toContain("Alpha");
    expect(html).toContain("Ungrouped");
    expect(html).not.toContain("Empty");
    expect(html.indexOf("Charlie")).toBeLessThan(html.indexOf("Alpha"));
    expect(html).not.toContain("Priority: 4");
    expect(html).not.toContain("Priority: 7");
    expect(html).not.toContain("Priority: 8");
    expect(html).not.toContain("data-dashboard-upgrade-priority");
  });

  test("renders Ungrouped in its saved middle position", () => {
    const systems = [
      {
        id: 1,
        name: "Alpha",
        dashboardGroupId: 2,
        dashboardOrder: 1,
        sortOrder: 1,
      },
      {
        id: 2,
        name: "Bravo",
        dashboardGroupId: null,
        dashboardOrder: 1,
        sortOrder: 2,
      },
      {
        id: 3,
        name: "Charlie",
        dashboardGroupId: 3,
        dashboardOrder: 1,
        sortOrder: 3,
      },
    ] as System[];
    const html = renderToStaticMarkup(
      <DashboardSystemGroups
        systems={systems}
        groups={[
          {
            id: 2,
            name: "Production",
            sortOrder: 0,
            updatePriority: 1,
            createdAt: "",
            updatedAt: "",
          },
          { id: 3, name: "Edge", sortOrder: 2, updatePriority: 1, createdAt: "", updatedAt: "" },
        ]}
        ungroupedSortOrder={1}
        ungroupedUpdatePriority={1}
        editMode={false}
        onToggleEditMode={vi.fn()}
        onCreateGroup={vi.fn()}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
        saveGroupOrder={vi.fn().mockResolvedValue(undefined)}
        saveGroupUpdatePriority={vi.fn().mockResolvedValue(undefined)}
        saveSystemPlacements={vi.fn().mockResolvedValue(undefined)}
        saveSystemUpdatePriority={vi.fn().mockResolvedValue(undefined)}
        saveSystemUpgradeAllExclusion={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
        renderSystem={(system) => <span>{system.name}</span>}
      />,
    );

    expect(html.indexOf("Production")).toBeLessThan(html.indexOf("Ungrouped"));
    expect(html.indexOf("Ungrouped")).toBeLessThan(html.indexOf("Edge"));
  });

  test("does not use the Systems page order to break dashboard order ties", () => {
    const html = renderToStaticMarkup(
      <DashboardSystemGroups
        systems={
          [
            {
              id: 1,
              name: "Zulu",
              dashboardGroupId: 1,
              dashboardOrder: 1,
              sortOrder: 0,
            },
            {
              id: 2,
              name: "Alpha",
              dashboardGroupId: 1,
              dashboardOrder: 1,
              sortOrder: 1,
            },
          ] as System[]
        }
        groups={[
          {
            id: 1,
            name: "Primary",
            sortOrder: 0,
            updatePriority: 1,
            createdAt: "",
            updatedAt: "",
          },
        ]}
        ungroupedSortOrder={1}
        ungroupedUpdatePriority={1}
        editMode={false}
        onToggleEditMode={vi.fn()}
        onCreateGroup={vi.fn()}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
        saveGroupOrder={vi.fn().mockResolvedValue(undefined)}
        saveGroupUpdatePriority={vi.fn().mockResolvedValue(undefined)}
        saveSystemPlacements={vi.fn().mockResolvedValue(undefined)}
        saveSystemUpdatePriority={vi.fn().mockResolvedValue(undefined)}
        saveSystemUpgradeAllExclusion={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
        renderSystem={(system) => <span>{system.name}</span>}
      />,
    );

    expect(html.indexOf("Alpha")).toBeLessThan(html.indexOf("Zulu"));
  });

  test("shows state badges for each group including a single visible group", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: vi.fn((key: string) =>
          key === "ludash.dashboard.group-badges" ? "true" : null,
        ),
        setItem: vi.fn(),
      },
    });
    try {
      const makeSystem = (
        id: number,
        name: string,
        overrides: Partial<System> = {},
      ) =>
        ({
          id,
          name,
          dashboardGroupId: 1,
          dashboardOrder: id,
          sortOrder: id,
          updateCount: 0,
          isReachable: 1,
          needsReboot: 0,
          lastCheck: null,
          osLifecycleStatus: "supported",
          ...overrides,
        }) as System;
      const systems = [
        makeSystem(1, "Up to date"),
        makeSystem(2, "Needs updates", { updateCount: 3 }),
        makeSystem(3, "Needs reboot", { needsReboot: 1 }),
        makeSystem(4, "OS warning", { osLifecycleStatus: "support_ended" }),
        makeSystem(5, "Check issue", {
          lastCheck: {
            status: "failed",
            error: "failed",
            startedAt: "",
            completedAt: "",
          },
        }),
        makeSystem(6, "Unreachable", { isReachable: -1 }),
        makeSystem(7, "Second group", { dashboardGroupId: 2 }),
      ];
      const renderGroups = (
        groups: Array<{ id: number; name: string; sortOrder: number }>,
        systemsToRender = systems,
      ) =>
        renderToStaticMarkup(
          <DashboardSystemGroups
            systems={systemsToRender}
            groups={groups.map((group) => ({
              ...group,
              updatePriority: 1,
              createdAt: "",
              updatedAt: "",
            }))}
            ungroupedSortOrder={groups.length}
            ungroupedUpdatePriority={1}
            editMode={false}
            onToggleEditMode={vi.fn()}
            onCreateGroup={vi.fn()}
            onRenameGroup={vi.fn()}
            onDeleteGroup={vi.fn()}
            saveGroupOrder={vi.fn().mockResolvedValue(undefined)}
            saveGroupUpdatePriority={vi.fn().mockResolvedValue(undefined)}
            saveSystemPlacements={vi.fn().mockResolvedValue(undefined)}
            saveSystemUpdatePriority={vi.fn().mockResolvedValue(undefined)}
            saveSystemUpgradeAllExclusion={vi.fn().mockResolvedValue(undefined)}
            onError={vi.fn()}
            renderSystem={(system) => <span>{system.name}</span>}
          />,
        );

      const multipleGroupHtml = renderGroups([
        { id: 1, name: "Primary", sortOrder: 0 },
        { id: 2, name: "Secondary", sortOrder: 1 },
      ]);
      expect(multipleGroupHtml).toContain('aria-label="Group status"');
      expect(multipleGroupHtml).toContain("Up to date");
      expect(multipleGroupHtml).toContain("Need Updates");
      expect(multipleGroupHtml).toContain("Needs Reboot");
      expect(multipleGroupHtml).toContain("OS Warnings");
      expect(multipleGroupHtml).toContain("Check Issues");
      expect(multipleGroupHtml).toContain("Unreachable");

      const singleGroupHtml = renderGroups(
        [{ id: 1, name: "Primary", sortOrder: 0 }],
        systems.slice(0, 6),
      );
      expect(singleGroupHtml).toContain('aria-label="Group status"');
      expect(singleGroupHtml).toContain("Need Updates");

      const ungroupedOnlyHtml = renderGroups(
        [],
        systems.slice(0, 6).map((system) => ({
          ...system,
          dashboardGroupId: null,
        })),
      );
      expect(ungroupedOnlyHtml).toContain("Ungrouped");
      expect(ungroupedOnlyHtml).toContain('aria-label="Group status"');
      expect(ungroupedOnlyHtml).toContain("Need Updates");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function makeGroupedDashboardProps() {
    const systems = [
      {
        id: 1,
        name: "Alpha",
        dashboardGroupId: 1,
        dashboardOrder: 1,
        updatePriority: 6,
        sortOrder: 1,
        updateCount: 1,
        excludeFromUpgradeAll: 0,
        isReachable: 1,
        needsReboot: 0,
        lastCheck: null,
        osLifecycleStatus: "supported",
      },
    ] as System[];
    return {
      systems,
      groups: [
        {
          id: 1,
          name: "Primary",
          sortOrder: 0,
          updatePriority: 3,
          createdAt: "",
          updatedAt: "",
        },
      ],
      ungroupedSortOrder: 1,
      ungroupedUpdatePriority: 4,
      onToggleEditMode: vi.fn(),
      onCreateGroup: vi.fn(),
      onRenameGroup: vi.fn(),
      onDeleteGroup: vi.fn(),
      saveGroupOrder: vi.fn().mockResolvedValue(undefined),
      saveGroupUpdatePriority: vi.fn().mockResolvedValue(undefined),
      saveSystemUpdatePriority: vi.fn().mockResolvedValue(undefined),
      saveSystemUpgradeAllExclusion: vi.fn().mockResolvedValue(undefined),
      saveSystemPlacements: vi.fn().mockResolvedValue(undefined),
      onError: vi.fn(),
      renderSystem: (system: System) => <span>{system.name}</span>,
    };
  }

  test.each(["list", "grid"])("keeps the %s layout in edit mode", (view) => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => key === "ludash.dashboard.grid-view" ? String(view === "grid") : null,
      },
    });
    try {
      const props = makeGroupedDashboardProps();
      for (const editMode of [false, true]) {
        const html = renderToStaticMarkup(<DashboardSystemGroups {...props} editMode={editMode} />);
        expect(html).toContain(`class="systems-${view}${editMode ? " systems-editing" : ""}"`);
        if (editMode) expect(html).toContain('data-dashboard-system-id="1" draggable="true"');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("uses Edit mode and exposes system ordering and badge controls while editing", () => {
    const commonProps = makeGroupedDashboardProps();
    const viewHtml = renderToStaticMarkup(
      <DashboardSystemGroups {...commonProps} editMode={false} />,
    );
    expect(viewHtml).toContain("Edit mode");
    expect(viewHtml).toContain("data-dashboard-edit-toolbar");
    expect(viewHtml).toContain('aria-pressed="false"');
    expect(viewHtml).not.toContain(">Done</button>");
    expect(viewHtml).not.toContain("Edit groups");
    expect(viewHtml).not.toContain("Group badges");
    expect(viewHtml).not.toContain("Sort systems by name");
    expect(viewHtml).not.toContain("Priority: 3");
    expect(viewHtml).not.toContain("data-dashboard-system-upgrade-priority");
    expect(viewHtml).not.toContain("data-dashboard-system-upgrade-all-preselection");
    expect(viewHtml).toContain('aria-controls="dashboard-group-content-1"');
    expect(viewHtml).not.toContain("data-dashboard-group-order-actions");

    const editHtml = renderToStaticMarkup(
      <DashboardSystemGroups {...commonProps} editMode />,
    );
    expect(editHtml).toContain("Group badges");
    expect(editHtml).toContain('aria-checked="false"');
    expect(editHtml).not.toContain('aria-label="Group status"');
    expect(editHtml).toContain(">Done</button>");
    expect(editHtml).toContain('title="Drag to reorder system"');
    expect(editHtml).toContain('title="Drag to reorder group"');
    expect(editHtml).toContain(
      'data-dashboard-group-drag-header="true" draggable="true"',
    );
    expect(editHtml).toContain("data-dashboard-group-actions");
    expect(editHtml).toContain("data-dashboard-group-order-actions");
    expect(editHtml).not.toContain('aria-controls="dashboard-group-content-1"');
    expect(editHtml).toContain("data-dashboard-system-drag-handle");
    expect(editHtml).toContain("data-dashboard-system-actions");
    expect(editHtml).not.toContain(">Drag to reorder system</span>");
    expect(editHtml).toMatch(/data-dashboard-system-id="1" draggable="true"/);
    expect(editHtml).toContain('aria-label="Move group Primary up"');
    expect(editHtml).toContain('aria-label="Move group Primary down"');
    expect(editHtml).toContain('aria-label="Move system Alpha up"');
    expect(editHtml).toContain('aria-label="Move system Alpha down"');
    expect(editHtml).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Move group Primary up"/,
    );
    expect(editHtml).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Move system Alpha up"/,
    );
    expect(editHtml).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Move system Alpha down"/,
    );
    expect(editHtml).toContain('aria-label="Sort systems by name"');
    expect(editHtml).toContain('aria-label="Upgrade priority for Primary"');
    expect(editHtml).toContain(
      'aria-label="Decrease upgrade priority for Primary"',
    );
    expect(editHtml).toContain(
      'aria-label="Increase upgrade priority for Primary"',
    );
    expect(editHtml).toContain('data-dashboard-system-upgrade-priority="true"');
    expect(editHtml).toContain('data-dashboard-system-upgrade-all-preselection="true"');
    expect(editHtml).toContain('aria-label="Preselect Alpha for Upgrade All"');
    expect(editHtml).toContain("Upgrade All");
    expect(editHtml).toContain("When off, this system starts unchecked for upgrades and group reboots but remains available for manual selection.");
    expect(editHtml).toContain('aria-label="Upgrade priority for Alpha"');
    expect(editHtml).toContain(
      'aria-label="Decrease upgrade priority for Alpha"',
    );
    expect(editHtml).toContain(
      'aria-label="Increase upgrade priority for Alpha"',
    );
    expect(editHtml).toContain(
      'title="Lower numbers upgrade first within this group. Systems with the same priority upgrade in parallel."',
    );
    expect(editHtml).toContain(
      'title="Lower numbers upgrade first. Groups with the same priority upgrade in parallel."',
    );
    expect(editHtml).toContain("flex-col sm:flex-row sm:justify-between");
    expect(editHtml).toContain(
      "flex w-full items-center justify-end gap-1 sm:w-auto sm:shrink-0",
    );
    expect(editHtml).toMatch(
      /<input type="number" min="0" max="99" step="1"[^>]*value="3"/,
    );
    expect(editHtml).toMatch(
      /<input type="number" min="0" max="99" step="1"[^>]*value="6"/,
    );
    expect(editHtml.indexOf('aria-label="Sort systems by name"')).toBeLessThan(
      editHtml.indexOf('aria-label="Delete group"'),
    );
    expect(editHtml.indexOf('aria-label="Delete group"')).toBeLessThan(
      editHtml.indexOf('aria-label="Upgrade priority for Primary"'),
    );
    expect(editHtml).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Edit group"/,
    );
    expect(editHtml).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Delete group"/,
    );
  });

  test("renders systems excluded from Upgrade All as not preselected", () => {
    const html = renderToStaticMarkup(
      <DashboardSystemGroups
        systems={[{
          id: 1,
          name: "Manual only",
          dashboardGroupId: null,
          dashboardOrder: 1,
          updatePriority: 1,
          sortOrder: 1,
          excludeFromUpgradeAll: 1,
        } as System]}
        groups={[]}
        ungroupedSortOrder={0}
        ungroupedUpdatePriority={1}
        editMode
        onToggleEditMode={vi.fn()}
        onCreateGroup={vi.fn()}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
        saveGroupOrder={vi.fn().mockResolvedValue(undefined)}
        saveGroupUpdatePriority={vi.fn().mockResolvedValue(undefined)}
        saveSystemUpdatePriority={vi.fn().mockResolvedValue(undefined)}
        saveSystemUpgradeAllExclusion={vi.fn().mockResolvedValue(undefined)}
        saveSystemPlacements={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
        renderSystem={(system) => <span>{system.name}</span>}
      />,
    );

    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="Preselect Manual only for Upgrade All"/);
  });

  test("shows group upgrade controls for eligible systems and respects the saved preference", () => {
    const renderGroups = (
      onUpgradeGroup?: (groupId: number | null, name: string, fullUpgrade?: boolean) => void,
      editMode = false,
      search = "",
    ) =>
      renderToStaticMarkup(
        <DashboardSystemGroups
          systems={[
            { id: 1, name: "web-1", dashboardGroupId: 1, dashboardOrder: 1, updatePriority: 1, sortOrder: 1, updateCount: 3, needsReboot: 1, activeOperation: null },
            { id: 4, name: "web-2", dashboardGroupId: 1, dashboardOrder: 2, updatePriority: 1, sortOrder: 4, updateCount: 0, activeOperation: null },
            { id: 2, name: "db-1", dashboardGroupId: 2, dashboardOrder: 1, updatePriority: 1, sortOrder: 2, updateCount: 0, activeOperation: null },
            { id: 3, name: "db-2", dashboardGroupId: 2, dashboardOrder: 2, updatePriority: 1, sortOrder: 3, updateCount: 2, activeOperation: { type: "upgrade_all", startedAt: "2026-01-01 00:00:00" } },
            { id: 5, name: "arch-1", dashboardGroupId: 3, dashboardOrder: 1, updateCount: 1, activeOperation: null },
          ] as System[]}
          groups={[
            { id: 1, name: "Web", sortOrder: 0, updatePriority: 1 },
            { id: 2, name: "Databases", sortOrder: 1, updatePriority: 1 },
            { id: 3, name: "Arch", sortOrder: 2, updatePriority: 1 },
          ] as never}
          ungroupedSortOrder={2}
          ungroupedUpdatePriority={1}
          editMode={editMode}
          search={search}
          onToggleEditMode={vi.fn()}
          onCreateGroup={vi.fn()}
          onRenameGroup={vi.fn()}
          onDeleteGroup={vi.fn()}
          onUpgradeGroup={onUpgradeGroup}
          supportsFullUpgradeMode={(system) => system.id === 1}
          onRefreshGroup={vi.fn()}
          onRebootGroup={vi.fn()}
          saveGroupOrder={vi.fn().mockResolvedValue(undefined)}
          saveGroupUpdatePriority={vi.fn().mockResolvedValue(undefined)}
          saveSystemUpdatePriority={vi.fn().mockResolvedValue(undefined)}
          saveSystemUpgradeAllExclusion={vi.fn().mockResolvedValue(undefined)}
          saveSystemPlacements={vi.fn().mockResolvedValue(undefined)}
          onError={vi.fn()}
          renderSystem={(system) => <span>{system.name}</span>}
        />,
      );

    const html = renderGroups(vi.fn());
    expect(html).toContain('aria-label="Upgrade systems in Web"');
    expect(html).toContain('aria-label="Refresh systems in Web"');
    expect(html).toContain('aria-label="More actions for Web"');
    expect(html).not.toContain('aria-label="Full upgrade systems in Web"');
    expect(html).not.toContain('aria-label="Reboot systems requiring a reboot in Web"');
    expect(html).not.toContain('aria-label="Upgrade systems in Databases"');
    expect(html).toContain('aria-label="Upgrade systems in Arch"');
    expect(html).not.toContain('aria-label="More actions for Arch"');
    expect(renderGroups(vi.fn(), false, "web-2")).toContain('aria-label="More actions for Web"');
    expect(renderGroups(undefined)).not.toContain("data-dashboard-group-upgrade");
    expect(renderGroups(vi.fn(), true)).not.toContain("data-dashboard-group-upgrade");
    expect(renderGroups(vi.fn(), true)).toMatch(
      /role="switch" aria-checked="true" title="Show upgrade controls on each group"/,
    );

    vi.stubGlobal("window", {
      localStorage: {
        getItem: vi.fn((key: string) =>
          key === "ludash.dashboard.group-upgrade" ? "false" : null,
        ),
        setItem: vi.fn(),
      },
    });
    try {
      expect(renderGroups(vi.fn())).not.toContain("data-dashboard-group-upgrade");
      expect(renderGroups(vi.fn())).not.toContain("data-dashboard-group-full-upgrade");
      expect(renderGroups(vi.fn())).toContain("data-dashboard-group-refresh");
      expect(renderGroups(vi.fn())).toContain('aria-label="More actions for Web"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("shows only eligible actions in the expanded group maintenance menu", () => {
    vi.spyOn(menuButton, "useMenuButton").mockReturnValue({
      open: true,
      setOpen: vi.fn(),
      containerRef: { current: null },
      triggerRef: { current: null },
      listRef: { current: null },
      closeAndFocusTrigger: vi.fn(),
      handleMenuKeyDown: vi.fn(),
      handleTriggerKeyDown: vi.fn(),
    });
    const renderActions = (full: boolean, reboot: boolean, busy = false) => renderToStaticMarkup(
      <MaintenanceActions
        name="Web"
        busy={busy}
        onUpgrade={vi.fn()}
        onFullUpgrade={full ? vi.fn() : undefined}
        onReboot={reboot ? vi.fn() : undefined}
      />,
    );
    const fullMenu = renderActions(true, true);
    expect(fullMenu).toContain('aria-expanded="true"');
    expect(fullMenu).toContain('aria-label="Full upgrade systems in Web"');
    expect(fullMenu).toContain('aria-label="Reboot systems requiring a reboot in Web"');
    expect(renderActions(false, true)).not.toContain("data-dashboard-group-full-upgrade");
    expect(renderActions(true, false)).not.toContain("data-dashboard-group-reboot");
    expect(renderActions(true, true, true)).not.toContain('role="menu"');
  });

  test("sorts system names case-insensitively and with natural number ordering", () => {
    const systems = [
      { id: 1, name: "System 10" },
      { id: 2, name: "beta" },
      { id: 3, name: "System 2" },
      { id: 4, name: "Alpha" },
    ] as System[];

    expect(
      [...systems].sort(compareSystemsByName).map((system) => system.name),
    ).toEqual(["Alpha", "beta", "System 2", "System 10"]);
  });

  test("restores the disabled group badge preference", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: vi.fn((key: string) =>
          key === "ludash.dashboard.group-badges" ? "false" : null,
        ),
        setItem: vi.fn(),
      },
    });

    try {
      const html = renderToStaticMarkup(
        <DashboardSystemGroups
          systems={[
            {
              id: 1,
              name: "Alpha",
              dashboardGroupId: 1,
              dashboardOrder: 1,
              sortOrder: 1,
              updateCount: 1,
              isReachable: 1,
              needsReboot: 0,
              lastCheck: null,
              osLifecycleStatus: "supported",
            } as System,
          ]}
          groups={[
            {
              id: 1,
              name: "Primary",
              sortOrder: 0,
              updatePriority: 1,
              createdAt: "",
              updatedAt: "",
            },
          ]}
          ungroupedSortOrder={1}
          ungroupedUpdatePriority={1}
          editMode
          onToggleEditMode={vi.fn()}
          onCreateGroup={vi.fn()}
          onRenameGroup={vi.fn()}
          onDeleteGroup={vi.fn()}
          saveGroupOrder={vi.fn().mockResolvedValue(undefined)}
          saveGroupUpdatePriority={vi.fn().mockResolvedValue(undefined)}
          saveSystemPlacements={vi.fn().mockResolvedValue(undefined)}
          saveSystemUpdatePriority={vi.fn().mockResolvedValue(undefined)}
          saveSystemUpgradeAllExclusion={vi.fn().mockResolvedValue(undefined)}
          onError={vi.fn()}
          renderSystem={(system) => <span>{system.name}</span>}
        />,
      );

      expect(html).toContain("Group badges");
      expect(html).toContain('aria-checked="false"');
      expect(html).not.toContain('aria-label="Group status"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("shows a group's scripts, its pending post-upgrade script, and the scripts button in edit mode", () => {
    const systems = [
      {
        id: 1,
        name: "db1-master",
        dashboardGroupId: 1,
        dashboardOrder: 1,
        updatePriority: 1,
        sortOrder: 1,
        updateCount: 1,
        excludeFromUpgradeAll: 0,
        isReachable: 1,
        needsReboot: 0,
        lastCheck: null,
        osLifecycleStatus: "supported",
      },
    ] as System[];
    const onRunGroupPostUpgradeScript = vi.fn();
    const props = {
      systems,
      groups: [
        {
          id: 1,
          name: "db",
          sortOrder: 0,
          updatePriority: 1,
          preUpgradeScriptId: "custom:1",
          preUpgradeSystemId: 2,
          postUpgradeScriptId: "custom:2",
          postUpgradeSystemId: 2,
          postUpgradePendingAt: "2026-12-01 00:00:00",
          createdAt: "",
          updatedAt: "",
        },
      ],
      ungroupedSortOrder: 1,
      ungroupedUpdatePriority: 4,
      onToggleEditMode: vi.fn(),
      onCreateGroup: vi.fn(),
      onRenameGroup: vi.fn(),
      onDeleteGroup: vi.fn(),
      onEditGroupScripts: vi.fn(),
      onRunGroupPostUpgradeScript,
      onDismissGroupPostUpgradePending: vi.fn(),
      saveGroupOrder: vi.fn().mockResolvedValue(undefined),
      saveGroupUpdatePriority: vi.fn().mockResolvedValue(undefined),
      saveSystemUpdatePriority: vi.fn().mockResolvedValue(undefined),
      saveSystemUpgradeAllExclusion: vi.fn().mockResolvedValue(undefined),
      saveSystemPlacements: vi.fn().mockResolvedValue(undefined),
      onError: vi.fn(),
      renderSystem: (system: System) => <span>{system.name}</span>,
    };

    const viewHtml = renderToStaticMarkup(<DashboardSystemGroups {...props} editMode={false} />);
    expect(viewHtml).toContain("data-dashboard-group-scripts-badge");
    expect(viewHtml).toContain("Pre/post scripts");
    expect(viewHtml).toContain("data-dashboard-group-post-upgrade-pending");
    expect(viewHtml).toContain("Run post-upgrade script");
    expect(viewHtml).not.toContain("data-dashboard-group-scripts ");

    const editHtml = renderToStaticMarkup(<DashboardSystemGroups {...props} editMode />);
    expect(editHtml).toContain('aria-label="Group scripts"');

    const readOnlyHtml = renderToStaticMarkup(
      <DashboardSystemGroups
        {...props}
        editMode
        onEditGroupScripts={undefined}
        onRunGroupPostUpgradeScript={undefined}
        onDismissGroupPostUpgradePending={undefined}
      />,
    );
    expect(readOnlyHtml).not.toContain('aria-label="Group scripts"');
    expect(readOnlyHtml).not.toContain("Run post-upgrade script");
    expect(viewHtml).not.toContain("data-dashboard-group-upgrade-unknown");

    const unknownHtml = renderToStaticMarkup(
      <DashboardSystemGroups
        {...props}
        editMode={false}
        groups={[{
          ...props.groups[0],
          upgradeUnknownSystems: [
            { systemId: 1, name: "db1-master", kind: "upgrade", key: "upgrade:1" },
            { systemId: 3, name: "db3-master", kind: "script", key: "script:3" },
          ],
        }]}
      />,
    );
    expect(unknownHtml).toContain("data-dashboard-group-upgrade-unknown");
    expect(unknownHtml).toContain("The dashboard lost track of work on db1-master, db3-master");

    // Lost work holds the group even when no post-upgrade script is owed, so the
    // warning shows; without a post-upgrade script it can only be dismissed.
    const preOnlyHtml = renderToStaticMarkup(
      <DashboardSystemGroups
        {...props}
        editMode={false}
        groups={[{
          ...props.groups[0],
          postUpgradeScriptId: null,
          postUpgradeSystemId: null,
          postUpgradePendingAt: null,
          upgradeUnknownSystems: [{ systemId: 1, name: "db1-master", kind: "upgrade", key: "upgrade:1" }],
        }]}
      />,
    );
    expect(preOnlyHtml).toContain("data-dashboard-group-post-upgrade-pending");
    expect(preOnlyHtml).not.toContain("did not finish");
    expect(preOnlyHtml).not.toContain("Run post-upgrade script");
    expect(preOnlyHtml).toContain("Dismiss");

    // Batches also upgrade hidden systems, so a group whose systems are all hidden
    // still shows its warning; without one, the empty group stays out of view.
    const hiddenMembersHtml = renderToStaticMarkup(
      <DashboardSystemGroups
        {...props}
        editMode={false}
        systems={systems.filter((system) => system.dashboardGroupId !== 1)}
      />,
    );
    expect(hiddenMembersHtml).toContain("data-dashboard-group-post-upgrade-pending");
    expect(hiddenMembersHtml).toContain("Run post-upgrade script");

    const resolvedHtml = renderToStaticMarkup(
      <DashboardSystemGroups
        {...props}
        editMode={false}
        systems={systems.filter((system) => system.dashboardGroupId !== 1)}
        groups={[{ ...props.groups[0], postUpgradePendingAt: null }]}
      />,
    );
    expect(resolvedHtml).not.toContain('data-dashboard-group-key="1"');
    expect(hiddenMembersHtml).toContain('data-dashboard-group-key="1"');
  });
});
