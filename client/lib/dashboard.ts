import { useQuery } from "@tanstack/react-query";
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

/** Every system in dashboard order, hidden ones included: the dashboard filters them out itself. */
export function useDashboardSystems(hasClientActiveOps?: boolean) {
  return useQuery({
    queryKey: ["dashboard", "systems"],
    queryFn: () =>
      apiFetch<{ systems: System[] }>("/dashboard/systems?scope=all").then(
        (r) => r.systems
      ),
    refetchInterval: (query) => {
      const hasServerActiveOps = query.state.data?.some((s) => s.activeOperation);
      return (hasServerActiveOps || hasClientActiveOps) ? 3000 : 30_000;
    },
  });
}
