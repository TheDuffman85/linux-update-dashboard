import { hasCheckIssue, hasLifecycleWarning, isSystemUpToDate } from "./system-status";
import { filterSystems, findSystemsByHost } from "./system-search";
import type { System } from "./systems";

/**
 * Dashboard status filters, usable in the system search as `is:<filter>`
 * (or `-is:<filter>` to exclude). The predicates mirror the counts returned
 * by `/api/dashboard/stats`, so clicking a stat card shows exactly the
 * systems it counts. `is:hidden` has no card: it lists the hidden systems,
 * which the cards do not count.
 */
export type DashboardStatusFilter =
  | "uptodate"
  | "updates"
  | "reboot"
  | "restart"
  | "os-warning"
  | "issues"
  | "unreachable"
  | "hidden";

type FilterableSystem = Pick<System, "updateCount" | "isReachable" | "needsReboot" | "osLifecycleStatus" | "lastCheck"> &
  Partial<Pick<System, "serviceRestartCount" | "hidden">>;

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
};

const FILTER_TOKEN = /^(-?)is:([a-z-]+)$/i;
const HOST_TOKEN = /^host:(.+)$/i;

const FILTER_PREDICATES: Record<DashboardStatusFilter, (system: FilterableSystem) => boolean> = {
  uptodate: isSystemUpToDate,
  updates: (s) => s.updateCount > 0 && !hasCheckIssue(s),
  reboot: (s) => s.needsReboot === 1,
  restart: (s) => (s.serviceRestartCount ?? 0) > 0,
  "os-warning": hasLifecycleWarning,
  issues: hasCheckIssue,
  unreachable: (s) => s.isReachable === -1,
  hidden: (s) => s.hidden === 1,
};

export interface ParsedDashboardSearch {
  filters: Array<{ filter: DashboardStatusFilter; negated: boolean }>;
  /** `host:<hostname>` values: exact, case-insensitive hostname or `hostname:port` matches. */
  hosts: string[];
  text: string;
}

/**
 * Splits `is:` filter and `host:` tokens from the free-text part of a search.
 * Unknown `is:` values stay text.
 */
export function parseDashboardSearch(search: string): ParsedDashboardSearch {
  const filters: ParsedDashboardSearch["filters"] = [];
  const hosts: string[] = [];
  const text: string[] = [];
  for (const token of search.trim().split(/\s+/)) {
    if (!token) continue;
    const match = FILTER_TOKEN.exec(token);
    const filter = match ? FILTER_ALIASES[match[2].toLowerCase()] : undefined;
    const host = HOST_TOKEN.exec(token)?.[1];
    if (match && filter) filters.push({ filter, negated: match[1] === "-" });
    else if (host) hosts.push(host);
    else text.push(token);
  }
  return { filters, hosts, text: text.join(" ") };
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
): T[] {
  const { filters, hosts, text } = parseDashboardSearch(search);
  const byStatus = filterSystemsByStatus(systems, filters);
  const byHost = hosts.length === 0
    ? byStatus
    : byStatus.filter((system) => hosts.some((host) => findSystemsByHost([system], host).length > 0));
  return filterSystems(byHost, text, t);
}

export function filterSystemsByStatus<T extends FilterableSystem>(
  systems: T[],
  filters: ParsedDashboardSearch["filters"],
): T[] {
  if (filters.length === 0) return systems;
  return systems.filter((system) =>
    filters.every(({ filter, negated }) => FILTER_PREDICATES[filter](system) !== negated),
  );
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
  const rest = [...hosts.map((host) => `host:${host}`), text].filter(Boolean).join(" ");
  if (filter === null || isDashboardStatusFilterActive(search, filter)) return rest;
  return [`is:${filter}`, rest].filter(Boolean).join(" ");
}
