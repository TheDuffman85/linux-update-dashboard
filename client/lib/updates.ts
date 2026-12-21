import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, pollJob } from "./client";
import type { ToastType } from "../context/ToastContext";
import type { System } from "./systems";

export type DefaultUpgradeModeOverride = "standard" | "aggressive";
/** An available update that an Upgrade All run leaves out. */
export type ExcludedPackage = { pkgManager: string; packageName: string };
export type CheckUpdatesResult = {
  updateCount: number;
  securityCount?: number;
  keptBackCount?: number;
  status?: "success" | "warning" | "failed" | "cancelled";
  error?: string | null;
};
export const LOST_UPGRADE_JOB_RECOVERY_OUTPUT =
  "The backend restarted before the job result could be read. Dashboard state was resynced from the server.";

export function getCheckResultToast(data: CheckUpdatesResult): { message: string; type: ToastType } {
  if (data.status === "cancelled") {
    return { message: "Check cancelled", type: "info" };
  }
  if (data.status === "failed") {
    return {
      message: data.error ? `Check failed: ${data.error}` : "Check failed",
      type: "danger",
    };
  }
  if (data.status === "warning") {
    return {
      message: `Check completed with warnings: ${data.updateCount} update${data.updateCount !== 1 ? "s" : ""} found`,
      type: "info",
    };
  }
  return {
    message: `Check complete: ${data.updateCount} update${data.updateCount !== 1 ? "s" : ""} found`,
    type: data.updateCount === 0 ? "success" : "info",
  };
}

async function invalidateSystemOperationQueries(qc: QueryClient, systemId: number): Promise<void> {
  await qc.invalidateQueries({ queryKey: ["system", systemId] });
  await qc.invalidateQueries({ queryKey: ["systems"] });
  await qc.invalidateQueries({ queryKey: ["dashboard"] });
}

export async function recoverLostUpgradeJob<T extends { status: string; output: string }>(
  qc: QueryClient,
  systemId: number,
  result: Partial<T> = {},
): Promise<T> {
  await invalidateSystemOperationQueries(qc, systemId);
  return {
    ...result,
    status: "warning",
    output: LOST_UPGRADE_JOB_RECOVERY_OUTPUT,
  } as T;
}

export function useCheckUpdates() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (systemId: number) => {
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(
        `/systems/${systemId}/check`,
        { method: "POST" }
      );
      return pollJob<CheckUpdatesResult>(jobId);
    },
    onSettled: async (_data, _error, systemId) => {
      if (systemId !== undefined) {
        await invalidateSystemOperationQueries(qc, systemId);
      }
    },
  });
}

export function useCancelOperation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (systemId: number) =>
      apiFetch<{ status: string }>(`/systems/${systemId}/cancel`, {
        method: "POST",
      }),
    onSettled: async (_data, _error, systemId) => {
      if (systemId !== undefined) {
        await invalidateSystemOperationQueries(qc, systemId);
      }
    },
  });
}

export function useUpgradeAll() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: number | {
      systemId: number;
      defaultUpgradeModeOverride?: DefaultUpgradeModeOverride;
      /** Upgrades only the packages of this manager. */
      pkgManager?: string;
    }) => {
      const systemId = typeof vars === "number" ? vars : vars.systemId;
      const defaultUpgradeModeOverride =
        typeof vars === "number" ? undefined : vars.defaultUpgradeModeOverride;
      const pkgManager = typeof vars === "number" ? undefined : vars.pkgManager;
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(
        `/systems/${systemId}/upgrade`,
        {
          method: "POST",
          body: defaultUpgradeModeOverride || pkgManager
            ? JSON.stringify({ defaultUpgradeModeOverride, pkgManager })
            : undefined,
        }
      );
      return pollJob<{ status: string; output: string }>(jobId, 3000, 300, {
        recoverMissingJob: () => recoverLostUpgradeJob(qc, systemId),
      });
    },
    onSettled: async (_data, _error, vars) => {
      const systemId = typeof vars === "number" ? vars : vars?.systemId;
      if (systemId !== undefined) {
        await invalidateSystemOperationQueries(qc, systemId);
      }
    },
  });
}

export function useAutoremove() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (systemId: number) => {
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(
        `/systems/${systemId}/autoremove`,
        { method: "POST" }
      );
      return pollJob<{ status: string; output: string }>(jobId, 3000, 300, {
        recoverMissingJob: () => recoverLostUpgradeJob(qc, systemId),
      });
    },
    onSettled: async (_data, _error, systemId) => {
      if (systemId !== undefined) {
        await invalidateSystemOperationQueries(qc, systemId);
      }
    },
  });
}

export interface BulkMaintenanceResult {
  systemId: number;
  status: "success" | "warning" | "failed" | "cancelled";
  output: string;
}

/** A system chosen for maintenance, with the machine it was at that time. */
export type MaintenanceTarget = Pick<System, "id" | "connectionKey">;

/**
 * Runs a maintenance action on several systems and resolves with the result of each, or
 * with null when the backend restarted before the results could be read.
 */
function useBulkMaintenance(path: string, maxAttempts = 1200) {
  const qc = useQueryClient();
  const refreshSystems = () => Promise.all(
    ["system", "systems", "dashboard"].map((key) => qc.invalidateQueries({ queryKey: [key] })),
  );
  return useMutation({
    mutationFn: async (targets: MaintenanceTarget[]): Promise<BulkMaintenanceResult[] | null> => {
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(path, {
        method: "POST",
        // The server leaves a system out when it is another machine by now.
        body: JSON.stringify({
          systemIds: targets.map(({ id }) => id),
          connectionKeys: Object.fromEntries(targets.map(({ id, connectionKey }) => [id, connectionKey])),
        }),
      });
      // The operations have started by now, so the cards can show them.
      void refreshSystems();
      const { results } = await pollJob<{ results: BulkMaintenanceResult[] | null }>(jobId, 3000, maxAttempts, {
        recoverMissingJob: () => ({ results: null }),
      });
      return results;
    },
    onSettled: refreshSystems,
  });
}

export function useAutoremoveAll() {
  return useBulkMaintenance("/systems/autoremove-all");
}

export function useRebootAll() {
  // Each priority waits until the systems before it are back, so allow 12 hours.
  return useBulkMaintenance("/systems/reboot-all", 14_400);
}

const TRACKED_BATCH_KEY = ["trackedUpgradeBatchId"] as const;
const TRACKED_BATCH_STORAGE = "ludash.dashboard.tracked-upgrade-batch";

function readTrackedBatchId(): number | null {
  try {
    const id = Number(window.sessionStorage.getItem(TRACKED_BATCH_STORAGE));
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

function trackUpgradeBatch(qc: QueryClient, batchId: number | null) {
  qc.setQueryData(TRACKED_BATCH_KEY, batchId);
  try {
    if (batchId === null) window.sessionStorage.removeItem(TRACKED_BATCH_STORAGE);
    else window.sessionStorage.setItem(TRACKED_BATCH_STORAGE, String(batchId));
  } catch {
    // The query cache keeps the batch available during navigation in this tab.
  }
}

export type UpgradeBatchProgress = {
  total: number;
  finished: number;
  failed: number;
  /** Server timestamps; completedAt is set once every upgrade has finished. */
  startedAt: string | null;
  completedAt: string | null;
  systems: Array<{ id: number; name: string; status: string }>;
};

export function useTrackedUpgradeBatch() {
  const qc = useQueryClient();
  const { data: batchId } = useQuery({
    queryKey: TRACKED_BATCH_KEY,
    queryFn: readTrackedBatchId,
    initialData: readTrackedBatchId,
    enabled: false,
  });
  const progress = useQuery({
    queryKey: ["upgradeBatchProgress", batchId],
    queryFn: () => apiFetch<UpgradeBatchProgress>(
      `/dashboard/upgrade-batches/${batchId}/progress`,
    ),
    enabled: batchId != null,
    refetchInterval: ({ state: { data, error } }) => {
      if (error instanceof ApiError && error.status === 404) return false;
      return data && data.finished === data.total ? false : 3000;
    },
  });
  return { batchId, progress, dismiss: () => trackUpgradeBatch(qc, null) };
}

export function useUpgradeAllBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (batch: {
      items: Array<{
        systemId: number;
        defaultUpgradeModeOverride?: DefaultUpgradeModeOverride;
        excludedPackages?: ExcludedPackage[];
        /** Upgrades only the packages of this manager. */
        pkgManager?: string;
      }>;
    }) =>
      apiFetch<{ status: string; batchId: number }>("/systems/upgrade-all", {
        method: "POST",
        body: JSON.stringify(batch),
      }),
    onSuccess: async ({ batchId }) => {
      trackUpgradeBatch(qc, batchId);
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useUpgradePackage() {
  const upgradePackages = useUpgradePackages();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      systemId,
      packageName,
    }: {
      systemId: number;
      packageName: string;
    }) => {
      const result = await upgradePackages.mutateAsync({
        systemId,
        packageNames: [packageName],
      });
      return {
        ...result,
        package: packageName,
      };
    },
    onSettled: async (_data, _error, vars) => {
      if (vars) {
        await invalidateSystemOperationQueries(qc, vars.systemId);
      }
    },
  });
}

export function useUpgradePackages() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      systemId,
      packageNames,
      pkgManager,
    }: {
      systemId: number;
      packageNames: string[];
      /** Upgrades only packages of this manager. */
      pkgManager?: string;
    }) => {
      const { jobId } = await apiFetch<{ status: string; jobId: string }>(
        `/systems/${systemId}/upgrade-packages`,
        {
          method: "POST",
          body: JSON.stringify({ packageNames, pkgManager }),
        }
      );
      return pollJob<{ status: string; packageCount: number; packages: string[]; output: string }>(jobId, 3000, 300, {
        recoverMissingJob: () =>
          recoverLostUpgradeJob<{
            status: string;
            packageCount: number;
            packages: string[];
            output: string;
          }>(qc, systemId, {
            packageCount: packageNames.length,
            packages: packageNames,
          }),
      });
    },
    onSettled: async (_data, _error, vars) => {
      if (vars) {
        await invalidateSystemOperationQueries(qc, vars.systemId);
      }
    },
  });
}

export function useHideUpdate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      systemId,
      pkgManager,
      packageName,
      newVersion,
    }: {
      systemId: number;
      pkgManager: string;
      packageName: string;
      newVersion: string;
    }) =>
      apiFetch(`/systems/${systemId}/hidden-updates`, {
        method: "POST",
        body: JSON.stringify({ pkgManager, packageName, newVersion }),
      }),
    onSuccess: async (_data, vars) => {
      await qc.invalidateQueries({ queryKey: ["system", vars.systemId] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useUnhideUpdate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      systemId,
      hiddenUpdateId,
    }: {
      systemId: number;
      hiddenUpdateId: number;
    }) =>
      apiFetch(`/systems/${systemId}/hidden-updates/${hiddenUpdateId}`, {
        method: "DELETE",
      }),
    onSuccess: async (_data, vars) => {
      await qc.invalidateQueries({ queryKey: ["system", vars.systemId] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useRefreshCache() {
  const qc = useQueryClient();
  return useMutation({
    // Without systems, all of them are refreshed.
    mutationFn: (systemIds?: number[]) =>
      apiFetch<{ status: string }>("/cache/refresh", {
        method: "POST",
        body: systemIds ? JSON.stringify({ systemIds }) : undefined,
      }),
    onSuccess: async () => {
      // Invalidate immediately — the server has already set activeOperation
      // on each system, so the refetch will show "Checking..." state on cards.
      // The dashboard's 3-second polling (triggered by activeOperation) then
      // picks up results as each check completes.
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}
