import type { ActiveOperation, DashboardGroup, LastCheckSummary } from "./systems";
import { getDashboardGroupScript } from "./group-scripts";

type OsLifecycleStatus = "supported" | "support_ending" | "support_ended" | "approaching_eol" | "eol" | "unknown" | "disabled";

export type SystemUpdateState =
  | "upgrading"
  | "maintaining"
  | "rebooting"
  | "reboot_queued"
  | "checking"
  | "unreachable"
  | "check_failed"
  | "check_warning"
  | "updates_available"
  | "eol"
  | "up_to_date"
  | "partly_checked"
  | "unchecked";

type SystemStatusInput = {
  isReachable: number;
  updateCount: number;
  osLifecycleStatus?: OsLifecycleStatus;
  lastCheck: LastCheckSummary | null;
  pkgManagerCheckedAt?: Record<string, string | null>;
  activeOperation?: ActiveOperation | null;
};

type DeriveOptions = {
  upgrading?: boolean;
  checking?: boolean;
};

export type UpdatesPanelState =
  | { kind: "check_failed"; title: string; message: string; error: string | null }
  | { kind: "check_warning"; title: string; message: string; error: string | null }
  | { kind: "updates_available" }
  | { kind: "up_to_date" };

const HOST_KEY_VERIFICATION_ERROR_RE =
  /HostKeyV(?:erification|arification)Error|SSH host key approval required|SSH host key verification failed/i;

export function hasCheckIssue(system: { lastCheck?: LastCheckSummary | null }): boolean {
  return system.lastCheck?.status === "failed" || system.lastCheck?.status === "warning";
}

export function hasLifecycleWarning(system: { osLifecycleStatus?: OsLifecycleStatus }): boolean {
  return (
    system.osLifecycleStatus === "eol" ||
    system.osLifecycleStatus === "approaching_eol" ||
    system.osLifecycleStatus === "support_ending" ||
    system.osLifecycleStatus === "support_ended"
  );
}

type ManagerChecks = Pick<SystemStatusInput, "pkgManagerCheckedAt">;

function hasUncheckedManager(system: ManagerChecks): boolean {
  return Object.values(system.pkgManagerCheckedAt ?? {}).includes(null);
}

/**
 * The package managers that are still to be checked on a system where others were. Empty when
 * none was checked, as the whole system is unchecked then.
 */
export function getUncheckedManagers(system: ManagerChecks): string[] {
  const checks = Object.entries(system.pkgManagerCheckedAt ?? {});
  const unchecked = checks.filter(([, checkedAt]) => checkedAt === null).map(([name]) => name);
  return unchecked.length < checks.length ? unchecked : [];
}

/**
 * Patch status, not support status: a release that still receives updates counts as
 * up to date even with a lifecycle warning. Only EOL is excluded, because a system
 * with no updates available may simply have no more patches coming. A package manager
 * that was never checked may have updates that nobody knows of yet.
 * Mirrors the `upToDate` count in `/api/dashboard/stats`.
 */
export function isSystemUpToDate(
  system: Pick<SystemStatusInput, "isReachable" | "updateCount" | "osLifecycleStatus" | "lastCheck" | "pkgManagerCheckedAt">,
): boolean {
  return (
    system.updateCount === 0 &&
    system.isReachable === 1 &&
    !hasCheckIssue(system) &&
    system.osLifecycleStatus !== "eol" &&
    !hasUncheckedManager(system)
  );
}

export function isPostUpgradeRecheck(activeOperation: ActiveOperation | null | undefined): boolean {
  return activeOperation?.phase === "rechecking" && activeOperation.type.includes("upgrade");
}

export function isPostAutoremoveRecheck(activeOperation: ActiveOperation | null | undefined): boolean {
  return activeOperation?.phase === "rechecking" && activeOperation.type === "autoremove";
}

export function shouldClearLocalUpgrade(activeOperation: ActiveOperation | null | undefined): boolean {
  return !activeOperation || isPostUpgradeRecheck(activeOperation);
}

export function isHostKeyVerificationErrorMessage(message: string | null | undefined): boolean {
  return HOST_KEY_VERIFICATION_ERROR_RE.test(message ?? "");
}

export function hasHostKeyVerificationError(lastCheck: LastCheckSummary | null | undefined): boolean {
  return isHostKeyVerificationErrorMessage(lastCheck?.error);
}

export function omitHostKeyVerificationErrorFromUpdatesPanelState(
  state: UpdatesPanelState | null,
): UpdatesPanelState | null {
  if (!state || (state.kind !== "check_failed" && state.kind !== "check_warning")) return state;
  if (!isHostKeyVerificationErrorMessage(state.error)) return state;

  const remainingErrors = (state.error ?? "")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => !isHostKeyVerificationErrorMessage(block));

  if (remainingErrors.length === 0) return null;
  return { ...state, error: remainingErrors.join("\n\n") };
}

export function deriveSystemUpdateState(
  system: SystemStatusInput,
  options?: DeriveOptions,
): SystemUpdateState {
  const activeType = system.activeOperation?.type;
  if (options?.checking || activeType === "check" || isPostUpgradeRecheck(system.activeOperation) || isPostAutoremoveRecheck(system.activeOperation)) return "checking";
  // A group script's host is often not one of the systems being upgraded.
  if (activeType === "group_pre_upgrade" || activeType === "group_post_upgrade") return "maintaining";
  if (options?.upgrading || activeType?.includes("upgrade")) return "upgrading";
  if (activeType === "autoremove" || activeType === "custom_action") return "maintaining";
  // A bulk reboot goes by priority, so a system can wait for its turn.
  if (activeType === "reboot") return system.activeOperation?.phase === "queued" ? "reboot_queued" : "rebooting";
  if (system.isReachable === -1) return "unreachable";
  if (system.lastCheck?.status === "failed") return "check_failed";
  if (system.lastCheck?.status === "warning") return "check_warning";
  if (system.updateCount > 0) return "updates_available";
  if (system.osLifecycleStatus === "eol") return "eol";
  if (system.isReachable !== 1) return "unchecked";
  if (!hasUncheckedManager(system)) return "up_to_date";
  return getUncheckedManagers(system).length > 0 ? "partly_checked" : "unchecked";
}

export function getSystemStatusDotClass(state: SystemUpdateState): string {
  if (state === "check_failed" || state === "unreachable" || state === "eol") return "bg-red-500";
  if (state === "check_warning" || state === "updates_available") return "bg-amber-500";
  if (state === "up_to_date") return "bg-green-500";
  if (["upgrading", "maintaining", "rebooting", "reboot_queued", "checking"].includes(state)) return "bg-blue-500";
  return "bg-slate-400";
}

export function getUpdatesPanelState(
  system: Pick<SystemStatusInput, "lastCheck">,
  updatesCount: number,
): UpdatesPanelState {
  if (system.lastCheck?.status === "failed") {
    return {
      kind: "check_failed",
      title: "Update check failed",
      message: "The latest update check did not complete, so the package list may be unavailable.",
      error: system.lastCheck.error,
    };
  }

  if (system.lastCheck?.status === "warning") {
    return {
      kind: "check_warning",
      title: "Update check completed with warnings",
      message: updatesCount > 0
        ? "Showing the updates that were found before one or more package manager checks failed."
        : "One or more package manager checks failed, so this result may be incomplete.",
      error: system.lastCheck.error,
    };
  }

  return updatesCount > 0 ? { kind: "updates_available" } : { kind: "up_to_date" };
}

/**
 * True while the group shows its recovery warning: its post-upgrade script still has
 * to run, or work it lost track of holds back batches that run its scripts. The
 * warning must stay visible even when none of the group's systems are shown, since
 * batches also upgrade hidden systems.
 */
export function hasGroupRecoveryWarning(group: DashboardGroup): boolean {
  const hasPost = !!getDashboardGroupScript(group, "post");
  const hasPre = !!getDashboardGroupScript(group, "pre");
  if (!!group.postUpgradePendingAt && hasPost) return true;
  return (group.upgradeUnknownSystems?.length ?? 0) > 0 && (hasPre || hasPost);
}
