import { describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import i18next from "i18next";
import {
  buildActivityDisplayRows,
  dedupePackageIssueUpdateNotice,
  getActivityTitle,
  getAutoremoveConfirmMessage,
  getPackageSelectionState,
  filterInstalledPackages,
  formatOsLifecycleField,
  InstalledPackagesSection,
  SystemInfo,
  getVisiblePackageIssuesForCurrentCheck,
  HostKeyVerificationBanner,
  isScrollNearBottom,
  matchesHistoryEntryToSession,
  PackageManagerIssueBanner,
  RootUserInfoBanner,
  ServiceRestartWarningBanner,
  ServiceRestartDetectionBanner,
  shouldShowRootUserInfoBanner,
  shouldShowServiceRestartBanner,
  getServiceRestartWarning,
  needrestartRebootReasons,
  toggleSelectedPackageName,
  resolveCurrentActivitySession,
  shouldShowAutoremoveAction,
  getLatestOperationNoticeEntry,
  getOperationNoticeState,
  OperationNoticeBanner,
  OsLifecycleWarningBanner,
} from "../../client/pages/SystemDetail";
import { SudoersSetupPanel } from "../../client/components/systems/SudoersSetupPanel";
import type { ActiveOperation, HistoryEntry, PackageManagerIssue } from "../../client/lib/systems";
import { translateForLanguage, type TranslationValues } from "../../client/lib/i18n";
import type { WsMessage } from "../../client/hooks/useCommandOutput";

function createHistoryEntry(overrides: Partial<HistoryEntry> & Pick<HistoryEntry, "id" | "action" | "pkgManager" | "status" | "startedAt">): HistoryEntry {
  return {
    systemId: 1,
    packageCount: null,
    packages: null,
    packagesList: [],
    command: null,
    steps: null,
    output: null,
    error: null,
    completedAt: null,
    ...overrides,
  };
}

describe("SystemInfo", () => {
  const render = (id: "connection" | "system" | "resources") =>
    renderToStaticMarkup(createElement(SystemInfo, { id, title: "Section", items: [{ label: "Kernel", value: "6.1" }] }));

  test("collapses by default only on mobile", () => {
    const html = render("connection");
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*aria-controls="system-info-connection"[^>]*md:hidden/);
    expect(html).toMatch(/<dl id="system-info-connection"[^>]* max-md:hidden"/);
    expect(html).toContain("Kernel");
  });

  test("restores each section's own mobile state", () => {
    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => key === "ludash.system-detail.mobile-info.system" ? "true" : null },
    });
    try {
      expect(render("system")).toContain('aria-expanded="true"');
      expect(render("connection")).toContain('aria-expanded="false"');
      expect(render("resources")).toContain('aria-expanded="false"');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("autoremove action", () => {
  test("shows whenever a manager is supported and names skipped managers in the confirmation", () => {
    const support = {
      supportedManagers: ["apt", "flatpak"],
      skippedManagers: ["snap"],
    };

    expect(shouldShowAutoremoveAction(support)).toBe(true);
    expect(getAutoremoveConfirmMessage("Debian", support)).toContain("Will run for: apt, flatpak.");
    expect(getAutoremoveConfirmMessage("Debian", support)).toContain("configured: snap.");
    expect(shouldShowAutoremoveAction({ supportedManagers: [] })).toBe(false);
  });
});

describe("OS lifecycle presentation", () => {
  test("uses the security support date before Debian enters LTS", () => {
    expect(formatOsLifecycleField({
      osLifecycleStatus: "supported",
      osLifecycleEolDate: "2030-06-30",
      osLifecycleDaysUntilEol: 1475,
      osLifecycleSupportEndDate: "2028-08-09",
      osLifecycleDaysUntilSupportEnd: 785,
      osLifecycleLabel: "Debian 13 security support until 2028-08-09; LTS until 2030-06-30",
    })).toBe("Security support until 2028-08-09; LTS until 2030-06-30");
  });

  test("uses the final LTS date after regular Debian security support ends", () => {
    expect(formatOsLifecycleField({
      osLifecycleStatus: "support_ended",
      osLifecycleEolDate: "2028-06-30",
      osLifecycleDaysUntilEol: 744,
      osLifecycleSupportEndDate: "2026-07-11",
      osLifecycleDaysUntilSupportEnd: -6,
      osLifecycleLabel: "Debian 12 is in LTS until 2028-06-30",
    })).toBe("LTS until 2028-06-30");
  });

  test("includes both security support and LTS dates in upcoming support warnings", () => {
    const html = renderToStaticMarkup(createElement(OsLifecycleWarningBanner, {
      systemName: "Alpha",
      status: "support_ending",
      label: "Debian 13 security support ends in 30 days; LTS until 2030-06-30",
      eolDate: "2030-06-30",
      daysUntilEol: 1461,
      supportEndDate: "2028-08-09",
      daysUntilSupportEnd: 30,
    }));

    expect(html).toContain("regular security support ends on 2028-08-09");
    expect(html).toContain("LTS runs until 2030-06-30");
  });

  test("translates the lifecycle warning title instead of showing the server label", async () => {
    await i18next.changeLanguage("zh");
    let html = "";
    try {
      html = renderToStaticMarkup(createElement(OsLifecycleWarningBanner, {
        systemName: "Test FISH (Sudo)",
        status: "support_ending",
        label: "Debian 12 security support ends in 23 days; LTS until 2028-06-30",
        eolDate: "2028-06-30",
        daysUntilEol: 737,
        supportEndDate: "2026-07-11",
        daysUntilSupportEnd: 23,
      }));
    } finally {
      await i18next.changeLanguage("en");
    }

    expect(html).toContain("安全支持于 2026-07-11 结束（23 天）");
    expect(html).toContain("LTS 持续至 2028-06-30");
    expect(html).not.toContain("Debian 12 security support ends in 23 days");
  });
});

describe("ServiceRestartWarningBanner", () => {
  const render = (problem: "denied" | "partial" | "unsupported" | "filtered") => renderToStaticMarkup(createElement(ServiceRestartWarningBanner, {
    problem,
    systemName: "pve",
    onOpenSudoers: () => {},
    onDisable: () => {},
  }));

  test("offers sudoers setup only for a refused scan", () => {
    const denied = render("denied");
    expect(denied).toContain("Service restart check skipped");
    expect(denied).toContain("sudo refused the scan on pve");
    expect(denied).toContain("Sudoers Setup");
    expect(denied).toContain("Turn off detection");
    expect(denied).not.toContain("Dismiss");

    const partial = render("partial");
    expect(partial).toContain("Service restart check incomplete");
    expect(partial).toContain("pve has no sudo");
    expect(partial).not.toContain("Sudoers Setup");
    expect(partial).toContain("Turn off detection");

    const unsupported = render("unsupported");
    expect(unsupported).toContain("Service restart check not available");
    expect(unsupported).not.toContain("Sudoers Setup");
    expect(unsupported).not.toContain("Dismiss");
  });

  test("explains an incomplete scan when results match credentials", () => {
    const filtered = render("filtered");
    expect(filtered).toContain("Service restart check incomplete");
    expect(filtered).toContain("on pve matched a credential");
    expect(filtered).not.toContain("Sudoers Setup");
  });

  test("names the kernel and microcode updates needrestart says need a reboot", () => {
    const t = (key: string, values?: TranslationValues) => translateForLanguage("en", key, values);
    expect(needrestartRebootReasons(undefined, t)).toEqual([]);
    expect(needrestartRebootReasons({
      kernel: { current: "6.18.64+", expected: "6.18.67+" },
      microcode: { current: "0x003d", expected: "0x003e" },
    }, t)).toEqual([
      "Kernel 6.18.64+ is running, but 6.18.67+ is installed.",
      "CPU microcode 0x003d is loaded, but 0x003e is installed.",
    ]);
    // Same release (an ABI compatible update) or unknown versions: no versions named.
    expect(needrestartRebootReasons({ kernel: { current: "6.1.0-30-amd64", expected: "6.1.0-30-amd64" } }, t))
      .toEqual(["needrestart found a newer kernel than the running one."]);
    expect(needrestartRebootReasons({ microcode: { current: "", expected: "" } }, t))
      .toEqual(["needrestart found newer CPU microcode than the loaded one."]);
  });

  test("warns about each problem until that problem is dismissed", () => {
    const info = {
      status: "denied" as const,
      init: "systemd" as const,
      services: [],
      managerNeedsReexec: false,
      sessionProcessCount: 0,
      otherProcesses: [],
    };
    const system = { serviceRestartEnabled: 1, serviceRestartWarningDismissed: null, serviceRestartInfo: info };
    expect(getServiceRestartWarning(system)).toBe("denied");
    expect(getServiceRestartWarning({ ...system, serviceRestartWarningDismissed: "denied" })).toBeNull();
    expect(getServiceRestartWarning({
      ...system,
      serviceRestartWarningDismissed: "denied",
      serviceRestartInfo: { ...info, status: "partial" },
    })).toBe("partial");
    expect(getServiceRestartWarning({ ...system, serviceRestartInfo: { ...info, status: "unsupported" } })).toBe("unsupported");
    expect(getServiceRestartWarning({ ...system, serviceRestartInfo: { ...info, status: "filtered" } })).toBe("filtered");
    expect(getServiceRestartWarning({ ...system, serviceRestartInfo: { ...info, status: "ok" } })).toBeNull();
    expect(getServiceRestartWarning({ ...system, serviceRestartEnabled: 0 })).toBeNull();
    expect(getServiceRestartWarning({ ...system, serviceRestartInfo: null })).toBeNull();
  });
});

describe("ServiceRestartDetectionBanner", () => {
  test("offers detection without inline or global dismissal", () => {
    const html = renderToStaticMarkup(createElement(ServiceRestartDetectionBanner, {
      onEnable: () => {},
    }));

    expect(html).toContain("Find services that need a restart");
    expect(html).toContain("Sudoers setup");
    expect(html).toContain("Enable");
    expect(html).not.toContain("Dismiss");
  });

  test("shows only on undecided systems while the notice is on", () => {
    const undecided = { serviceRestartEnabled: 0, serviceRestartBannerDismissed: 0 };
    expect(shouldShowServiceRestartBanner(undecided, {})).toBe(true);
    expect(shouldShowServiceRestartBanner(undecided, { show_service_restart_banner: "true" })).toBe(true);
    expect(shouldShowServiceRestartBanner(undecided, { show_service_restart_banner: "false" })).toBe(false);
    expect(shouldShowServiceRestartBanner(undecided, undefined)).toBe(false);
    expect(shouldShowServiceRestartBanner({ ...undecided, serviceRestartEnabled: 1 }, {})).toBe(false);
    expect(shouldShowServiceRestartBanner({ ...undecided, serviceRestartBannerDismissed: 1 }, {})).toBe(false);
  });
});

describe("RootUserInfoBanner", () => {
  test("renders as an informational notice with a sudoers action", () => {
    const html = renderToStaticMarkup(createElement(RootUserInfoBanner, {
      systemName: "Debian",
      onOpenSudoers: () => {},
    }));

    expect(html).toContain("Least-privilege user recommended");
    expect(html).toContain("connects as");
    expect(html).toContain("root");
    expect(html).toContain("Sudoers Setup");
    expect(html).not.toContain("Dismiss");
  });

  test("reappears after a host key fingerprint change", () => {
    expect(shouldShowRootUserInfoBanner({
      username: "testuser",
      hostKeyVerificationEnabled: 1,
      rootUserBannerDismissed: 0,
      rootUserBannerDismissedHostKeyFingerprintSha256: null,
      trustedHostKeyFingerprintSha256: "SHA256:current",
    })).toBe(false);

    expect(shouldShowRootUserInfoBanner({
      username: "root",
      hostKeyVerificationEnabled: 1,
      rootUserBannerDismissed: 0,
      rootUserBannerDismissedHostKeyFingerprintSha256: null,
      trustedHostKeyFingerprintSha256: "SHA256:current",
    })).toBe(true);

    expect(shouldShowRootUserInfoBanner({
      username: "root",
      hostKeyVerificationEnabled: 1,
      rootUserBannerDismissed: 1,
      rootUserBannerDismissedHostKeyFingerprintSha256: "SHA256:current",
      trustedHostKeyFingerprintSha256: "SHA256:current",
    })).toBe(false);

    expect(shouldShowRootUserInfoBanner({
      username: "root",
      hostKeyVerificationEnabled: 1,
      rootUserBannerDismissed: 1,
      rootUserBannerDismissedHostKeyFingerprintSha256: "SHA256:old",
      trustedHostKeyFingerprintSha256: "SHA256:new",
    })).toBe(true);

    expect(shouldShowRootUserInfoBanner({
      username: "root",
      hostKeyVerificationEnabled: 1,
      rootUserBannerDismissed: 1,
      rootUserBannerDismissedHostKeyFingerprintSha256: "SHA256:old",
      trustedHostKeyFingerprintSha256: null,
    })).toBe(false);

    expect(shouldShowRootUserInfoBanner({
      username: "root",
      hostKeyVerificationEnabled: 1,
      rootUserBannerDismissed: 1,
      rootUserBannerDismissedHostKeyFingerprintSha256: null,
      trustedHostKeyFingerprintSha256: null,
    })).toBe(false);

    expect(shouldShowRootUserInfoBanner({
      username: "root",
      hostKeyVerificationEnabled: 1,
      rootUserBannerDismissed: 1,
      rootUserBannerDismissedHostKeyFingerprintSha256: "SHA256:old",
      trustedHostKeyFingerprintSha256: null,
    })).toBe(false);

    expect(shouldShowRootUserInfoBanner({
      username: "root",
      hostKeyVerificationEnabled: 0,
      rootUserBannerDismissed: 0,
      rootUserBannerDismissedHostKeyFingerprintSha256: null,
      trustedHostKeyFingerprintSha256: null,
    })).toBe(true);
  });
});

describe("HostKeyVerificationBanner", () => {
  test("renders host-key approval guidance with a configuration action", () => {
    const html = renderToStaticMarkup(createElement(HostKeyVerificationBanner, {
      systemName: "Debian",
      onOpenConfiguration: () => {},
    }));

    expect(html).toContain("SSH host-key approval required");
    expect(html).toContain("Debian needs its SSH host key reviewed");
    expect(html).toContain("Open Configuration");
    expect(html).not.toContain("Dismiss");
  });
});

describe("OperationNoticeBanner", () => {
  test("leaves dismissal of check and operation notices to the stack", () => {
    const render = (action: string, status: string) => renderToStaticMarkup(createElement(OperationNoticeBanner, {
      state: getOperationNoticeState(createHistoryEntry({
        id: 8, startedAt: "2026-01-01 00:00:00", action, status, pkgManager: "docker", error: "Pull refused",
      }), 0),
    }));
    expect(render("check", "warning")).not.toContain("Dismiss");
    expect(render("check", "failed")).not.toContain("Dismiss");
    expect(render("upgrade_all", "failed")).not.toContain("Dismiss");
  });

  test("links to the sudoers setup when sudo refused a service restart", () => {
    const refused = {
      kind: "operation_failed" as const,
      action: "restart_services",
      title: "Service restart failed",
      message: "The selected services could not be restarted.",
      error: "Could not restart: cron.service\ncron.service: sudo: a password is required\nsudo refused the restart.",
    };
    const html = renderToStaticMarkup(createElement(OperationNoticeBanner, { state: refused, onOpenSudoers: () => {} }));
    expect(html).toContain("Allow it in the sudoers file");
    expect(html).toContain("Sudoers Setup");

    // Read-only users get no handler, and other failures need no sudoers change.
    expect(renderToStaticMarkup(createElement(OperationNoticeBanner, { state: refused }))).not.toContain("Sudoers Setup");
    const jobFailed = { ...refused, error: "Could not restart: nginx.service\nnginx.service: Job for nginx.service failed." };
    expect(renderToStaticMarkup(createElement(OperationNoticeBanner, { state: jobFailed, onOpenSudoers: () => {} })))
      .not.toContain("Sudoers Setup");
  });

  test("renders generic update-check failures as a page-level banner", () => {
    const html = renderToStaticMarkup(createElement(OperationNoticeBanner, {
      state: {
        kind: "check_failed",
        title: "Update check failed",
        message: "The latest update check did not complete, so the package list may be unavailable.",
        error: "Error: All configured authentication methods failed",
      },
    }));

    expect(html).toContain("Update check failed");
    expect(html).toContain("All configured authentication methods failed");
    expect(html).not.toContain("mx-4");
  });

  test("a successful upgrade script does not hide the failure of the upgrade before it", () => {
    const entry = { pkgManager: "system", startedAt: "2026-01-01 00:00:00" };
    const failedUpgrade = createHistoryEntry({ ...entry, id: 2, action: "upgrade_all", status: "failed", error: "dpkg error" });
    const postScript = createHistoryEntry({ ...entry, id: 3, action: "post_upgrade", status: "success" });

    expect(getLatestOperationNoticeEntry([postScript, failedUpgrade])?.id).toBe(2);

    const failedPostScript = createHistoryEntry({ ...entry, id: 4, action: "post_upgrade", status: "failed", error: "exit 1" });
    expect(getLatestOperationNoticeEntry([failedPostScript, failedUpgrade])?.id).toBe(4);
    expect(getOperationNoticeState(failedPostScript, 0)?.title).toBe("Post-upgrade script failed");

    // Running the script again by hand clears its own earlier failure.
    const fixedPostScript = createHistoryEntry({ ...entry, id: 5, action: "post_upgrade", status: "success" });
    const finishedUpgrade = createHistoryEntry({ ...entry, id: 1, action: "upgrade_all", status: "success" });
    const notice = getLatestOperationNoticeEntry([fixedPostScript, failedPostScript, finishedUpgrade]);
    expect(notice?.id).toBe(1);
    expect(getOperationNoticeState(notice, 0)).toBeNull();
  });

  test("names upgrade scripts in the activity list", () => {
    expect(getActivityTitle("pre_upgrade", [])).toBe("Ran pre-upgrade script");
    expect(getActivityTitle("post_upgrade", [])).toBe("Ran post-upgrade script");
  });

  test("renders failed upgrade activity as the same page-level banner", () => {
    const state = getOperationNoticeState(createHistoryEntry({
      id: 3,
      action: "upgrade_all",
      pkgManager: "apt",
      status: "failed",
      error: "E: Could not get lock /var/lib/dpkg/lock-frontend",
      startedAt: "2026-05-18 10:00:00",
      completedAt: "2026-05-18 10:00:02",
    }), 0);
    const html = renderToStaticMarkup(createElement(OperationNoticeBanner, { state }));

    expect(state).toMatchObject({
      kind: "operation_failed",
      title: "Upgrade failed",
      error: "E: Could not get lock /var/lib/dpkg/lock-frontend",
    });
    expect(html).toContain("Upgrade failed");
    expect(html).toContain("Could not get lock");
    expect(html).toContain("max-h-64 overflow-x-auto overflow-y-auto");
    expect(html).toContain("break-all");
  });

  test("does not produce a banner state for a latest successful operation", () => {
    expect(getOperationNoticeState(createHistoryEntry({
      id: 4,
      action: "reboot",
      pkgManager: "system",
      status: "success",
      error: "older checks may have failed, but this row is current",
      startedAt: "2026-05-18 11:00:00",
      completedAt: "2026-05-18 11:00:10",
    }), 0)).toBeNull();
  });
});

describe("buildActivityDisplayRows", () => {
  test("creates a refresh session immediately from a check action hint", () => {
    const olderHistory = [
      createHistoryEntry({
        id: 1,
        action: "check",
        pkgManager: "apt",
        status: "success",
        packageCount: 0,
        startedAt: "2026-03-25 10:00:00",
        completedAt: "2026-03-25 10:00:05",
      }),
    ];
    const liveMessages: WsMessage[] = [
      { type: "started", command: "apt-get update", pkgManager: "apt", startedAt: "2026-03-25 11:00:01" },
      { type: "output", data: "Hit:1 mirror\n", stream: "stdout" },
    ];

    const session = resolveCurrentActivitySession({
      previousSession: null,
      nextSessionKey: () => "activity-current-1",
      history: olderHistory,
      activeOp: null,
      actionHint: "check",
      messages: liveMessages,
      isCommandActive: true,
      pendingTransition: true,
    });
    const rows = buildActivityDisplayRows({
      history: olderHistory,
      activeOp: null,
      messages: liveMessages,
      isCommandActive: true,
      pendingTransition: true,
      currentSession: session,
    });

    expect(session?.key).toBe("activity-current-1");
    expect(rows[0]?.key).toBe("activity-current-1");
    expect(rows[0]?.historyId).toBeNull();
    expect(rows[0]?.isRunning).toBe(true);
  });

  test("marks the current activity as connecting before the first command starts", () => {
    const activeOp: ActiveOperation = {
      type: "check",
      startedAt: "2026-03-25 11:00:00",
    };
    const messages: WsMessage[] = [
      { type: "started", command: "", pkgManager: "system", startedAt: "2026-03-25 11:00:00" },
      { type: "phase", phase: "Connect over SSH" },
    ];
    const session = resolveCurrentActivitySession({
      previousSession: null,
      nextSessionKey: () => "activity-current-connecting",
      history: [],
      activeOp,
      actionHint: "check",
      messages,
      isCommandActive: true,
      pendingTransition: true,
    });

    const rows = buildActivityDisplayRows({
      history: [],
      activeOp,
      messages,
      isCommandActive: true,
      pendingTransition: true,
      currentSession: session,
    });

    expect(rows[0]?.isConnecting).toBe(true);
    expect(rows[0]?.isRunning).toBe(true);
    expect(rows[0]?.liveSteps[0]).toMatchObject({
      label: "Connect over SSH",
      command: "",
      status: "started",
    });
  });

  test("keeps the same key from the first live render through the final history handoff", () => {
    const olderHistory = [
      createHistoryEntry({
        id: 4,
        action: "upgrade_all",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-25 20:30:00",
        completedAt: "2026-03-25 20:31:00",
      }),
    ];
    const activeOp: ActiveOperation = {
      type: "check",
      startedAt: "2026-03-25 21:00:00",
    };
    const liveMessages: WsMessage[] = [
      { type: "started", command: "apt-get update", pkgManager: "apt", startedAt: "2026-03-25 21:00:01" },
      { type: "output", data: "Hit:1 mirror\n", stream: "stdout" },
    ];
    const finishedMessages: WsMessage[] = [
      ...liveMessages,
      { type: "done", success: true, completedAt: "2026-03-25 21:00:04" },
    ];
    const startedHistory = [
      createHistoryEntry({
        id: 12,
        action: "check",
        pkgManager: "apt",
        status: "started",
        command: "apt-get update",
        startedAt: "2026-03-25 21:00:01",
      }),
      ...olderHistory,
    ];
    const finalHistory = [
      createHistoryEntry({
        id: 14,
        action: "check",
        pkgManager: "apt",
        status: "success",
        packageCount: 3,
        command: "apt-get update",
        startedAt: "2026-03-25 21:00:01",
        completedAt: "2026-03-25 21:00:04",
      }),
      ...olderHistory,
    ];

    let nextSessionId = 0;
    const nextSessionKey = () => `activity-current-${++nextSessionId}`;

    const firstSession = resolveCurrentActivitySession({
      previousSession: null,
      nextSessionKey,
      history: olderHistory,
      activeOp,
      actionHint: "check",
      messages: liveMessages,
      isCommandActive: true,
      pendingTransition: true,
    });
    const secondSession = resolveCurrentActivitySession({
      previousSession: firstSession,
      nextSessionKey,
      history: olderHistory,
      activeOp,
      actionHint: "check",
      messages: liveMessages,
      isCommandActive: true,
      pendingTransition: true,
    });
    const startedSession = resolveCurrentActivitySession({
      previousSession: secondSession,
      nextSessionKey,
      history: startedHistory,
      activeOp,
      actionHint: "check",
      messages: liveMessages,
      isCommandActive: true,
      pendingTransition: true,
    });
    const finalSession = resolveCurrentActivitySession({
      previousSession: startedSession,
      nextSessionKey,
      history: finalHistory,
      activeOp: null,
      actionHint: "check",
      messages: finishedMessages,
      isCommandActive: false,
      pendingTransition: true,
    });
    const settledSession = resolveCurrentActivitySession({
      previousSession: finalSession,
      nextSessionKey,
      history: finalHistory,
      activeOp: null,
      actionHint: null,
      messages: finishedMessages,
      isCommandActive: false,
      pendingTransition: false,
    });

    const firstRows = buildActivityDisplayRows({
      history: olderHistory,
      activeOp,
      messages: liveMessages,
      isCommandActive: true,
      pendingTransition: true,
      currentSession: firstSession,
    });
    const secondRows = buildActivityDisplayRows({
      history: olderHistory,
      activeOp,
      messages: liveMessages,
      isCommandActive: true,
      pendingTransition: true,
      currentSession: secondSession,
    });
    const startedRows = buildActivityDisplayRows({
      history: startedHistory,
      activeOp,
      messages: liveMessages,
      isCommandActive: true,
      pendingTransition: true,
      currentSession: startedSession,
    });
    const finalRows = buildActivityDisplayRows({
      history: finalHistory,
      activeOp: null,
      messages: finishedMessages,
      isCommandActive: false,
      pendingTransition: true,
      currentSession: finalSession,
    });
    const settledRows = buildActivityDisplayRows({
      history: finalHistory,
      activeOp: null,
      messages: finishedMessages,
      isCommandActive: false,
      pendingTransition: false,
      currentSession: settledSession,
    });

    expect(firstSession?.key).toBe("activity-current-1");
    expect(secondSession?.key).toBe("activity-current-1");
    expect(startedSession?.key).toBe("activity-current-1");
    expect(finalSession?.key).toBe("activity-current-1");
    expect(settledSession?.key).toBe("activity-current-1");
    expect(firstRows[0]?.historyId).toBeNull();
    expect(startedRows[0]?.historyId).toBe(12);
    expect(finalRows[0]?.historyId).toBe(14);
    expect(firstRows[0]?.key).toBe("activity-current-1");
    expect(secondRows[0]?.key).toBe("activity-current-1");
    expect(startedRows[0]?.key).toBe("activity-current-1");
    expect(finalRows[0]?.key).toBe("activity-current-1");
    expect(settledRows[0]?.key).toBe("activity-current-1");
    expect(startedRows.filter((row) => row.historyId === 12)).toHaveLength(1);
    expect(finalRows.filter((row) => row.historyId === 14)).toHaveLength(1);
  });

  test("keeps a running DB-backed row single and uses live step details", () => {
    const history = [
      createHistoryEntry({
        id: 12,
        action: "upgrade_all",
        pkgManager: "apt",
        status: "started",
        command: "apt-get upgrade -y",
        startedAt: "2026-03-25 20:00:00",
      }),
      createHistoryEntry({
        id: 8,
        action: "check",
        pkgManager: "apt",
        status: "success",
        packageCount: 0,
        startedAt: "2026-03-25 19:00:00",
        completedAt: "2026-03-25 19:00:05",
      }),
    ];
    const activeOp: ActiveOperation = {
      type: "upgrade_all",
      startedAt: "2026-03-25 19:59:59",
    };
    const messages: WsMessage[] = [
      { type: "started", command: "apt-get upgrade -y", pkgManager: "apt", startedAt: "2026-03-25 20:00:00" },
      { type: "output", data: "Reading package lists...\n", stream: "stdout" },
    ];
    const session = resolveCurrentActivitySession({
      previousSession: null,
      nextSessionKey: () => "activity-current-9",
      history,
      activeOp,
      actionHint: null,
      messages,
      isCommandActive: true,
      pendingTransition: true,
    });

    const rows = buildActivityDisplayRows({
      history,
      activeOp,
      messages,
      isCommandActive: true,
      pendingTransition: true,
      currentSession: session,
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]?.historyId).toBe(12);
    expect(rows.filter((row) => row.historyId === 12)).toHaveLength(1);
    expect(rows[0]?.isRunning).toBe(true);
    expect(rows[0]?.useLiveDetails).toBe(true);
    expect(rows[0]?.liveSteps[0]?.output).toContain("Reading package lists");
  });

  test("uses live active-operation package names for running selected-package upgrades", () => {
    const history = [
      createHistoryEntry({
        id: 12,
        action: "upgrade_package",
        pkgManager: "apt",
        status: "started",
        command: "apt-get install --only-upgrade -y curl firefox",
        startedAt: "2026-03-25 20:00:00",
      }),
    ];
    const activeOp: ActiveOperation = {
      type: "upgrade_package",
      startedAt: "2026-03-25 20:00:00",
      packageNames: ["curl", "firefox"],
      packageName: "curl",
    };
    const messages: WsMessage[] = [
      {
        type: "started",
        command: "apt-get install --only-upgrade -y curl firefox",
        pkgManager: "apt",
        startedAt: "2026-03-25 20:00:00",
      },
    ];

    const session = resolveCurrentActivitySession({
      previousSession: null,
      nextSessionKey: () => "activity-current-10",
      history,
      activeOp,
      actionHint: null,
      messages,
      isCommandActive: true,
      pendingTransition: true,
    });
    const rows = buildActivityDisplayRows({
      history,
      activeOp,
      messages,
      isCommandActive: true,
      pendingTransition: true,
      currentSession: session,
    });

    expect(rows[0]?.packagesList).toEqual(["curl", "firefox"]);
    expect(getActivityTitle(rows[0]?.action || "", rows[0]?.packagesList || [], rows[0]?.packageName)).toBe(
      "Upgraded curl, firefox"
    );
  });

  test("marks a failed live check as stopped while waiting for failed history", () => {
    const history = [
      createHistoryEntry({
        id: 4,
        action: "check",
        pkgManager: "apt",
        status: "success",
        packageCount: 0,
        startedAt: "2026-03-25 19:00:00",
        completedAt: "2026-03-25 19:00:04",
      }),
    ];
    const messages: WsMessage[] = [
      {
        type: "started",
        command: "apt-get update",
        pkgManager: "apt",
        startedAt: "2026-03-25 20:00:00",
      },
      {
        type: "error",
        message: "E: Could not get lock /var/lib/apt/lists/lock",
      },
      {
        type: "done",
        success: false,
        completedAt: "2026-03-25 20:00:02",
      },
    ];

    const session = resolveCurrentActivitySession({
      previousSession: null,
      nextSessionKey: () => "activity-current-11",
      history,
      activeOp: null,
      actionHint: "check",
      messages,
      isCommandActive: false,
      pendingTransition: true,
    });
    const rows = buildActivityDisplayRows({
      history,
      activeOp: null,
      messages,
      isCommandActive: false,
      pendingTransition: true,
      currentSession: session,
    });

    expect(rows[0]?.historyId).toBeNull();
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.isRunning).toBe(false);
    expect(rows[0]?.completedAt).toBe("2026-03-25 20:00:02");
  });

  test("lets websocket completion stop a stale started history row", () => {
    const history = [
      createHistoryEntry({
        id: 12,
        action: "upgrade_package",
        pkgManager: "apt",
        status: "started",
        command: "apt-get install --only-upgrade -y jq",
        startedAt: "2026-03-25 20:00:00",
      }),
    ];
    const messages: WsMessage[] = [
      {
        type: "started",
        command: "apt-get install --only-upgrade -y jq",
        pkgManager: "apt",
        startedAt: "2026-03-25 20:00:00",
      },
      {
        type: "output",
        data: "E: Could not get lock /var/lib/apt/lists/lock\n",
        stream: "stdout",
      },
      {
        type: "error",
        message: "E: Could not get lock /var/lib/apt/lists/lock",
      },
      {
        type: "done",
        success: false,
        completedAt: "2026-03-25 20:00:03",
      },
    ];

    const session = resolveCurrentActivitySession({
      previousSession: null,
      nextSessionKey: () => "activity-current-12",
      history,
      activeOp: null,
      actionHint: null,
      messages,
      isCommandActive: false,
      pendingTransition: true,
    });
    const rows = buildActivityDisplayRows({
      history,
      activeOp: null,
      messages,
      isCommandActive: false,
      pendingTransition: true,
      currentSession: session,
    });

    expect(rows[0]?.historyId).toBe(12);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.isRunning).toBe(false);
    expect(rows[0]?.useLiveDetails).toBe(true);
    expect(rows[0]?.completedAt).toBe("2026-03-25 20:00:03");
  });
});

describe("PackageManagerIssueBanner", () => {
  const issue: PackageManagerIssue = {
    id: 7,
    systemId: 1,
    pkgManager: "apt",
    issueKey: "apt_dpkg_interrupted",
    title: "APT needs repair",
    message: "dpkg was interrupted. Run dpkg --configure -a to finish pending package configuration before checking for updates again.",
    repairCommand: "dpkg --configure -a",
    active: 1,
    dismissedBootId: null,
    dismissedUptimeSeconds: null,
    dismissedAt: null,
    detectedAt: "2026-05-17 10:00:00",
    lastSeenAt: "2026-05-17 10:00:00",
    resolvedAt: null,
    createdAt: "2026-05-17 10:00:00",
    updatedAt: "2026-05-17 10:00:00",
  };

  test("keeps the solve action in the package manager issue banner", () => {
    const html = renderToStaticMarkup(createElement(PackageManagerIssueBanner, {
      issues: [issue],
      onSolve: () => {},
    }));

    expect(html).toContain("APT needs repair");
    expect(html).toContain("dpkg was interrupted");
    expect(html).toContain("Solve");
    expect(html).not.toContain("Dismiss");
  });

  test("hides update warning when package issue banner already shows the same warning", () => {
    const state = dedupePackageIssueUpdateNotice({
      kind: "check_warning",
      title: "Update check completed with warnings",
      message: "Showing the updates that were found before one or more package manager checks failed.",
      error: `[apt] ${issue.message}`,
    }, [issue]);

    expect(state).toBeNull();
  });

  test("keeps unrelated update warning text after removing package issue duplicate", () => {
    const state = dedupePackageIssueUpdateNotice({
      kind: "check_warning",
      title: "Update check completed with warnings",
      message: "Showing the updates that were found before one or more package manager checks failed.",
      error: `[apt] ${issue.message}\n\n[flatpak] remote metadata refresh failed`,
    }, [issue]);

    expect(state).toMatchObject({
      kind: "check_warning",
      error: "[flatpak] remote metadata refresh failed",
    });
  });

  test("hides package issue actions while sudo credentials block the latest check", () => {
    expect(getVisiblePackageIssuesForCurrentCheck([issue], {
      status: "failed",
      error: "[apt] sudo: a password is required",
      startedAt: "2026-05-17 10:00:00",
      completedAt: "2026-05-17 10:00:01",
    })).toEqual([]);
  });
});

describe("SudoersSetupPanel", () => {
  test("renders a resolved file, commented wildcard guidance, install steps, and warnings", () => {
    const html = renderToStaticMarkup(createElement(SudoersSetupPanel, {
      preview: {
        username: "ludash",
        filePath: "/etc/sudoers.d/linux-update-dashboard-ludash",
        required: true,
        resolution: "resolved",
        resolutionError: null,
        content: 'Defaults:ludash !requiretty\n\nludash ALL=(root) NOPASSWD: /usr/bin/apt-get upgrade -y\n\n# WARNING: Selected-package upgrades are disabled by default.\n# Uncomment only the rules you need. Each wildcard broadens the allowed command arguments.\n# ludash ALL=(root) NOPASSWD: /usr/bin/apt-get install --only-upgrade -y *',
        warnings: [
          {
            id: "custom:sudo:0",
            category: "upgrade_all",
            label: "Unsafe custom upgrade",
            pkgManager: "apt",
            message: "Runs a shell under sudo; prefer allowing the atomic command instead of a writable script or shell wrapper.",
            command: "sh /tmp/ludash-upgrade.sh",
          },
        ],
      },
    }));

    expect(html).toContain("paths resolved");
    expect(html).toContain("/etc/sudoers.d/linux-update-dashboard-ludash");
    expect(html).toContain("ludash");
    expect(html).toContain("ALL=(root)");
    expect(html).toContain("NOPASSWD:");
    expect(html).toContain("/usr/bin/apt-get");
    expect(html).toContain("upgrade -y");
    expect(html).toContain('class="sudoers-directive"');
    expect(html).toContain('class="sudoers-keyword"');
    expect(html).toContain('class="sudoers-runas"');
    expect(html).toContain('class="sudoers-tag"');
    expect(html).toContain('class="sudoers-path"');
    expect(html).toContain("WARNING: Selected-package upgrades are disabled by default.");
    expect(html).toContain("# ludash ALL=(root) NOPASSWD: /usr/bin/apt-get install --only-upgrade -y *");
    expect(html).not.toContain("Enable selected-package upgrades");
    expect(html).toContain("sudo visudo -f");
    expect(html).toContain("Commands omitted for manual review");
    expect(html).toContain("Runs a shell under sudo");
  });

  test("renders fallback and root-user guidance", () => {
    const fallbackHtml = renderToStaticMarkup(createElement(SudoersSetupPanel, {
      preview: {
        username: "ludash",
        filePath: "/etc/sudoers.d/linux-update-dashboard-ludash",
        required: true,
        resolution: "fallback",
        resolutionError: "Host is offline",
        content: "REPLACE_WITH_ABSOLUTE_PATH/apt-get",
        warnings: [],
      },
    }));
    expect(fallbackHtml).toContain("template only");
    expect(fallbackHtml).toContain("REPLACE_WITH_ABSOLUTE_PATH/apt-get");
    expect(fallbackHtml).toContain('class="sudoers-placeholder"');
    expect(fallbackHtml).not.toContain("This template is not paste-ready.");
    expect(fallbackHtml).not.toContain("Host is offline");

    const rootHtml = renderToStaticMarkup(createElement(SudoersSetupPanel, {
      preview: {
        username: "root",
        filePath: "/etc/sudoers.d/linux-update-dashboard-root",
        required: true,
        resolution: "resolved",
        resolutionError: null,
        content: 'Defaults:root !requiretty\n\nroot ALL=(root) NOPASSWD: /usr/bin/apt-get upgrade -y',
        warnings: [],
      },
    }));
    expect(rootHtml).toContain("Least-privilege user recommended");
    expect(rootHtml).toContain("dedicated non-root SSH account");
    expect(rootHtml).toContain("root");
    expect(rootHtml).toContain("ALL");
    expect(rootHtml).toContain("=(root)");
    expect(rootHtml).toContain("NOPASSWD:");
    expect(rootHtml).toContain("/usr/bin/apt-get");
  });
});

describe("InstalledPackagesSection", () => {
  const packages = [
    {
      id: 1,
      systemId: 1,
      pkgManager: "apt",
      packageName: "curl",
      currentVersion: "8.0",
      architecture: "amd64",
      repository: null,
      summary: "command line tool for transferring data",
      cachedAt: "2026-06-01 10:00:00",
    },
    {
      id: 2,
      systemId: 1,
      pkgManager: "flatpak",
      packageName: "org.example.App",
      currentVersion: "1.2.3",
      architecture: "x86_64",
      repository: "flathub",
      summary: null,
      cachedAt: "2026-06-01 10:00:00",
    },
    {
      id: 3,
      systemId: 1,
      pkgManager: "pipx",
      packageName: "black",
      currentVersion: "24.1",
      architecture: null,
      repository: null,
      summary: "The uncompromising code formatter",
      cachedAt: "2026-06-01 10:00:00",
    },
  ];

  test("renders collapsed with count, search, and inventory columns", () => {
    const html = renderToStaticMarkup(createElement(InstalledPackagesSection, {
      installedPackages: packages,
      managers: ["apt", "flatpak", "pipx"],
      cacheTimestamp: "2026-06-01 10:00:00",
    }));

    expect(html).toMatch(/<details id="installed-packages" class="[^"]*"><summary/);
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).toContain("Installed Packages");
    expect(html).toContain('title="');
    expect(html).toContain("Search installed packages");
    expect(html).toContain("Installed Version");
    expect(html).toContain('type="text"');
    expect(html).toContain('aria-label="Filter by package manager"');
    expect(html).toMatch(/>flatpak<span[^>]*>1</);
    expect(html).toContain("Architecture");
    expect(html).not.toContain("Repository");
    expect(html).toContain("command line tool for transferring data");
    // Without a handler, names are plain text.
    expect(html).not.toContain("Show details for");
  });

  test("offers details only for managers the server lists as having a lookup", () => {
    const html = renderToStaticMarkup(createElement(InstalledPackagesSection, {
      installedPackages: packages,
      managers: ["apt", "flatpak", "pipx"],
      packageInfoManagers: ["apt", "flatpak"],
      onShowPackageInfo: () => {},
    }));

    expect(html).toContain('title="Show details for curl"');
    expect(html).toContain('title="Show details for org.example.App"');
    expect(html).not.toContain("Show details for black");
    expect(html).toContain("The uncompromising code formatter");

    // A custom manager gets details once it has a package_info script.
    const withCustom = renderToStaticMarkup(createElement(InstalledPackagesSection, {
      installedPackages: packages,
      managers: ["apt", "flatpak", "pipx"],
      packageInfoManagers: ["apt", "flatpak", "pipx"],
      onShowPackageInfo: () => {},
    }));
    expect(withCustom).toContain('title="Show details for black"');
  });

  test("shows and matches the image of a container next to its version", () => {
    const container = {
      ...packages[0], pkgManager: "docker", packageName: "termix", currentVersion: "26.12.2",
      architecture: null, repository: "ghcr.io/acme/termix:latest", summary: "Running (healthy)",
    };
    const html = renderToStaticMarkup(createElement(InstalledPackagesSection, {
      installedPackages: [container], managers: ["docker"],
    }));
    expect(html).toContain(">26.12.2<");
    expect(html).toContain(">ghcr.io/acme/termix:latest · Running (healthy)<");
    expect(filterInstalledPackages([container], "acme/termix")).toEqual([container]);
  });

  test("filters by package, version, manager, and architecture", () => {
    expect(filterInstalledPackages(packages, "curl")).toHaveLength(1);
    expect(filterInstalledPackages(packages, "1.2.3")).toHaveLength(1);
    expect(filterInstalledPackages(packages, "flatpak")).toHaveLength(1);
    expect(filterInstalledPackages(packages, "amd64")).toHaveLength(1);
    expect(filterInstalledPackages(packages, "TRANSFERRING")).toHaveLength(1);
    expect(filterInstalledPackages(packages, "flathub")).toEqual([]);
    expect(filterInstalledPackages(packages, "missing")).toEqual([]);
  });

  test("shows active managers with no installed packages", () => {
    const html = renderToStaticMarkup(createElement(InstalledPackagesSection, {
      installedPackages: [packages[0]],
      managers: ["apt", "flatpak"],
    }));
    expect(html).toMatch(/>apt<span[^>]*>1</);
    expect(html).toMatch(/>flatpak<span[^>]*>0</);
  });

  test("keeps the manager filter alongside the empty snapshot message", () => {
    const html = renderToStaticMarkup(createElement(InstalledPackagesSection, {
      installedPackages: [],
      managers: ["apt", "flatpak"],
    }));
    expect(html).toContain('aria-label="Filter by package manager"');
    expect(html).toMatch(/>apt<span[^>]*>0</);
    expect(html).toMatch(/>flatpak<span[^>]*>0</);
    expect(html).toContain("No installed package snapshot collected. Run Refresh to collect one.");
  });
});

describe("matchesHistoryEntryToSession", () => {
  test("accepts a finalized history row that starts after the active-operation timestamp", () => {
    expect(
      matchesHistoryEntryToSession(
        createHistoryEntry({
          id: 20,
          action: "check",
          pkgManager: "apt",
          status: "success",
          startedAt: "2026-03-25 21:00:01",
          completedAt: "2026-03-25 21:00:04",
        }),
        {
          key: "activity-current-3",
          action: "check",
          activeStartedAt: "2026-03-25 21:00:00",
          firstCommandStartedAt: "2026-03-25 21:00:01",
        },
      )
    ).toBe(true);
  });
});

describe("isScrollNearBottom", () => {
  test("returns true when the viewer is already following the end of the log", () => {
    expect(isScrollNearBottom(600, 260, 300)).toBe(true);
  });

  test("returns false when the user has scrolled meaningfully away from the end", () => {
    expect(isScrollNearBottom(600, 200, 300)).toBe(false);
  });
});

describe("package selection helpers", () => {
  test("toggle selection supports select, select-all state, and deselect", () => {
    const updates = [
      { packageName: "bash" },
      { packageName: "curl" },
    ];

    const afterFirstToggle = toggleSelectedPackageName([], "bash");
    expect(afterFirstToggle).toEqual(["bash"]);

    const selectedAll = [...afterFirstToggle, "curl"];
    expect(getPackageSelectionState(selectedAll, updates)).toMatchObject({
      selectedCount: 2,
      allSelected: true,
      indeterminate: false,
    });

    const afterDeselect = toggleSelectedPackageName(selectedAll, "bash");
    expect(getPackageSelectionState(afterDeselect, updates)).toMatchObject({
      selectedCount: 1,
      allSelected: false,
      indeterminate: true,
    });
  });

  test("selection state carries disabled status for busy system detail actions", () => {
    const state = getPackageSelectionState(["bash"], [{ packageName: "bash" }], true);
    expect(state.selectionDisabled).toBe(true);
    expect(state.selectedCount).toBe(1);
  });
});

describe("repository source edit activity", () => {
  test("names the edited file and uses a specific failure notice", () => {
    const t = (key: string, values?: TranslationValues) => translateForLanguage("en", key, values);

    expect(getActivityTitle("repository_source_edit", ["/etc/apt/sources.list"])).toBe("Edited /etc/apt/sources.list");
    expect(getActivityTitle("repository_source_edit", ["/etc/apt/sources.list"], undefined, t))
      .toBe("Edited /etc/apt/sources.list");
    expect(getOperationNoticeState(createHistoryEntry({
      id: 1,
      action: "repository_source_edit",
      pkgManager: "apt",
      startedAt: "2026-10-11 12:00:00",
      status: "failed",
      error: "sudo: a password is required",
    }), 0, t)).toMatchObject({
      kind: "operation_failed",
      title: "Repository source update failed",
      error: "sudo: a password is required",
    });
  });
});
