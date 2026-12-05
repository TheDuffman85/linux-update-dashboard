import { useCallback, useEffect, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import type { System } from "./systems";

export interface DashboardStats {
  total: number;
  upToDate: number;
  needsUpdates: number;
  unreachable: number;
  checkIssues: number;
  totalUpdates: number;
  needsReboot: number;
  servicesNeedRestart: number;
  lifecycleWarnings: number;
}

export function useDashboardStats(hasActiveOps?: boolean) {
  return useQuery({
    queryKey: ["dashboard", "stats"],
    queryFn: () =>
      apiFetch<{ stats: DashboardStats }>("/dashboard/stats").then(
        (r) => r.stats
      ),
    refetchInterval: hasActiveOps ? 3000 : 30_000,
  });
}

export const DASHBOARD_SYSTEMS_QUERY_KEY = ["dashboard", "systems"] as const;

function fetchDashboardSystems() {
  return apiFetch<{ systems: System[] }>("/dashboard/systems?scope=all").then((r) => r.systems);
}

/** Every system in dashboard order, hidden ones included: the dashboard filters them out itself. */
export function useDashboardSystems(hasClientActiveOps?: boolean) {
  return useQuery({
    queryKey: DASHBOARD_SYSTEMS_QUERY_KEY,
    queryFn: fetchDashboardSystems,
    refetchInterval: (query) => {
      const hasServerActiveOps = query.state.data?.some((s) => s.activeOperation);
      return (hasServerActiveOps || hasClientActiveOps) ? 3000 : 30_000;
    },
  });
}

export type DashboardLinkLookup =
  | { status: "pending" }
  | { status: "failed" }
  | { status: "done"; systems: System[] };

/**
 * Starts one lookup for a link: a request of its own, never one that began before it.
 * What it finds goes into the cached list too, unless a later load got there first.
 * `abandon()` drops the lookup when the link is left: `result` then resolves to `null`,
 * and the shared list, whose load the lookup cancelled, is loaded again.
 */
export function startDashboardLinkLookup(queryClient: QueryClient): {
  result: Promise<DashboardLinkLookup | null>;
  abandon: () => void;
} {
  let current = true;
  let settled = false;
  const result = (async (): Promise<DashboardLinkLookup | null> => {
    // A load of the shared list that began earlier must not land after this one and
    // bring back a system this lookup no longer finds.
    await queryClient.cancelQueries({ queryKey: DASHBOARD_SYSTEMS_QUERY_KEY });
    if (!current) return null;
    const startedAt = Date.now();
    let systems: System[];
    try {
      systems = await fetchDashboardSystems();
    } catch {
      if (!current) return null;
      settled = true;
      // The cancelled load may have left the list without data: load it again.
      void queryClient.invalidateQueries({ queryKey: DASHBOARD_SYSTEMS_QUERY_KEY });
      return { status: "failed" };
    }
    if (!current) return null;
    settled = true;
    const cachedAt = queryClient.getQueryState(DASHBOARD_SYSTEMS_QUERY_KEY)?.dataUpdatedAt ?? 0;
    if (cachedAt <= startedAt) queryClient.setQueryData(DASHBOARD_SYSTEMS_QUERY_KEY, systems);
    return { status: "done", systems };
  })();
  const abandon = () => {
    if (!current) return;
    current = false;
    // Left before it ended: the shared load it cancelled would otherwise never come back,
    // and its own answer is dropped. Restart the shared load now, not when that answer comes.
    if (!settled) void queryClient.invalidateQueries({ queryKey: DASHBOARD_SYSTEMS_QUERY_KEY });
  };
  return { result, abandon };
}

/**
 * The systems for a link that acts on what it finds (`redirect=1`), from a request of
 * its own: never the cached list, nor a load that began before the link was opened.
 * `linkKey` names the navigation that opened the link, so going Back or Forward to
 * another such link looks again; `null` when there is no link to look up. What the
 * lookup finds refreshes the cached list too.
 */
export function useDashboardLinkLookup(linkKey: string | null): {
  lookup: DashboardLinkLookup | null;
  retry: () => void;
} {
  const queryClient = useQueryClient();
  const [attempt, setAttempt] = useState(0);
  const requestKey = linkKey === null ? null : `${linkKey}#${attempt}`;
  const [result, setResult] = useState<{ requestKey: string; lookup: DashboardLinkLookup } | null>(null);
  useEffect(() => {
    if (requestKey === null) return;
    // A request for a link that was left, or retried, is dropped.
    const lookup = startDashboardLinkLookup(queryClient);
    void lookup.result.then((found) => {
      if (found) setResult({ requestKey, lookup: found });
    });
    return lookup.abandon;
  }, [requestKey, queryClient]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  if (requestKey === null) return { lookup: null, retry };
  // What an earlier link or attempt found never counts for this one.
  return { lookup: result?.requestKey === requestKey ? result.lookup : { status: "pending" }, retry };
}
