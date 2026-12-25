import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ServiceRestartPanel, getServiceRestartPanelSeverity, getServiceRestartPanelSignature } from "../../client/components/systems/ServiceRestartPanel";
import { ToastProvider } from "../../client/context/ToastContext";
import type { System } from "../../client/lib/systems";
import type { ServiceRestartInfo } from "../../shared/service-restart";

function render(info: ServiceRestartInfo) {
  const system = {
    id: 1,
    name: "Host",
    serviceRestartInfo: info,
    serviceRestartCount: info.services.length,
    serviceRestartSkipPatterns: null,
    activeOperation: null,
  } as unknown as System;
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <ServiceRestartPanel system={system} readOnly={false} busy={false} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const empty: ServiceRestartInfo = {
  status: "ok",
  init: "systemd",
  services: [],
  managerNeedsReexec: false,
  sessionProcessCount: 0,
  otherProcesses: [],
};

describe("ServiceRestartPanel", () => {
  test("renders nothing when a complete scan found nothing", () => {
    expect(render(empty)).toBe("");
  });

  test("asks for a refresh when every service restarted but the check afterwards did not finish", () => {
    const html = render({ ...empty, stale: true });
    expect(html).toContain("Service restart check did not finish");
    expect(html).toContain("Refresh the system");
  });

  test("leaves an incomplete scan to the warning banner on the system page", () => {
    expect(render({ ...empty, status: "denied" })).toBe("");
    expect(render({ ...empty, status: "partial" })).toBe("");
    expect(render({ ...empty, status: "unsupported" })).toBe("");
    const withFindings = render({ ...empty, status: "partial", managerNeedsReexec: true });
    expect(withFindings).toContain("daemon-reexec");
    expect(withFindings).not.toContain("incomplete");
  });

  test("recommends daemon-reexec only for systemd", () => {
    expect(render({ ...empty, managerNeedsReexec: true })).toContain("systemctl daemon-reexec");
    const openrc = render({ ...empty, init: "openrc", managerNeedsReexec: true });
    expect(openrc).not.toContain("daemon-reexec");
    expect(openrc).toContain("Reboot the system");
  });

  test("lists restartable services and collapses skipped ones by default", () => {
    const service = (unit: string) => ({
      unit,
      processes: [{ pid: 100, comm: unit.replace(".service", "") }],
      files: ["/usr/lib/libc.so.6"],
    });
    const html = render({ ...empty, services: [service("nginx.service"), service("dbus.service")] });
    expect(html).toContain("nginx.service");
    expect(html).toContain("Skipped services (1)");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("dbus.service");
  });
});

describe("getServiceRestartPanelSeverity", () => {
  test("warns about processes outside a service unless they are on the skip list", () => {
    const otherProcesses = [{ pid: 1400, comm: "dnsmasq" }];
    const severity = (info: ServiceRestartInfo, serviceRestartSkipPatterns: string[] | null = null) =>
      getServiceRestartPanelSeverity({ serviceRestartInfo: info, serviceRestartSkipPatterns });
    expect(severity({ ...empty, init: "other", otherProcesses })).toBe("warning");
    expect(severity({ ...empty, init: "other", otherProcesses }, ["dnsmasq"])).toBe("info");
    expect(severity({ ...empty, otherProcesses })).toBe("warning");
    expect(severity({ ...empty, otherProcesses }, ["dnsmasq"])).toBe("info");
    expect(severity({ ...empty, managerNeedsReexec: true })).toBe("info");
  });
});

describe("getServiceRestartPanelSignature", () => {
  const service = (unit: string, ...pids: number[]) => ({ unit, processes: pids.map((pid) => ({ pid, comm: unit })), files: [] });
  const signature = (...services: ReturnType<typeof service>[]) =>
    getServiceRestartPanelSignature({ ...empty, services });

  test("stays the same while the same services wait for a restart", () => {
    expect(signature(service("nginx", 10, 11), service("cron", 5))).toBe(signature(service("cron", 5), service("nginx", 42, 10)));
  });

  test("changes for another affected program outside a service", () => {
    const other = (...names: string[]) => getServiceRestartPanelSignature({
      ...empty, otherProcesses: names.map((comm, index) => ({ pid: 100 + index, comm })),
    });
    expect(other("odhcpd", "dnsmasq")).toBe(other("dnsmasq", "odhcpd", "odhcpd"));
    expect(other("odhcpd", "dnsmasq")).not.toBe(other("dnsmasq"));
  });

  test("changes for another service, a restarted service, and an unfinished scan", () => {
    const before = signature(service("nginx", 10));
    expect(signature(service("nginx", 10), service("cron", 5))).not.toBe(before);
    expect(signature(service("nginx", 900))).not.toBe(before);
    expect(getServiceRestartPanelSignature({ ...empty, services: [service("nginx", 10)], stale: true })).not.toBe(before);
  });
});
