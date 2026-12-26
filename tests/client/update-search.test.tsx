import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  addPackageChoices,
  applyPackageChoices,
  AvailableUpdatesSection,
  filterAvailableUpdates,
  getPackageSelectionState,
  getPreselectedPackageNames,
  isSamePackageSelection,
  normalizeSelectedPackageNames,
  toggleMatchingPackageNames,
} from "../../client/pages/SystemDetail";
import { filterByManager, resolveManagerFilter } from "../../client/components/systems/ManagerFilter";
import { translateForLanguage } from "../../client/lib/i18n";
import type { CachedUpdate } from "../../client/lib/systems";

const updates: CachedUpdate[] = [
  {
    id: 1,
    systemId: 1,
    packageName: "curl",
    currentVersion: "8.0",
    newVersion: "8.1",
    pkgManager: "apt",
    repository: "stable-security",
    architecture: "amd64",
    isSecurity: 1,
    isKeptBack: 0,
    cachedAt: "2026-10-06 12:00:00",
  },
  {
    id: 2,
    systemId: 1,
    packageName: "bash",
    currentVersion: null,
    newVersion: null,
    pkgManager: "dnf",
    repository: null,
    architecture: null,
    isSecurity: 0,
    isKeptBack: 1,
    cachedAt: "2026-10-06 12:00:00",
  },
];
const t = (key: string) => translateForLanguage("en", key);

describe("available update search", () => {
  test("matches partial names, versions, manager, repository, and translated badges", () => {
    for (const query of [
      "  CUR  ",
      "8.0",
      "8.1",
      "apt",
      "stable-security",
      "security",
    ]) {
      expect(
        filterAvailableUpdates(updates, query, t).map((update) => update.id),
        query,
      ).toEqual([1]);
    }
    expect(
      filterAvailableUpdates(updates, "kept back", t).map(
        (update) => update.id,
      ),
    ).toEqual([2]);
    const de = (key: string) => translateForLanguage("de", key);
    expect(
      filterAvailableUpdates(
        updates,
        de("pages.systemDetail.keptBack"),
        de,
      ).map((update) => update.id),
    ).toEqual([2]);
  });

  test("handles null fields, literal queries, whitespace, and excluded columns", () => {
    expect(filterAvailableUpdates(updates, "missing", t)).toEqual([]);
    expect(filterAvailableUpdates(updates, "curl|bash", t)).toEqual([]);
    expect(filterAvailableUpdates(updates, "amd64", t)).toEqual([]);
    expect(filterAvailableUpdates(updates, "", t)).toBe(updates);
    expect(filterAvailableUpdates(updates, " \t ", t)).toBe(updates);
    expect(filterAvailableUpdates([], "curl", t)).toEqual([]);
  });

  test("matches inventory summaries by manager and package name", () => {
    const summaries = new Map([
      ["apt\0curl", "command line tool for transferring data"],
      ["apt\0bash", "GNU Bourne Again SHell"],
    ]);
    expect(filterAvailableUpdates(updates, "transferring", t, summaries).map((update) => update.id)).toEqual([1]);
    // bash is a dnf update here, so the apt summary must not match it.
    expect(filterAvailableUpdates(updates, "bourne", t, summaries)).toEqual([]);
    expect(filterAvailableUpdates(updates, "transferring", t)).toEqual([]);
  });

  test("shows and matches the image of a container instead of its state", () => {
    const container = { ...updates[0], packageName: "web", pkgManager: "docker", repository: "ghcr.io/acme/web:latest", currentVersion: "ba9876543210", currentVersionLabel: "26.12.1", newVersion: "0123456789ab", newVersionLabel: "26.12.2" };
    const summaries = new Map([["docker\0web", "Running (healthy)"]]);
    expect(filterAvailableUpdates([container], "acme/web", t, summaries)).toEqual([container]);
    expect(filterAvailableUpdates([container], "running", t, summaries)).toEqual([]);
    const html = renderToStaticMarkup(
      <AvailableUpdatesSection
        system={{ securityCount: 0, keptBackCount: 0, cacheTimestamp: null, isStale: false }}
        updates={[container]} managers={["docker"]} packageSummaries={summaries}
        search="" onSearchChange={() => {}} manager={null} onManagerChange={() => {}}
        onHide={() => {}} onTogglePackage={() => {}} onToggleAllPackages={() => {}}
        selectedPackageNames={[]} selectionDisabled={false} hideBusy={false}
      />,
    );
    expect(html).not.toContain("Running");
    expect(html).toContain('title="ba9876543210">26.12.1<');
    expect(html).toContain('title="0123456789ab">26.12.2<');
    expect(html).not.toContain(">0123456789ab<");
    for (const search of ["26.12.1", "26.12.2", "ba98765", "0123456"]) {
      expect(filterAvailableUpdates([container], search, t, summaries), search).toEqual([container]);
    }
    expect(html.match(/>ghcr\.io\/acme\/web:latest</g)).toHaveLength(1);
  });
});

describe("package manager checks on the system page", () => {
  const render = (pkgManagerCheckedAt: Record<string, string | null>) => renderToStaticMarkup(
    <AvailableUpdatesSection
      system={{ securityCount: 0, keptBackCount: 0, cacheTimestamp: "2026-01-01 03:00:00", pkgManagerCheckedAt, isStale: false }}
      updates={[]} managers={Object.keys(pkgManagerCheckedAt)}
      search="" onSearchChange={() => {}} manager={null} onManagerChange={() => {}}
      onHide={() => {}} onTogglePackage={() => {}} onToggleAllPackages={() => {}}
      selectedPackageNames={[]} selectionDisabled={false} hideBusy={false}
    />,
  );

  test("lists when each was checked and names the one that was not", () => {
    const html = render({ apt: "2026-01-02 03:00:00", docker: "2026-01-01 03:00:00", snap: null });
    expect(html).toContain(">snap not checked<");
    expect(html).toMatch(/title="apt: [^"]*Jan 2, 2026[^"]*\ndocker: [^"]*Jan 1, 2026[^"]*\nsnap: not checked yet"/);
  });

  test("keeps the plain time for a single package manager", () => {
    const html = render({ apt: "2026-01-01 03:00:00" });
    expect(html).toMatch(/title="Jan 1, 2026/);
    expect(html).not.toContain("not checked");
  });
});

describe("preselected updates", () => {
  const curl = { packageName: "curl", pkgManager: "apt", isKeptBack: 0 };
  const kernel = { packageName: "linux", pkgManager: "apt", isKeptBack: 1 };
  const held = { packageName: "firefox", pkgManager: "snap", isKeptBack: 1 };

  test("cover what a normal upgrade installs", () => {
    expect(getPreselectedPackageNames([curl, kernel, held], false)).toEqual(["curl"]);
    expect(getPreselectedPackageNames([curl, kernel, held], true)).toEqual(["curl", "linux"]);
  });

  test("keep the user's choices while new updates are preselected", () => {
    const bash = { packageName: "bash", pkgManager: "apt", isKeptBack: 0 };
    const select = (updates: typeof curl[], choices: Parameters<typeof applyPackageChoices>[2]) =>
      applyPackageChoices(getPreselectedPackageNames(updates, false), updates, choices);

    const choices = addPackageChoices(new Map(), ["curl"], ["linux"]);
    expect(select([curl, kernel], new Map())).toEqual(["curl"]);
    expect(select([curl, kernel], choices)).toEqual(["linux"]);
    expect(select([curl, kernel, bash], choices)).toEqual(["linux", "bash"]);
  });

  test.each([true, false])("stay as they are when full upgrade is set to %s", (fullUpgrade) => {
    const updates = [curl, kernel, held];
    const selected = getPreselectedPackageNames(updates, !fullUpgrade);
    const preselected = getPreselectedPackageNames(updates, fullUpgrade);
    const choices = addPackageChoices(new Map(), preselected, selected);
    expect(applyPackageChoices(preselected, updates, choices)).toEqual(selected);
    expect(isSamePackageSelection(selected, preselected)).toBe(false);
  });

  test("tell a changed selection from the preselected one", () => {
    expect(isSamePackageSelection(["curl", "bash"], ["bash", "curl"])).toBe(true);
    expect(isSamePackageSelection(["curl"], ["bash", "curl"])).toBe(false);
    expect(isSamePackageSelection(["curl", "linux"], ["bash", "curl"])).toBe(false);
  });
});

describe("selection across searches", () => {
  test("selects and deselects matching names while preserving other selections", () => {
    const matches = filterAvailableUpdates(updates, "curl", t);
    const selected = toggleMatchingPackageNames(["bash"], matches);
    expect(selected).toEqual(["bash", "curl"]);
    expect(getPackageSelectionState(selected, matches)).toMatchObject({
      allSelected: true,
      indeterminate: false,
      selectedCount: 1,
    });
    expect(normalizeSelectedPackageNames(selected, updates)).toEqual([
      "bash",
      "curl",
    ]);
    expect(toggleMatchingPackageNames(selected, matches)).toEqual(["bash"]);
    expect(toggleMatchingPackageNames(selected, [])).toEqual(selected);
  });

  test("does not offer pinned packages for selection", () => {
    const pinned = [
      { ...updates[0], packageName: "curl", pkgManager: "pacman", isKeptBack: 1 },
      { ...updates[1], packageName: "bash", pkgManager: "pacman", isKeptBack: 0 },
      { ...updates[1], id: 9, packageName: "held-on-apt", pkgManager: "apt", isKeptBack: 1 },
    ];
    expect(getPackageSelectionState(["curl", "bash"], pinned)).toMatchObject({
      visiblePackageNames: ["bash", "held-on-apt"],
      selectedPackageNames: ["bash"],
    });
    expect(toggleMatchingPackageNames([], pinned)).toEqual(["bash", "held-on-apt"]);
  });

  test("selects partial matches, deduplicates names, and handles disabled state", () => {
    const duplicates = [
      ...updates,
      { ...updates[0], id: 3, pkgManager: "snap" },
    ];
    expect(getPackageSelectionState(["curl"], duplicates)).toMatchObject({
      indeterminate: true,
      totalCount: 2,
    });
    const selected = toggleMatchingPackageNames(["curl"], duplicates);
    expect(selected).toEqual(["curl", "bash"]);
    expect(toggleMatchingPackageNames(selected, duplicates)).toEqual([]);
    expect(
      getPackageSelectionState(selected, duplicates, true).selectionDisabled,
    ).toBe(true);
  });
});

function renderSection(
  search: string,
  selectedPackageNames: string[] = [],
  data = updates,
  selectionDisabled = false,
  manager: string | null = null,
  managers = ["apt", "dnf"],
) {
  return renderToStaticMarkup(
    <AvailableUpdatesSection
      system={{ securityCount: 1, keptBackCount: 1 }}
      updates={data}
      search={search}
      onSearchChange={() => {}}
      managers={managers}
      manager={manager}
      onManagerChange={() => {}}
      selectedPackageNames={selectedPackageNames}
      onHide={() => {}}
      onTogglePackage={() => {}}
      onToggleAllPackages={() => {}}
      selectionDisabled={selectionDisabled}
    />,
  );
}

describe("AvailableUpdatesSection", () => {
  test("renders search and retained selection counts", () => {
    const html = renderSection("curl", ["bash", "curl"]);
    expect(html).toContain('aria-label="Search available updates"');
    expect(html).toContain('aria-label="Clear available update search"');
    expect(html).not.toContain("Showing 1 of 2 updates");
    expect(html).toContain("Selected packages: 2");
    expect(html).toContain(
      "Selected packages outside the current results: 1",
    );
    expect(html).toContain('aria-label="Select curl"');
    expect(html).not.toContain('aria-label="Select bash"');
  });

  test("distinguishes an empty snapshot from no matches and preserves selections", () => {
    const noMatches = renderSection("missing", ["curl"]);
    expect(noMatches).toContain("No updates match your search.");
    expect(noMatches).toContain(
      "Selected packages outside the current results: 1",
    );
    expect(renderSection("", [], [])).toContain("No updates available");
    expect(renderSection("", [], [])).not.toContain("No updates match");
    expect(renderSection("curl", [], [])).toContain("No updates available");
  });

  test("limits the list to one package manager and counts matches per manager", () => {
    const all = renderSection("");
    expect(all).toContain('aria-label="Filter by package manager"');
    expect(all).toMatch(/aria-pressed="true"[^>]*>All<span[^>]*>2</);
    expect(all).toMatch(/aria-pressed="false"[^>]*>apt<span[^>]*>1</);

    const dnf = renderSection("", ["curl"], updates, false, "dnf");
    expect(dnf).toMatch(/aria-pressed="true"[^>]*>dnf<span[^>]*>1</);
    expect(dnf).toContain('aria-label="Select bash"');
    expect(dnf).not.toContain('aria-label="Select curl"');
    // The manager limits the upgrade too, so nothing selected is left out of view.
    expect(dnf).not.toContain("Selected packages outside the current results");
    expect(renderSection("missing", ["curl"], updates, false, "apt"))
      .toContain("Selected packages outside the current results: 1");

    // Search and manager combine; managers without a match stay available.
    const combined = renderSection("curl", [], updates, false, "dnf");
    expect(combined).toContain("No updates match your search.");
    expect(combined).toMatch(/>dnf<span[^>]*>0</);
  });

  test("shows active managers even with one or zero sources of updates", () => {
    const html = renderSection("", [], [updates[0]], false, "dnf");
    expect(html).toMatch(/>apt<span[^>]*>1</);
    expect(html).toMatch(/aria-pressed="true"[^>]*>dnf<span[^>]*>0</);
    expect(html).toContain("No updates match your search.");
    expect(html).not.toContain('aria-label="Select curl"');

    const empty = renderSection("", [], []);
    expect(empty).toMatch(/>apt<span[^>]*>0</);
    expect(empty).toMatch(/>dnf<span[^>]*>0</);
    expect(empty).toContain("No updates available");
  });

  test("offers no manager filter when there is only one active manager", () => {
    expect(renderSection("", [], [updates[0]], false, null, ["apt"])).not.toContain("Filter by package manager");
  });

  test("falls back to all managers when the choice is no longer available", () => {
    expect(resolveManagerFilter(["apt", "dnf"], "dnf")).toBe("dnf");
    expect(resolveManagerFilter(["apt", "snap"], "dnf")).toBeNull();
    expect(resolveManagerFilter(["dnf"], "dnf")).toBeNull();
    expect(resolveManagerFilter(["apt", "dnf"], null)).toBeNull();
    expect(filterByManager(updates, "apt").map((update) => update.id)).toEqual([1]);
    expect(filterByManager(updates, null)).toBe(updates);
  });

  test("keeps update selection disabled while a system operation is busy", () => {
    const html = renderSection("curl", ["curl"], updates, true);
    expect(html).toMatch(/aria-label="Select all packages"[^>]*disabled/);
    expect(html).toMatch(/aria-label="Select curl"[^>]*disabled/);
  });
});
