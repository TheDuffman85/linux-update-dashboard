import { describe, expect, test } from "vitest";
import {
  deriveSystemUpdateState,
  getSystemStatusDotClass,
  getUncheckedManagers,
  getUpdatesPanelState,
  hasHostKeyVerificationError,
  isHostKeyVerificationErrorMessage,
  isSystemUpToDate,
  omitHostKeyVerificationErrorFromUpdatesPanelState,
  shouldClearLocalUpgrade,
} from "../../client/lib/system-status";
import type { ActiveOperation, LastCheckSummary } from "../../client/lib/systems";

function makeLastCheck(status: LastCheckSummary["status"], error: string | null = null): LastCheckSummary {
  return {
    status,
    error,
    startedAt: "2026-01-01 10:00:00",
    completedAt: "2026-01-01 10:01:00",
  };
}

function makeSystem(overrides?: {
  isReachable?: number;
  updateCount?: number;
  osLifecycleStatus?: "supported" | "support_ending" | "support_ended" | "approaching_eol" | "eol" | "unknown";
  lastCheck?: LastCheckSummary | null;
  activeOperation?: ActiveOperation | null;
  pkgManagerCheckedAt?: Record<string, string | null>;
}) {
  return {
    isReachable: overrides?.isReachable ?? 1,
    updateCount: overrides?.updateCount ?? 0,
    osLifecycleStatus: overrides?.osLifecycleStatus,
    lastCheck: overrides?.lastCheck ?? null,
    activeOperation: overrides?.activeOperation ?? null,
    pkgManagerCheckedAt: overrides?.pkgManagerCheckedAt,
  };
}

describe("package managers that were not checked", () => {
  const at = "2026-01-01 10:00:00";

  test.each([
    ["all checked", { apt: at, snap: at }, "up_to_date", true, []],
    ["some checked", { apt: at, docker: null, snap: null }, "partly_checked", false, ["docker", "snap"]],
    ["none checked", { apt: null, snap: null }, "unchecked", false, []],
    ["no package managers", {}, "up_to_date", true, []],
    ["not reported by the server", undefined, "up_to_date", true, []],
  ])("%s", (_name, pkgManagerCheckedAt, state, upToDate, unchecked) => {
    const system = makeSystem({ lastCheck: makeLastCheck("success"), pkgManagerCheckedAt });
    expect(deriveSystemUpdateState(system)).toBe(state);
    expect(isSystemUpToDate(system)).toBe(upToDate);
    expect(getUncheckedManagers(system)).toEqual(unchecked);
  });

  test("do not hide updates that are known, and are not shown as a problem", () => {
    const pkgManagerCheckedAt = { apt: at, snap: null };
    expect(deriveSystemUpdateState(makeSystem({ updateCount: 3, pkgManagerCheckedAt }))).toBe("updates_available");
    expect(getSystemStatusDotClass("partly_checked")).toBe("bg-slate-400");
  });
});

describe("deriveSystemUpdateState", () => {
  test("returns failed when the latest check failed", () => {
    expect(
      deriveSystemUpdateState(
        makeSystem({ lastCheck: makeLastCheck("failed", "[apt] sudo failed") }),
      ),
    ).toBe("check_failed");
  });

  test("returns warning when the latest check completed with warnings", () => {
    expect(
      deriveSystemUpdateState(
        makeSystem({ updateCount: 2, lastCheck: makeLastCheck("warning", "[flatpak] failed") }),
      ),
    ).toBe("check_warning");
  });

  test("returns updates available when updates exist without check issues", () => {
    expect(
      deriveSystemUpdateState(makeSystem({ updateCount: 3, lastCheck: makeLastCheck("success") })),
    ).toBe("updates_available");
  });

  test("returns up to date when the system is reachable with no updates and no check issues", () => {
    expect(
      deriveSystemUpdateState(makeSystem({ lastCheck: makeLastCheck("success") })),
    ).toBe("up_to_date");
  });

  test("returns EOL instead of up to date for EOL systems", () => {
    expect(
      deriveSystemUpdateState(makeSystem({
        lastCheck: makeLastCheck("success"),
        osLifecycleStatus: "eol",
      })),
    ).toBe("eol");
  });

  test.each(["support_ending", "support_ended", "approaching_eol"] as const)(
    "returns up to date for a patched system in %s",
    (osLifecycleStatus) => {
      expect(
        deriveSystemUpdateState(makeSystem({
          lastCheck: makeLastCheck("success"),
          osLifecycleStatus,
        })),
      ).toBe("up_to_date");
    },
  );

  test("does not report a supported-but-warned system as up to date before it is reachable", () => {
    expect(
      deriveSystemUpdateState(makeSystem({ isReachable: 0, osLifecycleStatus: "support_ended" })),
    ).toBe("unchecked");
  });

  test("returns unreachable before check issues", () => {
    expect(
      deriveSystemUpdateState(
        makeSystem({ isReachable: -1, lastCheck: makeLastCheck("failed", "boom") }),
      ),
    ).toBe("unreachable");
  });

  test("returns checking and upgrading before other states", () => {
    expect(
      deriveSystemUpdateState(
        makeSystem({ lastCheck: makeLastCheck("failed") }),
        { checking: true },
      ),
    ).toBe("checking");

    expect(
      deriveSystemUpdateState(
        makeSystem({ lastCheck: makeLastCheck("failed") }),
        { upgrading: true },
      ),
    ).toBe("upgrading");
  });

  test("returns checking during a post-upgrade recheck phase", () => {
    expect(
      deriveSystemUpdateState(
        makeSystem({
          lastCheck: makeLastCheck("success"),
          activeOperation: {
            type: "upgrade_package",
            startedAt: "2026-01-01 10:02:00",
            phase: "rechecking",
            packageName: "jq",
            packageNames: ["jq"],
          },
        }),
        { upgrading: true },
      ),
    ).toBe("checking");
  });

  test("returns maintaining while autoremove runs and checking while it rechecks", () => {
    const operation: ActiveOperation = {
      type: "autoremove",
      startedAt: "2026-01-01 10:02:00",
    };
    expect(deriveSystemUpdateState(makeSystem({ activeOperation: operation }))).toBe("maintaining");
    expect(deriveSystemUpdateState(makeSystem({
      activeOperation: { ...operation, phase: "rechecking" },
    }))).toBe("checking");
  });

  test("tells a running reboot from one that waits, whatever the last check found", () => {
    const operation: ActiveOperation = { type: "reboot", startedAt: "2026-01-01 10:02:00" };
    for (const overrides of [{}, { updateCount: 3 }, { isReachable: -1 }]) {
      expect(deriveSystemUpdateState(makeSystem({ ...overrides, activeOperation: operation }))).toBe("rebooting");
      expect(deriveSystemUpdateState(makeSystem({
        ...overrides, activeOperation: { ...operation, phase: "queued" },
      }))).toBe("reboot_queued");
    }
    expect(getSystemStatusDotClass("rebooting")).toBe("bg-blue-500");
    expect(getSystemStatusDotClass("reboot_queued")).toBe("bg-blue-500");
  });

  test("returns maintaining while a custom action runs", () => {
    expect(deriveSystemUpdateState(makeSystem({
      activeOperation: { type: "custom_action", startedAt: "2026-01-01 10:02:00", scriptId: "custom:3" },
    }))).toBe("maintaining");
  });
});

describe("getSystemStatusDotClass", () => {
  test("marks up to date systems green", () => {
    expect(getSystemStatusDotClass("up_to_date")).toBe("bg-green-500");
  });

  test("marks EOL systems red", () => {
    expect(getSystemStatusDotClass("eol")).toBe("bg-red-500");
  });

  test("keeps operational failures red", () => {
    expect(getSystemStatusDotClass("check_failed")).toBe("bg-red-500");
    expect(getSystemStatusDotClass("unreachable")).toBe("bg-red-500");
  });
});

describe("shouldClearLocalUpgrade", () => {
  test("clears local upgrade state when the server has no active operation", () => {
    expect(shouldClearLocalUpgrade(null)).toBe(true);
  });

  test("clears local upgrade state during post-upgrade recheck", () => {
    expect(
      shouldClearLocalUpgrade({
        type: "upgrade_all",
        startedAt: "2026-01-01 10:02:00",
        phase: "rechecking",
      }),
    ).toBe(true);
  });

  test("keeps local upgrade state while the server upgrade is still active", () => {
    expect(
      shouldClearLocalUpgrade({
        type: "full_upgrade_all",
        startedAt: "2026-01-01 10:02:00",
      }),
    ).toBe(false);
  });
});

describe("getUpdatesPanelState", () => {
  test("returns a failed panel instead of the no-updates empty state", () => {
    expect(
      getUpdatesPanelState({ lastCheck: makeLastCheck("failed", "[apt] sudo failed") }, 0),
    ).toEqual({
      kind: "check_failed",
      title: "Update check failed",
      message: "The latest update check did not complete, so the package list may be unavailable.",
      error: "[apt] sudo failed",
    });
  });

  test("returns a warning panel while preserving found updates", () => {
    expect(
      getUpdatesPanelState({ lastCheck: makeLastCheck("warning", "[flatpak] failed") }, 2),
    ).toEqual({
      kind: "check_warning",
      title: "Update check completed with warnings",
      message: "Showing the updates that were found before one or more package manager checks failed.",
      error: "[flatpak] failed",
    });
  });

  test("returns the clean empty state only for successful non-warning checks", () => {
    expect(
      getUpdatesPanelState({ lastCheck: makeLastCheck("success") }, 0),
    ).toEqual({ kind: "up_to_date" });
  });
});

describe("host-key update notice handling", () => {
  test("recognizes host-key verification errors including the misspelled variant", () => {
    expect(isHostKeyVerificationErrorMessage("HostKeyVerificationError")).toBe(true);
    expect(isHostKeyVerificationErrorMessage("HostKeyVarificationError")).toBe(true);
    expect(isHostKeyVerificationErrorMessage("SSH host key approval required")).toBe(true);
    expect(isHostKeyVerificationErrorMessage("sudo password required")).toBe(false);
  });

  test("detects host-key failures from the latest check summary", () => {
    expect(
      hasHostKeyVerificationError(makeLastCheck("failed", "SSH host key verification failed")),
    ).toBe(true);
    expect(hasHostKeyVerificationError(makeLastCheck("failed", "network unreachable"))).toBe(false);
  });

  test("removes host-key errors from the inline updates panel", () => {
    expect(
      omitHostKeyVerificationErrorFromUpdatesPanelState({
        kind: "check_failed",
        title: "Update check failed",
        message: "The latest update check did not complete, so the package list may be unavailable.",
        error: "HostKeyVerificationError: SSH host key approval required",
      }),
    ).toBeNull();

    expect(
      omitHostKeyVerificationErrorFromUpdatesPanelState({
        kind: "check_warning",
        title: "Update check completed with warnings",
        message: "One or more package manager checks failed, so this result may be incomplete.",
        error: "[apt] mirror failed\n\nHostKeyVerificationError: SSH host key approval required",
      }),
    ).toEqual({
      kind: "check_warning",
      title: "Update check completed with warnings",
      message: "One or more package manager checks failed, so this result may be incomplete.",
      error: "[apt] mirror failed",
    });
  });
});
