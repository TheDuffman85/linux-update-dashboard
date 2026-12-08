import { hasCheckIssue, hasLifecycleWarning, isSystemUpToDate } from "./system-status";
import { filterSystems, findSystemsByHost } from "./system-search";
import type { System } from "./systems";

/**
 * Dashboard status filters, usable in the system search as `is:<filter>`
 * (or `-is:<filter>` to exclude). The predicates mirror the counts returned
 * by `/api/dashboard/stats`, so clicking a stat card shows exactly the
 * systems it counts. `is:hidden` has no card: it lists the hidden systems,
 * which the cards do not count. `is:hostkey` (a host key that needs approval
 * or is not verified) and `is:pkg-issue` (a package manager issue) have no
 * card either. `is:running` (an operation running or queued) is counted on
 * the client, since the stats do not include it.
 */
export type DashboardStatusFilter =
  | "uptodate"
  | "updates"
  | "reboot"
  | "restart"
  | "os-warning"
  | "issues"
  | "unreachable"
  | "hidden"
  | "hostkey"
  | "pkg-issue"
  | "running";

type FilterableSystem = Pick<System, "updateCount" | "isReachable" | "needsReboot" | "osLifecycleStatus" | "lastCheck"> &
  Partial<Pick<System, "id" | "serviceRestartCount" | "hidden" | "hostKeyStatus" | "packageIssueCount" | "activeOperation">>;

/** A manual running filter follows live operations. Upgrade All follows its submitted systems. */
export interface RunningSelection {
  mode: "live" | "batch";
  ids: ReadonlySet<number>;
}

const FILTER_ALIASES: Record<string, DashboardStatusFilter> = {
  uptodate: "uptodate",
  "up-to-date": "uptodate",
  updates: "updates",
  outdated: "updates",
  reboot: "reboot",
  restart: "restart",
  "service-restart": "restart",
  "os-warning": "os-warning",
  lifecycle: "os-warning",
  issues: "issues",
  "check-issues": "issues",
  unreachable: "unreachable",
  offline: "unreachable",
  hidden: "hidden",
  hostkey: "hostkey",
  "host-key": "hostkey",
  "pkg-issue": "pkg-issue",
  "pkg-issues": "pkg-issue",
  "package-issue": "pkg-issue",
  "package-issues": "pkg-issue",
  running: "running",
  active: "running",
};

const FILTER_TOKEN = /^(-?)is:([a-z-]+)$/i;
const HOST_TOKEN = /^host:(.+)$/i;
// A term in double quotes is text, whatever it looks like: `"host:prod"` finds a system named so.
const QUOTED_TOKEN = /^"(.+)"$/;

const FILTER_PREDICATES: Record<DashboardStatusFilter, (system: FilterableSystem) => boolean> = {
  uptodate: isSystemUpToDate,
  updates: (s) => s.updateCount > 0 && !hasCheckIssue(s),
  reboot: (s) => s.needsReboot === 1,
  restart: (s) => (s.serviceRestartCount ?? 0) > 0,
  "os-warning": hasLifecycleWarning,
  issues: hasCheckIssue,
  unreachable: (s) => s.isReachable === -1,
  hidden: (s) => s.hidden === 1,
  // A system without a status yet is not flagged.
  hostkey: (s) => s.hostKeyStatus === "needs_approval" || s.hostKeyStatus === "verification_disabled",
  "pkg-issue": (s) => (s.packageIssueCount ?? 0) > 0,
  // Queued Upgrade All items count too: the server reports them as an operation.
  running: (s) => !!s.activeOperation,
};

export interface ParsedDashboardSearch {
  filters: Array<{ filter: DashboardStatusFilter; negated: boolean }>;
  /** `host:<hostname>` values: exact, case-insensitive hostname or `hostname:port` matches. */
  hosts: string[];
  text: string;
}

/**
 * Splits `is:` filter and `host:` tokens from the free-text part of a search.
 * Unknown `is:` values stay text, and so does any term in double quotes.
 */
export function parseDashboardSearch(search: string): ParsedDashboardSearch {
  const filters: ParsedDashboardSearch["filters"] = [];
  const hosts: string[] = [];
  const text: string[] = [];
  for (const token of search.trim().split(/\s+/)) {
    if (!token) continue;
    const quoted = QUOTED_TOKEN.exec(token)?.[1];
    if (quoted !== undefined) {
      text.push(quoted);
      continue;
    }
    const match = FILTER_TOKEN.exec(token);
    const alias = match?.[2].toLowerCase();
    // Own keys only: `is:constructor` must not find Object.prototype.constructor.
    const filter = alias !== undefined && Object.hasOwn(FILTER_ALIASES, alias) ? FILTER_ALIASES[alias] : undefined;
    const host = HOST_TOKEN.exec(token)?.[1];
    if (match && filter) filters.push({ filter, negated: match[1] === "-" });
    else if (host) hosts.push(host);
    else text.push(token);
  }
  return { filters, hosts, text: text.join(" ") };
}

/**
 * Writes plain text as search terms that match it as text: a term the search
 * would read as a filter, a `host:` lookup or a quoted term is put in quotes.
 */
export function quoteDashboardSearchText(text: string): string {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => (parseDashboardSearch(term).text === term ? term : `"${term}"`))
    .join(" ");
}

/**
 * Whether a search looks for hidden systems as well. A name or host search
 * finds them, and so does `is:hidden`; status filters alone do not, so a
 * status card's filter shows the systems the card counts.
 */
export function dashboardSearchIncludesHidden(search: string): boolean {
  const { filters, hosts, text } = parseDashboardSearch(search);
  return (
    text.length > 0 ||
    hosts.length > 0 ||
    filters.some(({ filter, negated }) => filter === "hidden" && !negated)
  );
}

type DashboardSearchableSystem = FilterableSystem & Parameters<typeof filterSystems>[0][number];

/** Applies a whole dashboard search: status filters, `host:` lookups (any of them), then text. */
export function filterDashboardSystems<T extends DashboardSearchableSystem>(
  systems: T[],
  search: string,
  t: Parameters<typeof filterSystems>[2],
  runningSelection?: RunningSelection,
): T[] {
  const { filters, hosts, text } = parseDashboardSearch(search);
  const byStatus = filterSystemsByStatus(systems, filters, runningSelection);
  const byHost = hosts.length === 0
    ? byStatus
    : byStatus.filter((system) => hosts.some((host) => findSystemsByHost([system], host).length > 0));
  return filterSystems(byHost, text, t);
}

export function filterSystemsByStatus<T extends FilterableSystem>(
  systems: T[],
  filters: ParsedDashboardSearch["filters"],
  runningSelection?: RunningSelection,
): T[] {
  if (filters.length === 0) return systems;
  return systems.filter((system) =>
    filters.every(({ filter, negated }) => {
      if (filter === "running" && !negated && runningSelection) {
        if (system.id !== undefined && runningSelection.ids.has(system.id)) return true;
        if (runningSelection.mode === "batch") return false;
      }
      return FILTER_PREDICATES[filter](system) !== negated;
    }),
  );
}

/** Keep completed systems visible until the operator removes the running filter. */
export function updateRunningSelection(
  current: RunningSelection,
  { filtering, wasFiltering, runningIds }: { filtering: boolean; wasFiltering: boolean; runningIds: readonly number[] },
): RunningSelection {
  if (!filtering) return wasFiltering ? { mode: "live", ids: new Set() } : current;
  if (current.mode === "batch") return current;
  const added = runningIds.filter((id) => !current.ids.has(id));
  return added.length === 0 ? current : { mode: "live", ids: new Set([...current.ids, ...added]) };
}

/** Whether a search filters for running systems (`is:running`, not `-is:running`). */
export function dashboardSearchFiltersRunning(search: string): boolean {
  return parseDashboardSearch(search).filters.some(({ filter, negated }) => filter === "running" && !negated);
}

export function isDashboardStatusFilterActive(search: string, filter: DashboardStatusFilter): boolean {
  const { filters } = parseDashboardSearch(search);
  return filters.length === 1 && filters[0].filter === filter && !filters[0].negated;
}

/**
 * Stat card click: show only systems matching `filter` (replacing any other
 * status filters), or remove it when it is already the active one. Passing
 * `null` clears all status filters. Free-text search terms are kept.
 */
export function toggleDashboardStatusFilter(search: string, filter: DashboardStatusFilter | null): string {
  const { hosts, text } = parseDashboardSearch(search);
  const rest = [...hosts.map((host) => `host:${host}`), quoteDashboardSearchText(text)].filter(Boolean).join(" ");
  if (filter === null || isDashboardStatusFilterActive(search, filter)) return rest;
  return [`is:${filter}`, rest].filter(Boolean).join(" ");
}
