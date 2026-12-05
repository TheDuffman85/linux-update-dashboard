import * as systemService from "./system-service";
import type { LastCheckSummary } from "./update-service";

export type DisplayedHostKeyStatus = "verified" | "verification_disabled" | "needs_approval";

function isHostKeyFailure(summary: LastCheckSummary | null | undefined): boolean {
  const error = summary?.error ?? "";
  return /HostKeyVerificationError|SSH host key approval required|SSH host key verification failed/i.test(
    error
  );
}

/**
 * The host key status a system list shows: its configured status, or
 * `needs_approval` when the last check failed on the host key and no key was
 * trusted since.
 */
export function deriveDisplayedHostKeyStatus(
  system: Record<string, unknown>,
  lastCheck: LastCheckSummary | null | undefined
): DisplayedHostKeyStatus {
  const baseStatus = systemService.deriveConnectionHostKeyStatus({
    id: system.id as number | undefined,
    hostKeyVerificationEnabled: system.hostKeyVerificationEnabled as number | null,
    trustedHostKey: system.trustedHostKey as string | null,
    proxyJumpSystemId: system.proxyJumpSystemId as number | null,
  });

  if (baseStatus === "verification_disabled" || !isHostKeyFailure(lastCheck)) {
    return baseStatus;
  }

  const trustedAt =
    typeof system.hostKeyTrustedAt === "string" ? system.hostKeyTrustedAt : null;
  const checkCompletedAt =
    typeof lastCheck?.completedAt === "string" ? lastCheck.completedAt : null;

  if (trustedAt && checkCompletedAt && trustedAt > checkCompletedAt) {
    return baseStatus;
  }

  return "needs_approval";
}
