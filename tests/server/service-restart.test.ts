import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "child_process";
import { randomBytes } from "crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { customScripts, systems, updateHistory } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { initSSHManager } from "../../server/ssh/connection";
import {
  NEEDRESTART_COMMAND,
  NEEDRESTART_SCAN_SCRIPT,
  PROCD_SERVICES_AWK,
  SERVICE_RESTART_CLASSIFIER_AWK,
  SERVICE_RESTART_SCAN_COMMAND,
  SERVICE_RESTART_SCAN_SCRIPT,
  SYSTEM_INFO_CMD,
  mergeNeedrestartScan,
  parseNeedrestartScan,
  parseServiceRestartScan,
  parseServiceRestartSection,
  parseSystemInfo,
  type NeedrestartScan,
} from "../../server/ssh/system-info";
import { buildCommandReference, normalizeCommandForSudoers } from "../../server/services/command-reference";
import {
  buildOperationKey,
  createScript,
  getBuiltinScripts,
  hasCustomRestartScript,
  renderCommandTemplate,
  resolveRuntimeSteps,
  setSystemOverrides,
} from "../../server/services/script-service";
import { buildSudoersPreview } from "../../server/services/sudoers-preview";
import * as systemService from "../../server/services/system-service";
import * as outputStream from "../../server/services/output-stream";
import { deriveLiveActivitySteps } from "../../client/lib/activity-steps";
import { RestartServicesRequestError, checkUpdates, restartServices } from "../../server/services/update-service";
import systemsRoutes from "../../server/routes/systems";
import { createCredential } from "../../server/services/credential-service";
import { countServicesNeedingRestart, isNeedrestartProblem, type ServiceRestartInfo } from "../../shared/service-restart";

const OS_SECTION = "===OS===\nNAME=\"Debian\"\nPRETTY_NAME=\"Debian GNU/Linux 12\"\nID=debian\n";

function restartSection(lines: string[], status = "ok"): string {
  return ["===RESTART_SERVICES===", "INIT=systemd", `STATUS=${status}`, ...lines].join("\n") + "\n";
}

function scan(units: string[]): ServiceRestartInfo {
  return {
    status: "ok",
    init: "systemd",
    services: units.map((unit, index) => ({
      unit,
      processes: [{ pid: 100 + index, comm: unit.replace(/\.service$/, "") }],
      files: ["/usr/lib/libssl.so.3"],
    })),
    managerNeedsReexec: false,
    sessionProcessCount: 0,
    otherProcesses: [],
  };
}

function nrScan(
  status: NeedrestartScan["status"],
  services: string[],
  flags: Partial<Pick<NeedrestartScan, "managerNeedsReexec" | "userManagers" | "reboot">> = {},
): NeedrestartScan {
  return { status, services, managerNeedsReexec: false, userManagers: false, ...flags };
}

describe("service restart detection", () => {
  test("keeps the scan out of system info and its elevated command extractable for sudoers", () => {
    expect(SYSTEM_INFO_CMD).not.toContain("===RESTART_SERVICES===");
    expect(SYSTEM_INFO_CMD).not.toContain("sudo");
    expect(SERVICE_RESTART_SCAN_SCRIPT).toContain(`sudo -S -p '' ${SERVICE_RESTART_SCAN_COMMAND} 2>/dev/null\n`);
    expect(normalizeCommandForSudoers(SERVICE_RESTART_SCAN_SCRIPT)).toBe(SERVICE_RESTART_SCAN_COMMAND);
  });

  test("runs grep by absolute path and prints a sentinel that proves the scan ran", () => {
    expect(SERVICE_RESTART_SCAN_COMMAND).toContain("-exec /bin/grep ");
    expect(SERVICE_RESTART_SCAN_COMMAND).toMatch(/-o -path \/proc\/1\/root -print$/);
    // Denials are detected by the missing sentinel, not by matching sudo's wording.
    expect(SERVICE_RESTART_SCAN_SCRIPT).not.toContain("'^sudo: '");
    expect(SERVICE_RESTART_SCAN_SCRIPT).toContain("grep -qxF '/proc/1/root'");
  });

  test("parses services, the service manager, sessions, and other processes", () => {
    const result = parseServiceRestartSection([
      "INIT=systemd",
      "STATUS=ok",
      "SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3\t/usr/sbin/nginx",
      "SERVICE\tnginx.service\t813\tnginx\t/usr/lib/libssl.so.3",
      "SERVICE\tbad;name.service\t9\tx\t/usr/lib/x.so",
      "SERVICE\tapache2.service\tnot-a-pid\tapache2",
      "MANAGER\t-\t1\tsystemd\t/usr/lib/libc.so.6",
      "SESSION\t-\t4000\tbash\t/usr/lib/libc.so.6",
      "SESSION\t-\t4001\tvim\t/usr/lib/libc.so.6",
      "PROCESS\t-\t3000\tqemu-system-x86\t/usr/bin/qemu-system-x86_64",
    ].join("\n"));

    expect(result).toEqual({
      status: "ok",
      init: "systemd",
      services: [{
        unit: "nginx.service",
        processes: [{ pid: 812, comm: "nginx" }, { pid: 813, comm: "nginx" }],
        files: ["/usr/lib/libssl.so.3", "/usr/sbin/nginx"],
      }],
      managerNeedsReexec: true,
      sessionProcessCount: 2,
      otherProcesses: [{ pid: 3000, comm: "qemu-system-x86" }],
    });
  });

  test("keeps every program outside a service when one has many processes", () => {
    const lines = Array.from({ length: 60 }, (_, index) => `PROCESS\t-\t${3000 + index}\tkvm\t/usr/bin/kvm`);
    const result = parseServiceRestartSection(
      ["INIT=systemd", "STATUS=ok", ...lines, "PROCESS\t-\t9000\tmydaemon\t/usr/lib/libssl.so.3"].join("\n"),
    );

    expect(result.otherProcesses).toHaveLength(50);
    expect(result.otherProcesses).toContainEqual({ pid: 9000, comm: "mydaemon" });
    expect(countServicesNeedingRestart(result, ["kvm"])).toBe(1);
  });

  test("skips processes that exited during the scan, but not ones hidden by hidepid", () => {
    const proc = mkdtempSync(join(tmpdir(), "ludash-fake-proc-"));
    try {
      const classify = () => execFileSync(
        "awk",
        ["-v", "self=0", "-v", `proc=${proc}`, SERVICE_RESTART_CLASSIFIER_AWK],
        { input: [812, 907].map((pid) => `/proc/${pid}/maps:7f00-7f01 r-xp 00000000 08:01 123 /usr/lib/libssl.so.3 (deleted)`).join("\n") },
      ).toString().trim().split("\n").map((line) => line.split("\t").slice(0, 4).join(" "));

      // hidepid: no name is readable, so a missing one says nothing.
      expect(classify()).toEqual(["PROCESS - 812 ", "PROCESS - 907 "]);

      for (const [pid, comm] of [[1, "systemd"], [907, "kvm"]] as const) {
        mkdirSync(join(proc, String(pid)));
        writeFileSync(join(proc, String(pid), "cgroup"), "0::/qemu.slice/100.scope\n");
        writeFileSync(join(proc, String(pid), "comm"), `${comm}\n`);
      }
      expect(classify()).toEqual(["PROCESS - 907 kvm"]);
    } finally {
      rmSync(proc, { recursive: true, force: true });
    }
  });

  test("produces a script that sh can parse", () => {
    // The classifier is single-quoted in the script; a quote in it breaks everything.
    expect(SERVICE_RESTART_CLASSIFIER_AWK).not.toContain("'");
    execFileSync("sh", ["-n"], { input: SERVICE_RESTART_SCAN_SCRIPT });
    execFileSync("sh", ["-n"], { input: SYSTEM_INFO_CMD });
  });

  test("classifies processes by cgroup and skips guests", () => {
    const proc = mkdtempSync(join(tmpdir(), "ludash-fake-proc-"));
    try {
      const processes: Array<[number, string, string]> = [
        [1, "systemd", "0::/init.scope"],
        [812, "nginx", "0::/system.slice/nginx.service"],
        [813, "getty", "0::/system.slice/system-getty.slice/getty@tty1.service"],
        [900, "systemd", "0::/machine.slice/machine-demo.scope/init.scope"],
        [901, "nginx", "0::/lxc/101/ns/system.slice/nginx.service"],
        [902, "nginx", "0::/system.slice/docker-abc.scope"],
        [903, "nginx", "0::/machine.slice/libpod-abc.scope/container/init.scope"],
        [904, "sshd", "0::/openrc.sshd"],
        [905, "crond", "1:name=openrc:/crond\n0::/"],
        [906, "bash", "0::/user.slice/user-1000.slice/session-1.scope"],
        [907, "qemu", "0::/qemu.slice/100.scope"],
        // systemd-udevd keeps its processes in cgroups below its unit.
        [908, "systemd-udevd", "0::/system.slice/systemd-udevd.service/udev"],
        // Containers a unit runs in its own cgroup.
        [909, "nginx", "0::/system.slice/web.service/libpod-payload-abc"],
        [910, "nginx", "0::/system.slice/demo.service/payload/system.slice/nginx.service"],
      ];
      for (const [pid, comm, cgroup] of processes) {
        mkdirSync(join(proc, String(pid)));
        writeFileSync(join(proc, String(pid), "cgroup"), `${cgroup}\n`);
        writeFileSync(join(proc, String(pid), "comm"), `${comm}\n`);
      }
      const input = processes
        .map(([pid]) => `/proc/${pid}/maps:7f00-7f01 r-xp 00000000 08:01 123 /usr/lib/libssl.so.3 (deleted)`)
        .concat(["/proc/1/root", "/proc/812/maps:7f00-7f01 rw-s 00000000 00:01 9 /memfd:x (deleted)"])
        .join("\n");

      const output = execFileSync("awk", ["-v", "self=0", "-v", `proc=${proc}`, SERVICE_RESTART_CLASSIFIER_AWK], { input })
        .toString().trim().split("\n").map((line) => line.split("\t").slice(0, 3).join(" "));

      expect(output).toEqual([
        "MANAGER - 1",
        "SERVICE nginx.service 812",
        "SERVICE getty@tty1.service 813",
        "SERVICE sshd 904",
        "SERVICE crond 905",
        "SESSION - 906",
        "PROCESS - 907",
        "SERVICE systemd-udevd.service 908",
      ]);
    } finally {
      rmSync(proc, { recursive: true, force: true });
    }
  });

  test("maps processes to OpenWrt services through procd and their parents", () => {
    const proc = mkdtempSync(join(tmpdir(), "ludash-fake-proc-"));
    try {
      // Shape of `ubus call service list` on OpenWrt 25.12.
      const instance = (pid: number, data = {}) => ({ running: true, pid, command: ["/usr/sbin/x", "-p", "22"], data });
      const ubus = JSON.stringify({
        cron: {},
        dnsmasq: { instances: { cfg01411c: instance(1400), cfg02: { running: false, command: ["x"] } } },
        dropbear: { instances: { instance1: instance(693, { mdns: { ssh_22: { pid: 5000 } } }) } },
        "bad name": { instances: { instance1: instance(800) } },
        network: { instances: { instance1: instance(811) }, data: { x: { pid: 6000 } } },
      }, null, "\t");
      const services = execFileSync("awk", [PROCD_SERVICES_AWK], { input: ubus }).toString();
      expect(services).toBe("procd 1400 dnsmasq\nprocd 693 dropbear\nprocd 811 network\n");

      const processes: Array<[number, string, number]> = [
        [1, "procd", 0],
        [693, "dropbear", 1],
        [1400, "dnsmasq", 1],
        [1401, "dnsmasq", 1400],
        [900, "udhcpc", 811],
        // A login: restarting dropbear would not end it.
        [1500, "dropbear", 693],
        [1501, "ash", 1500],
        [1600, "askfirst", 1],
      ];
      for (const [pid, comm, parent] of [...processes, [811, "netifd", 1] as const]) {
        mkdirSync(join(proc, String(pid)));
        writeFileSync(join(proc, String(pid), "cgroup"), "0::/\n");
        writeFileSync(join(proc, String(pid), "comm"), `${comm}\n`);
        writeFileSync(join(proc, String(pid), "status"), `Name:\t${comm}\nPid:\t${pid}\nPPid:\t${parent}\n`);
      }
      const classify = (prefix: string) => execFileSync(
        "awk",
        ["-v", "self=0", "-v", `proc=${proc}`, SERVICE_RESTART_CLASSIFIER_AWK],
        { input: prefix + processes.map(([pid]) => `/proc/${pid}/maps:7f00-7f01 r-xp 00000000 08:01 123 /lib/libc.so (deleted)`).join("\n") },
      ).toString().trim().split("\n").map((line) => line.split("\t").slice(0, 4).join(" "));

      expect(classify(services)).toEqual([
        "MANAGER - 1 procd",
        "SERVICE dropbear 693 dropbear",
        "SERVICE dnsmasq 1400 dnsmasq",
        "SERVICE dnsmasq 1401 dnsmasq",
        "SERVICE network 900 udhcpc",
        "SESSION - 1500 dropbear",
        "SESSION - 1501 ash",
        "PROCESS - 1600 askfirst",
      ]);
      // Without procd's list, for example when the login is not root.
      expect(classify("\n").filter((line) => line.startsWith("SERVICE"))).toEqual([]);
    } finally {
      rmSync(proc, { recursive: true, force: true });
    }
  });

  test("ignores mappings without execute permission, such as deleted .NET assemblies", () => {
    const proc = mkdtempSync(join(tmpdir(), "ludash-fake-proc-"));
    try {
      for (const [pid, unit] of [[700, "requestrr.service"], [812, "nginx.service"]] as const) {
        mkdirSync(join(proc, String(pid)));
        writeFileSync(join(proc, String(pid), "cgroup"), `0::/system.slice/${unit}\n`);
        writeFileSync(join(proc, String(pid), "comm"), "x\n");
      }
      const input = [
        "/proc/700/maps:7f00-7f01 r--p 00000000 08:01 55 /opt/requestrr/config/tmp/slashcommandsbuilder-35ee.dll (deleted)",
        "/proc/812/maps:7f00-7f01 r--p 00000000 08:01 123 /usr/lib/libssl.so.3 (deleted)",
        "/proc/812/maps:7f01-7f02 r-xp 00001000 08:01 123 /usr/lib/libssl.so.3 (deleted)",
        "/proc/1/root",
      ].join("\n");

      const output = execFileSync("awk", ["-v", "self=0", "-v", `proc=${proc}`, SERVICE_RESTART_CLASSIFIER_AWK], { input })
        .toString().trim().split("\n");

      expect(output).toEqual(["SERVICE\tnginx.service\t812\tx\t/usr/lib/libssl.so.3"]);
    } finally {
      rmSync(proc, { recursive: true, force: true });
    }
  });

  test("runs needrestart in batch and advanced mode by absolute path as its own sudo command", () => {
    // Advanced mode, because a configured easy mode lists no services even in batch mode.
    expect(NEEDRESTART_COMMAND).toBe("/usr/sbin/needrestart -b -m a");
    expect(NEEDRESTART_SCAN_SCRIPT).toContain(`sudo -S -p '' ${NEEDRESTART_COMMAND} 2>/dev/null\n`);
    expect(normalizeCommandForSudoers(NEEDRESTART_SCAN_SCRIPT)).toBe(NEEDRESTART_COMMAND);
    expect(SERVICE_RESTART_SCAN_SCRIPT).not.toContain(NEEDRESTART_COMMAND);
    execFileSync("sh", ["-n"], { input: NEEDRESTART_SCAN_SCRIPT });
  });

  test("tells sudo refusals, tool failures, and failed scans apart, whoever runs the tests", () => {
    const dir = mkdtempSync(join(tmpdir(), "ludash-needrestart-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      for (const tool of ["grep", "sed", "head"]) {
        const path = execFileSync("sh", ["-c", `command -v ${tool}`]).toString().trim();
        symlinkSync(path, join(bin, tool));
      }
      const header = 'echo "NEEDRESTART-VER: 3.6"\necho "NEEDRESTART-SVC: kometa-webui.service"\n';
      // id and sudo are stubs, so the branch does not depend on the user running
      // the tests (CI builds as root). The sudo stub drops -S -p '' and runs the rest.
      const run = (options: { uid: number; sudo?: "allow" | "refuse"; needrestart: string }) => {
        writeFileSync(join(bin, "id"), `#!/bin/sh\necho ${options.uid}\n`, { mode: 0o755 });
        rmSync(join(bin, "sudo"), { force: true });
        if (options.sudo) {
          writeFileSync(join(bin, "sudo"), options.sudo === "allow"
            ? '#!/bin/sh\nshift 3\nexec "$@"\n'
            : '#!/bin/sh\necho "Sorry, user updater is not allowed to execute this." >&2\nexit 1\n', { mode: 0o755 });
        }
        const fake = join(dir, "needrestart");
        writeFileSync(fake, `#!/bin/sh\n${options.needrestart}`, { mode: 0o755 });
        const script = NEEDRESTART_SCAN_SCRIPT.replaceAll("/usr/sbin/needrestart", fake);
        return parseNeedrestartScan(execFileSync("/bin/sh", ["-c", script], { env: { PATH: bin } }).toString());
      };
      const found = ["kometa-webui.service"];

      expect(run({ uid: 0, needrestart: header })).toEqual(nrScan("ok", found));
      expect(run({ uid: 1000, sudo: "allow", needrestart: header })).toEqual(nrScan("ok", found));
      expect(run({ uid: 1000, needrestart: header })).toEqual(nrScan("partial", found));
      expect(run({ uid: 1000, sudo: "refuse", needrestart: header })).toEqual(nrScan("not_started", []));
      // needrestart prints its version before it scans; a later error voids the list.
      expect(run({ uid: 0, needrestart: `${header}exit 2\n` })).toEqual(nrScan("failed", []));
      expect(run({ uid: 1000, sudo: "allow", needrestart: `${header}exit 2\n` })).toEqual(nrScan("failed", []));
      // Through sudo, a start failure looks like a refusal; even exit status 1
      // can be either, so both get the same status that names both causes.
      expect(run({ uid: 1000, sudo: "allow", needrestart: 'echo "Can\'t locate NeedRestart.pm" >&2\nexit 1\n' }))
        .toEqual(nrScan("not_started", []));
      expect(run({ uid: 1000, sudo: "allow", needrestart: "exit 255\n" })).toEqual(nrScan("not_started", []));
      // As root it cannot be sudo, so a start failure is a failure.
      expect(run({ uid: 0, needrestart: "exit 1\n" })).toEqual(nrScan("failed", []));
      // Kernel and microcode status lines pass through; other batch lines do not.
      const withStatus = `${header}echo "NEEDRESTART-KCUR: 6.18.64+"\necho "NEEDRESTART-KEXP: 6.18.67+"\n` +
        'echo "NEEDRESTART-KSTA: 3"\necho "NEEDRESTART-UCSTA: 2"\necho "NEEDRESTART-UCCUR: 0x003d"\n' +
        'echo "NEEDRESTART-UCEXP: 0x003e"\necho "NEEDRESTART-SESS: 1000 @ session #2"\n';
      expect(run({ uid: 0, needrestart: withStatus })).toEqual(nrScan("ok", found, {
        reboot: {
          kernel: { current: "6.18.64+", expected: "6.18.67+" },
          microcode: { current: "0x003d", expected: "0x003e" },
        },
      }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses needrestart's services and drops them when it could not run as root", () => {
    const output = (status: string, lines: string[]) =>
      ["noise", "===NEEDRESTART===", `STATUS=${status}`, ...lines, "===OS===", "kometa.service"].join("\n");

    expect(parseNeedrestartScan("")).toBeNull();
    expect(parseNeedrestartScan(output("ok", ["kometa-webui.service", "bad;name", "kometa-webui.service", "nginx"])))
      .toEqual(nrScan("ok", ["kometa-webui.service", "nginx"]));
    expect(parseNeedrestartScan(output("partial", ["kometa-webui.service"])))
      .toEqual(nrScan("partial", ["kometa-webui.service"]));
    expect(parseNeedrestartScan(output("not_started", ["kometa-webui.service"]))).toEqual(nrScan("not_started", []));
    expect(parseNeedrestartScan(output("missing", []))).toEqual(nrScan("missing", []));
    expect(isNeedrestartProblem("missing")).toBe(true);
    expect(isNeedrestartProblem("ok")).toBe(false);
    expect(parseNeedrestartScan(output("bogus", ["x.service"]))).toEqual(nrScan("failed", []));
  });

  test("reads kernel and microcode updates that need a reboot from needrestart", () => {
    const output = (status: string, lines: string[]) =>
      ["===NEEDRESTART===", `STATUS=${status}`, ...lines, "nginx.service"].join("\n");
    // The two outputs from the issue: a self-built kernel, and Proxmox with new microcode.
    const custom = ["NEEDRESTART-KCUR: 6.18.64+", "NEEDRESTART-KEXP: 6.18.67+", "NEEDRESTART-KSTA: 3",
      "NEEDRESTART-UCSTA: 1", "NEEDRESTART-UCCUR: 0x00f8", "NEEDRESTART-UCEXP: 0x00f8"];
    expect(parseNeedrestartScan(output("ok", custom))).toEqual(nrScan("ok", ["nginx.service"], {
      reboot: { kernel: { current: "6.18.64+", expected: "6.18.67+" } },
    }));
    const pve = ["NEEDRESTART-KCUR: 7.0.14-30-pve", "NEEDRESTART-KEXP: 7.0.14-32-pve", "NEEDRESTART-KSTA: 3",
      "NEEDRESTART-UCSTA: 2", "NEEDRESTART-UCCUR: 0x003d", "NEEDRESTART-UCEXP: 0x003e"];
    expect(parseNeedrestartScan(output("ok", pve))?.reboot).toEqual({
      kernel: { current: "7.0.14-30-pve", expected: "7.0.14-32-pve" },
      microcode: { current: "0x003d", expected: "0x003e" },
    });
    // An ABI compatible upgrade keeps the release name.
    expect(parseNeedrestartScan(output("ok", ["NEEDRESTART-KSTA: 2", "NEEDRESTART-KCUR: 6.1.0-30-amd64",
      "NEEDRESTART-KEXP: 6.1.0-30-amd64"]))?.reboot)
      .toEqual({ kernel: { current: "6.1.0-30-amd64", expected: "6.1.0-30-amd64" } });
    // Unknown and current states flag nothing.
    for (const lines of [["NEEDRESTART-KSTA: 0", "NEEDRESTART-UCSTA: 0"], ["NEEDRESTART-KSTA: 1", "NEEDRESTART-UCSTA: 1"], []]) {
      expect(parseNeedrestartScan(output("ok", lines))).toEqual(nrScan("ok", ["nginx.service"]));
    }
    // Unexpected versions are not stored. A pending microcode update still
    // counts; a kernel upgrade whose versions cannot be compared does not.
    expect(parseNeedrestartScan(output("ok", ["NEEDRESTART-KSTA: 3", "NEEDRESTART-KCUR: <script>",
      "NEEDRESTART-KEXP: 6.1.0-31-amd64", "NEEDRESTART-UCSTA: 2", "NEEDRESTART-UCCUR: 0x003d; reboot"]))?.reboot)
      .toEqual({ microcode: { current: "", expected: "" } });
    // needrestart expects the image it would boot, which may be another variant:
    // Arch running linux-lts with a newer linux kernel installed.
    for (const expected of ["6.12.8-arch1-1", "6.6.60-1-lts"]) {
      expect(parseNeedrestartScan(output("ok", ["NEEDRESTART-KSTA: 3", "NEEDRESTART-KCUR: 6.6.69-1-lts",
        `NEEDRESTART-KEXP: ${expected}`]))?.reboot).toBeUndefined();
    }
    expect(parseNeedrestartScan(output("ok", ["NEEDRESTART-KSTA: 3", "NEEDRESTART-KCUR: 6.6.69-1-lts",
      "NEEDRESTART-KEXP: 6.6.70-1-lts"]))?.reboot)
      .toEqual({ kernel: { current: "6.6.69-1-lts", expected: "6.6.70-1-lts" } });
    // A same-release rebuild counts whatever its name looks like.
    expect(parseNeedrestartScan(output("ok", ["NEEDRESTART-KSTA: 2", "NEEDRESTART-KCUR: 6.18.67-1",
      "NEEDRESTART-KEXP: 6.18.67-1"]))?.reboot).toEqual({ kernel: { current: "6.18.67-1", expected: "6.18.67-1" } });
    // Git suffixes of self-built kernels do not hide a version upgrade.
    expect(parseNeedrestartScan(output("ok", ["NEEDRESTART-KSTA: 3", "NEEDRESTART-KCUR: 6.18.64-00001-g292a089d78d3",
      "NEEDRESTART-KEXP: 6.18.67-00002-g837b1e2a1234"]))?.reboot?.kernel).toBeDefined();
    // An ABI compatible upgrade of another variant does not count either.
    expect(parseNeedrestartScan(output("ok", ["NEEDRESTART-KSTA: 2", "NEEDRESTART-KCUR: 6.6.69-1-lts",
      "NEEDRESTART-KEXP: 6.12.8-arch1-1"]))?.reboot).toBeUndefined();
    // A needrestart that did not run reports nothing.
    expect(parseNeedrestartScan(output("failed", pve))).toEqual(nrScan("failed", []));
    expect(parseNeedrestartScan(output("not_started", pve))).toEqual(nrScan("not_started", []));

    const merged = mergeNeedrestartScan(scan([]), parseNeedrestartScan(output("ok", pve)));
    expect(merged.needrestartReboot?.microcode).toEqual({ current: "0x003d", expected: "0x003e" });
    expect(mergeNeedrestartScan(scan([]), nrScan("ok", [])).needrestartReboot).toBeUndefined();
  });

  test("keeps needrestart's PID 1 and user manager entries out of the services", () => {
    const output = (status: string) => ["===NEEDRESTART===", `STATUS=${status}`,
      "systemd-manager", "systemd-user", "nginx.service"].join("\n");
    const parsed = parseNeedrestartScan(output("ok"));
    expect(parsed).toEqual(nrScan("ok", ["nginx.service"], { managerNeedsReexec: true, userManagers: true }));
    expect(parseNeedrestartScan(["===NEEDRESTART===", "STATUS=ok", "sysv-init"].join("\n")))
      .toEqual(nrScan("ok", [], { managerNeedsReexec: true }));
    // A refused needrestart reports nothing, its PID 1 finding included.
    expect(parseNeedrestartScan(output("not_started"))).toEqual(nrScan("not_started", []));

    const merged = mergeNeedrestartScan(scan([]), parsed);
    expect(merged.services.map((service) => service.unit)).toEqual(["nginx.service"]);
    expect(merged).toMatchObject({ managerNeedsReexec: true, sessionProcessCount: 1 });
    // The /proc scan's own session count is kept when it found more.
    const withSessions = mergeNeedrestartScan({ ...scan([]), sessionProcessCount: 4 }, nrScan("ok", [], { userManagers: true }));
    expect(withSessions).toMatchObject({ managerNeedsReexec: false, sessionProcessCount: 4, services: [] });
  });

  test("adds needrestart's services to the scan without replacing what the scan found", () => {
    const merged = mergeNeedrestartScan(scan(["nginx.service"]), nrScan("ok", ["nginx.service", "kometa-webui.service"]));

    expect(merged.needrestart).toBe("ok");
    expect(merged.services).toEqual([
      { unit: "kometa-webui.service", processes: [], files: [], needrestartOnly: true },
      scan(["nginx.service"]).services[0],
    ]);
    expect(mergeNeedrestartScan(scan([]), null)).toMatchObject({ needrestart: "failed", services: [] });
  });

  test("reports a refused or partial scan", () => {
    expect(parseServiceRestartSection("INIT=systemd\nSTATUS=denied").status).toBe("denied");
    expect(parseServiceRestartSection("INIT=openrc\nSTATUS=partial")).toMatchObject({ status: "partial", init: "openrc" });
    expect(parseServiceRestartSection("INIT=other\nSTATUS=unsupported").status).toBe("unsupported");
    expect(parseServiceRestartSection("INIT=other\nSTATUS=bogus").status).toBe("ok");
  });

  test("leaves the field empty when a system-info script prints no scan", () => {
    expect(parseSystemInfo(OS_SECTION).serviceRestart).toBeNull();
    expect(parseSystemInfo(OS_SECTION + restartSection([])).serviceRestart?.status).toBe("ok");
  });

  test("parses only the scan section of the scan output", () => {
    expect(parseServiceRestartScan("")).toBeNull();
    expect(parseServiceRestartScan(restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/x.so"]) + OS_SECTION))
      .toMatchObject({ status: "ok", services: [{ unit: "nginx.service" }] });
    expect(parseServiceRestartScan(restartSection([], "denied"))?.status).toBe("denied");
  });
});

describe("restart services script", () => {
  test("substitutes only valid service names", () => {
    expect(renderCommandTemplate("systemctl restart -- {{service}}", { service: "nginx.service" }))
      .toBe("systemctl restart -- nginx.service");
    expect(() => renderCommandTemplate("systemctl restart -- {{service}}", { service: "x; reboot" }))
      .toThrow(/Invalid service name/);
  });

  test("lists no scan or restart commands while detection is off", () => {
    const reference = buildCommandReference({
      pkgManager: "apt",
      detectedPkgManagers: JSON.stringify(["apt"]),
      disabledPkgManagers: null,
    });
    expect(reference.exact.some((entry) => entry.id === "service-restart-scan")).toBe(false);
    expect(reference.sudoers.some((entry) => entry.category === "restart_services")).toBe(false);
    expect(reference.sudoers.some((entry) => entry.command === SERVICE_RESTART_SCAN_COMMAND)).toBe(false);
  });

  test("lists restart commands as commented sudoers rules with exact rules for flagged services", () => {
    const reference = buildCommandReference({
      pkgManager: "apt",
      detectedPkgManagers: JSON.stringify(["apt"]),
      disabledPkgManagers: null,
      serviceRestartEnabled: 1,
    });
    const restartEntries = reference.sudoers.filter((entry) => entry.category === "restart_services");
    expect(restartEntries.map((entry) => entry.command)).toEqual([
      "systemctl try-restart -- <service>",
      "rc-service --ifstarted <service> restart",
    ]);
    expect(reference.sudoers.some((entry) => entry.command === SERVICE_RESTART_SCAN_COMMAND)).toBe(true);
    expect(reference.sudoers.some((entry) => entry.command === NEEDRESTART_COMMAND)).toBe(false);

    const preview = buildSudoersPreview({
      username: "updater",
      commandReference: reference,
      executablePaths: new Map([
        ["find", "/usr/bin/find"],
        ["apt-get", "/usr/bin/apt-get"],
        ["dpkg", "/usr/bin/dpkg"],
        ["reboot", "/usr/sbin/reboot"],
        ["systemctl", "/usr/bin/systemctl"],
      ]),
      restartServices: ["nginx.service", "bad name"],
    });

    expect(preview.content).toContain(
      `\nupdater ALL=(root) NOPASSWD: /usr/bin/${SERVICE_RESTART_SCAN_COMMAND}\n`,
    );
    expect(preview.content).toContain("# updater ALL=(root) NOPASSWD: /usr/bin/systemctl try-restart -- nginx.service\n");
    expect(preview.content).toContain("# updater ALL=(root) NOPASSWD: /usr/bin/systemctl try-restart -- *\n");
    expect(preview.content).not.toMatch(/^updater .*systemctl/m);
    // rc-service is not on this host, and invalid names never become rules.
    expect(preview.content).not.toContain("rc-service");
    expect(preview.content).not.toContain("bad name");
  });
});

describe("needrestart sudoers rule", () => {
  test("is an active exact rule only while needrestart is turned on", () => {
    const system = {
      pkgManager: "apt",
      detectedPkgManagers: JSON.stringify(["apt"]),
      disabledPkgManagers: null,
    };
    expect(buildCommandReference({ ...system, serviceRestartNeedrestart: 1 }).sudoers
      .some((entry) => entry.command === NEEDRESTART_COMMAND)).toBe(false);

    const reference = buildCommandReference({ ...system, serviceRestartEnabled: 1, serviceRestartNeedrestart: 1 });
    expect(reference.exact.some((entry) => entry.id === "service-restart-needrestart")).toBe(true);
    const preview = buildSudoersPreview({
      username: "updater",
      commandReference: reference,
      executablePaths: new Map([["find", "/usr/bin/find"]]),
      restartServices: [],
    });
    expect(preview.content).toContain("\nupdater ALL=(root) NOPASSWD: /usr/sbin/needrestart -b -m a\n");
  });
});

describe("restart sudoers rules", () => {
  test("keeps a fixed restart command from a custom script commented", () => {
    const preview = buildSudoersPreview({
      username: "updater",
      commandReference: {
        exact: [],
        warnings: [],
        envKeep: [],
        sudoers: [
          {
            id: "restart-services:sudo:0",
            category: "restart_services",
            label: "Restart nginx",
            purpose: "",
            pkgManager: null,
            command: "systemctl restart nginx.service",
            sudoersSafety: "exact",
          },
          {
            id: "reboot:sudo:0",
            category: "reboot",
            label: "Reboot",
            purpose: "",
            pkgManager: null,
            command: "reboot",
            sudoersSafety: "exact",
          },
        ],
      },
      executablePaths: new Map([["systemctl", "/usr/bin/systemctl"], ["reboot", "/usr/sbin/reboot"]]),
      restartServices: ["nginx.service"],
    });

    expect(preview.content).toContain("\nupdater ALL=(root) NOPASSWD: /usr/sbin/reboot \"\"\n");
    expect(preview.content).toContain("# updater ALL=(root) NOPASSWD: /usr/bin/systemctl restart nginx.service\n");
    expect(preview.content).not.toMatch(/^updater .*systemctl/m);
  });
});

describe("restartServices", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-service-restart-test-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createSystem(units: string[]): number {
    return getDb().insert(systems).values({
      name: "Debian",
      hostname: "debian.local",
      port: 22,
      authType: "password",
      username: "root",
      encryptedPassword: getEncryptor().encrypt("secret"),
      serviceRestartEnabled: 1,
      serviceRestartInfo: JSON.stringify(scan(units)),
      serviceRestartCount: units.length,
    }).returning({ id: systems.id }).get().id;
  }

  function mockSsh(handler: (command: string) => { stdout: string; stderr: string; exitCode: number }) {
    const commands: string[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      return handler(command);
    };
    return commands;
  }

  test("restarts each service separately and refreshes the list", async () => {
    const systemId = createSystem(["nginx.service", "php-fpm.service"]);
    const commands = mockSsh((command) => command.includes("===RESTART_SERVICES===")
      ? { stdout: restartSection([]), stderr: "", exitCode: 0 }
      : command.includes("===OS===")
        ? { stdout: OS_SECTION, stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "", exitCode: 0 });

    const result = await restartServices(systemId, ["nginx.service", "php-fpm.service"]);

    expect(result).toMatchObject({ success: true, status: "success", restarted: ["nginx.service", "php-fpm.service"], failed: [] });
    const restartCommands = commands.filter((command) => command.includes("systemctl try-restart"));
    expect(restartCommands).toHaveLength(2);
    expect(restartCommands[0]).toContain("systemctl try-restart -- nginx.service");
    expect(restartCommands[1]).toContain("systemctl try-restart -- php-fpm.service");

    const system = systemService.getSystem(systemId);
    expect(system?.serviceRestartCount).toBe(0);
    expect(systemService.parseServiceRestartInfo(system?.serviceRestartInfo)?.services).toEqual([]);
    const history = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all().at(-1);
    expect(history).toMatchObject({ action: "restart_services", status: "success" });
    expect(JSON.parse(history?.packages ?? "[]")).toEqual(["nginx.service", "php-fpm.service"]);
    expect(JSON.parse(history?.steps ?? "[]").map((step: { label: string }) => step.label)).toEqual([
      "Connect over SSH",
      "Restart service: nginx.service",
      "Restart service: php-fpm.service",
      "Find services that need a restart",
      "Collect system information",
    ]);
  });

  test("keeps going after one service fails and reports a warning", async () => {
    const systemId = createSystem(["nginx.service", "php-fpm.service"]);
    mockSsh((command) => {
      if (command.includes("===OS===")) return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
      if (command.includes("nginx.service")) {
        return { stdout: "Job for nginx.service failed.\n", stderr: "", exitCode: 1 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const result = await restartServices(systemId, ["nginx.service", "php-fpm.service"]);

    expect(result).toMatchObject({ success: false, status: "warning", restarted: ["php-fpm.service"], failed: ["nginx.service"] });
    const history = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all().at(-1);
    expect(history).toMatchObject({
      status: "warning",
      error: "Could not restart: nginx.service\nnginx.service: Job for nginx.service failed.",
    });
  });

  test("explains a sudo refusal and points to the commented-out sudoers rules", async () => {
    const systemId = createSystem(["cron.service", "ssh.service"]);
    mockSsh((command) => {
      if (command.includes("===OS===")) return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
      if (command.includes("try-restart")) {
        return { stdout: "sudo: a password is required\n", stderr: "", exitCode: 1 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const result = await restartServices(systemId, ["cron.service", "ssh.service"]);

    expect(result).toMatchObject({ status: "failed", failed: ["cron.service", "ssh.service"] });
    expect(result.message).toContain("cron.service: sudo: a password is required");
    expect(result.message).toContain("ssh.service: sudo: a password is required");
    expect(result.message).toContain("The generated sudoers file lists the restart rules commented out");
  });

  test("stops after the SSH connection drops", async () => {
    const systemId = createSystem(["a.service", "b.service"]);
    const commands = mockSsh(() => ({ stdout: "", stderr: "SSH connection closed", exitCode: -1 }));

    const result = await restartServices(systemId, ["a.service", "b.service"]);

    expect(result).toMatchObject({ status: "failed", restarted: [], failed: ["a.service", "b.service"] });
    expect(result.message).toContain("Lost the SSH connection");
    expect(commands.filter((command) => command.includes("systemctl try-restart"))).toHaveLength(1);
    expect(commands.some((command) => command.includes("===OS==="))).toBe(false);
  });

  test("fails only the service whose restart timed out", async () => {
    const systemId = createSystem(["slow.service", "fast.service"]);
    const commands = mockSsh((command) => {
      if (command.includes("===OS===")) return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
      if (command.includes("slow.service")) return { stdout: "", stderr: "Command timed out after 180s", exitCode: -1 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const result = await restartServices(systemId, ["slow.service", "fast.service"]);

    expect(result).toMatchObject({ status: "warning", restarted: ["fast.service"], failed: ["slow.service"] });
    expect(result.message).not.toContain("Lost the SSH connection");
    expect(commands.some((command) => command.includes("===OS==="))).toBe(true);
  });

  test("lists every requested service as failed when SSH cannot connect", async () => {
    const systemId = createSystem(["a.service", "b.service"]);
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).connect = async () => { throw new Error("Connection refused"); };
    (sshManager as any).disconnect = () => {};

    const result = await restartServices(systemId, ["a.service", "b.service"]);

    expect(result).toMatchObject({ status: "failed", restarted: [], failed: ["a.service", "b.service"] });
  });

  test("keeps the list marked out of date when the scan after a restart fails", async () => {
    const systemId = createSystem(["a.service", "b.service"]);
    mockSsh((command) => command.includes("===OS===") || command.includes("===RESTART_SERVICES===")
      ? { stdout: "", stderr: "Command timed out after 120s", exitCode: -1 }
      : { stdout: "", stderr: "", exitCode: 0 });

    const result = await restartServices(systemId, ["a.service"]);

    expect(result.status).toBe("success");
    const system = systemService.getSystem(systemId);
    const info = systemService.parseServiceRestartInfo(system?.serviceRestartInfo);
    expect(info?.stale).toBe(true);
    expect(info?.services.map((service) => service.unit)).toEqual(["b.service"]);
    expect(system?.serviceRestartCount).toBe(1);
    await expect(restartServices(systemId, ["b.service"])).rejects.toThrow(/out of date/);
  });

  test("clears the out-of-date mark with the scan after a restart", async () => {
    const systemId = createSystem(["a.service"]);
    mockSsh((command) => command.includes("===RESTART_SERVICES===")
      ? { stdout: restartSection(["SERVICE\tb.service\t5\tb\t/usr/lib/x.so"]), stderr: "", exitCode: 0 }
      : command.includes("===OS===")
        ? { stdout: OS_SECTION, stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "", exitCode: 0 });

    await restartServices(systemId, ["a.service"]);

    const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    expect(info?.stale).toBeUndefined();
    expect(info?.services.map((service) => service.unit)).toEqual(["b.service"]);
  });

  test("forgets the scan when the system points at another host", () => {
    const systemId = createSystem(["nginx.service"]);
    const system = systemService.getSystem(systemId)!;
    const credentialId = createCredential({
      name: "Root",
      kind: "usernamePassword",
      payload: { username: "root", password: "secret" },
    });
    getDb().update(systems).set({ credentialId }).where(eq(systems.id, systemId)).run();

    systemService.updateSystem(systemId, { name: system.name, hostname: system.hostname, port: system.port, credentialId });
    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(1);

    getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
    // The form still carries the old value; a new host needs a fresh opt-in anyway.
    systemService.updateSystem(systemId, {
      name: system.name, hostname: "other.local", port: system.port, credentialId, serviceRestartNeedrestart: true,
    });
    const updated = systemService.getSystem(systemId);
    expect(updated?.serviceRestartInfo).toBeNull();
    expect(updated?.serviceRestartCount).toBe(0);
    expect(updated?.serviceRestartNeedrestart).toBe(0);
  });

  test("keeps needrestart when an edit leaves the SSH target alone", () => {
    const systemId = createSystem([]);
    const system = systemService.getSystem(systemId)!;
    const credentialId = createCredential({
      name: "Root", kind: "usernamePassword", payload: { username: "root", password: "secret" },
    });
    getDb().update(systems).set({ credentialId, serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();

    systemService.updateSystem(systemId, { name: "Renamed", hostname: system.hostname, port: system.port, credentialId });

    expect(systemService.getSystem(systemId)?.serviceRestartNeedrestart).toBe(1);
  });

  test("refuses built-in restarts on hosts with neither systemd nor OpenRC", async () => {
    const systemId = createSystem([]);
    const info = { ...mergeNeedrestartScan(scan([]), nrScan("ok", ["apache2"])), init: "other" as const };
    getDb().update(systems)
      .set({ serviceRestartNeedrestart: 1, serviceRestartInfo: JSON.stringify(info) })
      .where(eq(systems.id, systemId))
      .run();

    await expect(restartServices(systemId, ["apache2"])).rejects.toThrow(/neither systemd nor OpenRC/);
  });

  test("restarts OpenWrt services through their init scripts", async () => {
    const systemId = createSystem([]);
    const info = { ...scan(["dnsmasq"]), init: "procd" as const };
    getDb().update(systems).set({ serviceRestartInfo: JSON.stringify(info) }).where(eq(systems.id, systemId)).run();
    const commands = mockSsh((command) => command.includes("===RESTART_SERVICES===")
      ? { stdout: "===RESTART_SERVICES===\nINIT=procd\nSTATUS=ok\n", stderr: "", exitCode: 0 }
      : { stdout: command.includes("===OS===") ? OS_SECTION : "", stderr: "", exitCode: 0 });

    expect(await restartServices(systemId, ["dnsmasq"])).toMatchObject({ status: "success", restarted: ["dnsmasq"] });

    const restart = commands.find((command) => command.includes("/etc/init.d/dnsmasq restart"));
    // A restart would start a stopped service, so it runs only while the service does.
    expect(restart).toContain("if /etc/init.d/dnsmasq running; then");
    expect(restart).not.toContain("sudo -S -p '' /etc/init.d");
    expect(systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo)?.init).toBe("procd");
  });

  test("lets a custom restart script restart services on other init systems", () => {
    const systemId = createSystem([]);
    expect(hasCustomRestartScript(systemId)).toBe(false);
    const script = createScript({
      name: "SysV restart",
      type: "system",
      operation: "restart_services",
      steps: [{ label: "Restart", command: "sudo -S -p '' service {{service}} restart" }],
    });
    setSystemOverrides(systemId, { [buildOperationKey("restart_services", null)]: script.id });
    expect(hasCustomRestartScript(systemId)).toBe(true);
  });

  test("keeps an unchanged copy of the built-in restart script blocked on other init systems", () => {
    const systemId = createSystem([]);
    const builtin = getBuiltinScripts().find((script) => script.operation === "restart_services")!;
    const copy = createScript({
      name: "Copy of restart services",
      type: "system",
      operation: "restart_services",
      steps: builtin.steps.map((step) => ({ ...step, label: "Relabeled" })),
    });
    setSystemOverrides(systemId, { [buildOperationKey("restart_services", null)]: copy.id });

    expect(hasCustomRestartScript(systemId)).toBe(false);
  });

  test("discards scans, needrestart and reboot status behind a jump host that now points elsewhere", () => {
    const credentialId = createCredential({
      name: "Root", kind: "usernamePassword", payload: { username: "root", password: "secret" },
    });
    const insert = (name: string, proxyJumpSystemId: number | null) => getDb().insert(systems).values({
      name,
      hostname: `${name}.local`,
      port: 22,
      authType: "password",
      username: "root",
      credentialId,
      proxyJumpSystemId,
      serviceRestartEnabled: 1,
      serviceRestartNeedrestart: 1,
      serviceRestartInfo: JSON.stringify(
        mergeNeedrestartScan(scan(["nginx.service"]), nrScan("ok", ["kometa-webui.service"])),
      ),
      serviceRestartCount: 2,
      needsReboot: 1,
      rebootDismissedBootId: "boot-a",
      rebootDismissedUptimeSeconds: 3600,
      rebootDismissedAt: "2026-04-14 12:00:00",
    }).returning({ id: systems.id }).get().id;
    const jump = insert("jump", null);
    const target = insert("target", jump);
    const behindTarget = insert("behind-target", target);
    const unrelated = insert("unrelated", null);
    const needrestart = (id: number) => systemService.getSystem(id)?.serviceRestartNeedrestart;

    // Renaming the jump host leaves every target where it was.
    systemService.updateSystem(jump, { name: "jump renamed", hostname: "jump.local", port: 22, credentialId });
    expect([jump, target, behindTarget].map(needrestart)).toEqual([1, 1, 1]);
    expect([jump, target, behindTarget].map((id) => systemService.getSystem(id)?.needsReboot)).toEqual([1, 1, 1]);

    systemService.updateSystem(jump, { name: "jump", hostname: "new-jump.local", port: 22, credentialId });

    expect([jump, target, behindTarget, unrelated].map(needrestart)).toEqual([0, 0, 0, 1]);
    // Their scans may describe the machines the old jump host reached.
    for (const id of [target, behindTarget]) {
      expect(systemService.getSystem(id)).toMatchObject({ serviceRestartInfo: null, serviceRestartCount: 0 });
    }
    expect(systemService.getSystem(unrelated)).toMatchObject({ serviceRestartCount: 2, needsReboot: 1 });
    // Nor may the new machines be offered for a reboot, or a dismissal hide that they need one.
    for (const id of [jump, target, behindTarget]) {
      expect(systemService.getSystem(id)).toMatchObject({
        needsReboot: 0, rebootDismissedBootId: null, rebootDismissedUptimeSeconds: null, rebootDismissedAt: null,
      });
    }
  });

  test.each([
    ["the system", (target: number) => target],
    ["its jump host", (_target: number, jump: number) => jump],
  ])("sees that a new machine needs a reboot on its first check after %s changed", async (_label, getChangedId) => {
    const credentialId = createCredential({
      name: "Root", kind: "usernamePassword", payload: { username: "root", password: "secret" },
    });
    const insert = (name: string, proxyJumpSystemId: number | null) => getDb().insert(systems).values({
      name, hostname: `${name}.local`, port: 22, authType: "password", username: "root", credentialId, proxyJumpSystemId,
      bootId: "boot-old", uptime: "up 30 days", uptimeSeconds: 30 * 86400, lastSeenAt: "2026-01-01 00:00:00",
    }).returning({ id: systems.id }).get().id;
    const jump = insert("jump", null);
    const target = insert("target", jump);
    const changedId = getChangedId(target, jump);
    systemService.updateSystem(changedId, {
      name: "changed", hostname: "replacement.local", port: 22, credentialId,
      proxyJumpSystemId: changedId === target ? jump : null,
    });
    const cleared = { bootId: null, uptime: null, uptimeSeconds: null, lastSeenAt: null };
    expect(systemService.getSystem(target)).toMatchObject(cleared);

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async () => ({
      stdout: `${OS_SECTION}\n===UPTIME_SECONDS===\n600\n===BOOT_ID===\nboot-new\n===REBOOT_FILE===\nPRESENT\n`,
      stderr: "", exitCode: 0,
    });
    for (let check = 0; check < 2; check += 1) {
      await systemService.updateSystemInfo(target, sshManager, {} as never);
      expect(systemService.getSystem(target)).toMatchObject({ bootId: "boot-new", needsReboot: 1 });
    }
  });

  test("drops a refresh that ran through a jump host that moved meanwhile", async () => {
    const credentialId = createCredential({
      name: "Root", kind: "usernamePassword", payload: { username: "root", password: "secret" },
    });
    const jump = getDb().insert(systems).values({
      name: "jump", hostname: "jump.local", port: 22, authType: "password", username: "root", credentialId,
    }).returning({ id: systems.id }).get().id;
    const target = getDb().insert(systems).values({
      name: "target", hostname: "target.local", port: 22, authType: "password", username: "root",
      proxyJumpSystemId: jump, serviceRestartEnabled: 1,
    }).returning({ id: systems.id }).get().id;
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === SERVICE_RESTART_SCAN_SCRIPT) {
        // The jump host is pointed elsewhere while the scan runs through it.
        systemService.updateSystem(jump, { name: "jump", hostname: "new-jump.local", port: 22, credentialId });
        return { stdout: restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3"]), stderr: "", exitCode: 0 };
      }
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(target, sshManager, {} as never);

    expect(systemService.getSystem(target)).toMatchObject({ serviceRestartInfo: null, serviceRestartCount: 0 });
  });

  test("turns needrestart off behind a jump host whose trusted key changes", () => {
    const jump = createSystem([]);
    const target = getDb().insert(systems).values({
      name: "Target",
      hostname: "target.local",
      port: 22,
      authType: "password",
      username: "root",
      proxyJumpSystemId: jump,
      serviceRestartNeedrestart: 1,
      needsReboot: 1,
    }).returning({ id: systems.id }).get().id;

    systemService.persistTrustedHostKey(jump, {
      role: "jump",
      host: "debian.local",
      port: 22,
      algorithm: "ssh-ed25519",
      fingerprintSha256: "SHA256:new",
      rawKey: "AAAA",
    });

    expect(systemService.getSystem(target)).toMatchObject({ serviceRestartNeedrestart: 0, needsReboot: 0 });
  });

  test("ignores a scan from a host the system no longer points at", async () => {
    const systemId = createSystem([]);
    const oldTarget = { ...systemService.getSystem(systemId)! };
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async () => {
      getDb().update(systems).set({ hostname: "other.local" }).where(eq(systems.id, systemId)).run();
      return {
        stdout: restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3"]) + OS_SECTION,
        stderr: "",
        exitCode: 0,
      };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never, oldTarget);

    const system = systemService.getSystem(systemId);
    expect(systemService.parseServiceRestartInfo(system?.serviceRestartInfo)?.services).toEqual([]);
    expect(system?.serviceRestartCount).toBe(0);
  });

  test("refuses services the last scan did not flag", async () => {
    const systemId = createSystem(["nginx.service"]);
    const commands = mockSsh(() => ({ stdout: "", stderr: "", exitCode: 0 }));

    await expect(restartServices(systemId, ["sshd.service"])).rejects.toBeInstanceOf(RestartServicesRequestError);
    await expect(restartServices(systemId, [])).rejects.toThrow(/at least one/);
    await expect(restartServices(systemId, "nginx.service")).rejects.toThrow(/at least one/);
    expect(commands).toEqual([]);
  });

  test("runs a custom restart script with the selected service", () => {
    const systemId = createSystem(["nginx.service"]);
    const [step] = resolveRuntimeSteps({ systemId, operation: "restart_services", service: "nginx.service" });
    expect(step.command).toContain("systemctl try-restart -- nginx.service");
    expect(step.command).toContain("rc-service --ifstarted nginx.service restart");
  });

  test("recounts flagged services when the skip list changes", () => {
    const systemId = createSystem(["dbus.service", "nginx.service"]);
    systemService.setServiceRestartSkipPatterns(systemId, null);
    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(1);
    systemService.setServiceRestartSkipPatterns(systemId, ["nginx"]);
    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(1);
    expect(systemService.parseServiceRestartSkipPatterns(systemService.getSystem(systemId)?.serviceRestartSkipPatterns)).toEqual(["nginx"]);
    systemService.setServiceRestartSkipPatterns(systemId, []);
    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(2);
  });

  test("counts with a skip list saved while the scan was running", async () => {
    const systemId = createSystem([]);
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async () => {
      systemService.setServiceRestartSkipPatterns(systemId, ["nginx"]);
      return {
        stdout: restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3"]) + OS_SECTION,
        stderr: "",
        exitCode: 0,
      };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);

    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(0);
  });

  test("stores the scan and the count from system info", async () => {
    const systemId = createSystem([]);
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async () => ({
      stdout: restartSection([
        "SERVICE\tdbus.service\t500\tdbus-daemon\t/usr/lib/libc.so.6",
        "SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3",
      ]) + OS_SECTION,
      stderr: "",
      exitCode: 0,
    });

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);

    const system = systemService.getSystem(systemId);
    // dbus is on the default skip list.
    expect(system?.serviceRestartCount).toBe(1);
    expect(systemService.parseServiceRestartInfo(system?.serviceRestartInfo)?.services.map((service) => service.unit))
      .toEqual(["dbus.service", "nginx.service"]);
  });

  test("flags a host without systemd or OpenRC whose daemons use replaced files", async () => {
    const systemId = createSystem([]);
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => ({
      stdout: command === SERVICE_RESTART_SCAN_SCRIPT
        ? [
          "===RESTART_SERVICES===",
          "INIT=other",
          "STATUS=ok",
          "MANAGER\t-\t1\tprocd\t/lib/libubox.so",
          "PROCESS\t-\t900\taskfirst\t/lib/libc.so",
          "PROCESS\t-\t901\taskfirst\t/lib/libc.so",
          "PROCESS\t-\t1200\todhcpd\t/lib/libubox.so",
          "PROCESS\t-\t1300\tntpd\t/lib/libc.so",
          "PROCESS\t-\t1400\tdnsmasq\t/lib/libubus.so",
          "",
        ].join("\n")
        : OS_SECTION,
      stderr: "",
      exitCode: 0,
    });
    const outputs: Array<string | null> = [];

    await systemService.updateSystemInfo(systemId, sshManager, {} as never, undefined, {
      finished: (step) => outputs.push(step.output ?? null),
    });

    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(4);
    expect(outputs[0]).toContain("5 processes outside a service");
    expect(outputs[0]).not.toContain("No services need a restart");
    systemService.setServiceRestartSkipPatterns(systemId, ["askfirst"]);
    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(3);
  });

  test("adds services from needrestart when it is turned on", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
    const commands: string[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      if (command === NEEDRESTART_SCAN_SCRIPT) {
        return { stdout: "===NEEDRESTART===\nSTATUS=ok\nkometa-webui.service\nnginx.service\n", stderr: "", exitCode: 0 };
      }
      if (command === SERVICE_RESTART_SCAN_SCRIPT) {
        return { stdout: restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3"]), stderr: "", exitCode: 0 };
      }
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);

    expect(commands).toEqual([SERVICE_RESTART_SCAN_SCRIPT, NEEDRESTART_SCAN_SCRIPT, SYSTEM_INFO_CMD]);
    const system = systemService.getSystem(systemId);
    const info = systemService.parseServiceRestartInfo(system?.serviceRestartInfo);
    expect(info?.needrestart).toBe("ok");
    expect(info?.services.map((service) => [service.unit, service.needrestartOnly === true])).toEqual([
      ["kometa-webui.service", true],
      ["nginx.service", false],
    ]);
    expect(system?.serviceRestartCount).toBe(2);
  });

  test("keeps a sudo password a scan echoed out of the stored services and the system API", async () => {
    const systemId = createSystem([]);
    const password = "Opal-7.service";
    getDb().update(systems).set({
      serviceRestartNeedrestart: 1,
      encryptedPassword: getEncryptor().encrypt(password),
    }).where(eq(systems.id, systemId)).run();
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      // A custom script that prints its stdin after the header.
      if (command === NEEDRESTART_SCAN_SCRIPT) {
        return { stdout: `===NEEDRESTART===\nSTATUS=ok\n${password}\nnginx.service\n`, stderr: "", exitCode: 0 };
      }
      if (command === SERVICE_RESTART_SCAN_SCRIPT) {
        return {
          stdout: restartSection([
            "SERVICE\tcron.service\t700\tcron\t/usr/lib/libc.so.6",
            `SERVICE\t${password}\t812\t${password}\t/usr/lib/${password}`,
            `OTHER\t900\t${password}`,
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);

    const system = systemService.getSystem(systemId);
    const info = systemService.parseServiceRestartInfo(system?.serviceRestartInfo);
    expect(info?.services.map((service) => service.unit)).toEqual(["cron.service", "nginx.service"]);
    expect(info).toMatchObject({ status: "filtered", needrestart: "filtered" });
    expect(system?.serviceRestartInfo).not.toContain("Opal-7");
    expect(system?.serviceRestartCount).toBe(2);
    const response = await systemsRoutes.request(`/${systemId}`);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("Opal-7");
  });

  test("finds a long password printed as a process name before it is cut to length", async () => {
    const systemId = createSystem([]);
    const password = "Q".repeat(40) + "-" + "z".repeat(43);
    getDb().update(systems).set({ encryptedSudoPassword: getEncryptor().encrypt(password) })
      .where(eq(systems.id, systemId)).run();
    mockSsh((command) => ({
      stdout: command === SERVICE_RESTART_SCAN_SCRIPT
        ? restartSection([
            "SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libc.so.6",
            `SERVICE\tcron.service\t700\t${password}\t/usr/lib/libc.so.6`,
            `PROCESS\t-\t900\t${password}`,
          ])
        : command === SYSTEM_INFO_CMD ? OS_SECTION : "",
      stderr: "", exitCode: 0,
    }));

    await checkUpdates(systemId);

    const system = systemService.getSystem(systemId);
    const info = systemService.parseServiceRestartInfo(system?.serviceRestartInfo);
    expect(info).toMatchObject({ status: "filtered", otherProcesses: [] });
    expect(info?.services.map((service) => [service.unit, service.processes.length])).toEqual([
      ["cron.service", 0],
      ["nginx.service", 1],
    ]);
    expect(system?.serviceRestartInfo).not.toContain(password.slice(0, 20));
  });

  test("warns when a credential overlaps a real service name", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({ encryptedSudoPassword: getEncryptor().encrypt("postgres") })
      .where(eq(systems.id, systemId)).run();
    mockSsh((command) => ({
      stdout: command === SERVICE_RESTART_SCAN_SCRIPT
        ? restartSection(["SERVICE\tpostgresql.service\t812\tpostgres\t/usr/lib/libc.so.6"])
        : command === SYSTEM_INFO_CMD ? OS_SECTION : "",
      stderr: "", exitCode: 0,
    }));

    await checkUpdates(systemId);

    const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    expect(info).toMatchObject({ status: "filtered", services: [] });
    const row = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).get()!;
    expect(row.status).toBe("warning");
    expect(JSON.parse(row.steps!)[0]).toMatchObject({
      status: "warning", output: expect.stringContaining("incomplete"), error: expect.stringContaining("withheld"),
    });
  });

  test("removes credentials from reboot versions while keeping the reboot requirement", async () => {
    const systemId = createSystem([]);
    const password = "0xabc123";
    getDb().update(systems).set({
      serviceRestartNeedrestart: 1,
      encryptedSudoPassword: getEncryptor().encrypt(password),
    }).where(eq(systems.id, systemId)).run();
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    manager.runCommand = async (_conn, command) => ({
      stdout: command === NEEDRESTART_SCAN_SCRIPT
        ? [
            "===NEEDRESTART===", "STATUS=ok", "NEEDRESTART-KSTA: 2",
            `NEEDRESTART-KCUR: ${password}`, `NEEDRESTART-KEXP: ${password}`,
            "NEEDRESTART-UCSTA: 2", "NEEDRESTART-UCCUR: 0x003d", `NEEDRESTART-UCEXP: ${password}`,
          ].join("\n")
        : command === SERVICE_RESTART_SCAN_SCRIPT ? restartSection([]) : OS_SECTION,
      stderr: "", exitCode: 0,
    });

    await systemService.updateSystemInfo(systemId, manager, {} as never);

    const system = systemService.getSystem(systemId)!;
    expect(system.needsReboot).toBe(1);
    expect(system.serviceRestartInfo).not.toContain(password);
    expect(systemService.parseServiceRestartInfo(system.serviceRestartInfo)).toMatchObject({
      needrestart: "filtered",
      needrestartReboot: {
        kernel: { current: "", expected: "" },
        microcode: { current: "0x003d", expected: "" },
      },
    });
    const response = await systemsRoutes.request(`/${systemId}`);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(password);
  });

  test("flags a reboot for a kernel or microcode update needrestart reports", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
    let needrestart = "===NEEDRESTART===\nSTATUS=ok\nNEEDRESTART-UCSTA: 2\nNEEDRESTART-UCCUR: 0x003d\nNEEDRESTART-UCEXP: 0x003e\n";
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === NEEDRESTART_SCAN_SCRIPT) return { stdout: needrestart, stderr: "", exitCode: 0 };
      if (command === SERVICE_RESTART_SCAN_SCRIPT) return { stdout: restartSection([]), stderr: "", exitCode: 0 };
      return { stdout: `${OS_SECTION}\n===BOOT_ID===\nboot-a\n`, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    let system = systemService.getSystem(systemId);
    expect(system?.needsReboot).toBe(1);
    expect(systemService.parseServiceRestartInfo(system?.serviceRestartInfo)?.needrestartReboot)
      .toEqual({ microcode: { current: "0x003d", expected: "0x003e" } });

    // A dismissed reboot stays dismissed on the same boot.
    systemService.dismissNeedsReboot(systemId);
    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    expect(systemService.getSystem(systemId)?.needsReboot).toBe(0);
    getDb().update(systems)
      .set({ rebootDismissedAt: null, rebootDismissedBootId: null, rebootDismissedUptimeSeconds: null })
      .where(eq(systems.id, systemId))
      .run();

    // A failed needrestart run does not keep the flag from an earlier one.
    needrestart = "===NEEDRESTART===\nSTATUS=failed\nNEEDRESTART-UCSTA: 2\n";
    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    system = systemService.getSystem(systemId);
    expect(system?.needsReboot).toBe(0);
    expect(systemService.parseServiceRestartInfo(system?.serviceRestartInfo)?.needrestartReboot).toBeUndefined();
  });

  test("ignores needrestart's reboot finding when it was turned off during the refresh", async () => {
    for (const column of ["serviceRestartNeedrestart", "serviceRestartEnabled"] as const) {
      const systemId = createSystem([]);
      getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
      const sshManager = initSSHManager(1, 1, 1, getEncryptor());
      (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
        if (command === NEEDRESTART_SCAN_SCRIPT) {
          getDb().update(systems).set({ [column]: 0 }).where(eq(systems.id, systemId)).run();
          // A finding the parser keeps, so only the settings check can drop it.
          return {
            stdout: "===NEEDRESTART===\nSTATUS=ok\nNEEDRESTART-KCUR: 6.1.0-30-amd64\n" +
              "NEEDRESTART-KEXP: 6.1.0-31-amd64\nNEEDRESTART-KSTA: 3\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (command === SERVICE_RESTART_SCAN_SCRIPT) return { stdout: restartSection([]), stderr: "", exitCode: 0 };
        return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
      };

      const notification = await systemService.updateSystemInfo(systemId, sshManager, {} as never);

      const system = systemService.getSystem(systemId);
      expect(system?.needsReboot).toBe(0);
      expect(notification).toBeUndefined();
      expect(systemService.parseServiceRestartInfo(system?.serviceRestartInfo)?.needrestartReboot).toBeUndefined();
      getDb().delete(systems).where(eq(systems.id, systemId)).run();
    }
  });

  test("does not keep needrestart's reboot finding when a later scan fails", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
    let scanFails = false;
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === NEEDRESTART_SCAN_SCRIPT) {
        return { stdout: "===NEEDRESTART===\nSTATUS=ok\nNEEDRESTART-UCSTA: 2\n", stderr: "", exitCode: 0 };
      }
      if (command === SERVICE_RESTART_SCAN_SCRIPT) {
        if (scanFails) throw new Error("Command timed out");
        return { stdout: restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3"]), stderr: "", exitCode: 0 };
      }
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    expect(systemService.getSystem(systemId)?.needsReboot).toBe(1);

    scanFails = true;
    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    const system = systemService.getSystem(systemId);
    const info = systemService.parseServiceRestartInfo(system?.serviceRestartInfo);
    expect(info).toMatchObject({ stale: true, services: [{ unit: "nginx.service" }] });
    expect(info?.needrestartReboot).toBeUndefined();
    expect(system?.needsReboot).toBe(0);
  });

  test("does not launch needrestart when it was turned off during the scan", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
    const commands: string[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      if (command === SERVICE_RESTART_SCAN_SCRIPT) {
        // Turned off while the /proc scan runs.
        getDb().update(systems).set({ serviceRestartNeedrestart: 0 }).where(eq(systems.id, systemId)).run();
        return { stdout: restartSection([]), stderr: "", exitCode: 0 };
      }
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);

    expect(commands).toEqual([SERVICE_RESTART_SCAN_SCRIPT, SYSTEM_INFO_CMD]);
  });

  test("keeps the scan when needrestart fails, and does not ask it while turned off", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
    const commands: string[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      if (command === NEEDRESTART_SCAN_SCRIPT) throw new Error("Command timed out");
      if (command === SERVICE_RESTART_SCAN_SCRIPT) {
        return { stdout: restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3"]), stderr: "", exitCode: 0 };
      }
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    let info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    expect(info).toMatchObject({ status: "ok", needrestart: "failed", services: [{ unit: "nginx.service" }] });

    getDb().update(systems).set({ serviceRestartNeedrestart: 0 }).where(eq(systems.id, systemId)).run();
    commands.length = 0;
    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    expect(commands).not.toContain(NEEDRESTART_SCAN_SCRIPT);
    info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    expect(info?.needrestart).toBeUndefined();
  });

  test("records both scans in the activity entry of an update check", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({
      serviceRestartNeedrestart: 1,
      pkgManager: "apt",
      detectedPkgManagers: JSON.stringify(["apt"]),
    }).where(eq(systems.id, systemId)).run();
    mockSsh((command) => {
      if (command === SERVICE_RESTART_SCAN_SCRIPT) {
        return { stdout: restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3"]), stderr: "", exitCode: 0 };
      }
      if (command === NEEDRESTART_SCAN_SCRIPT) {
        return { stdout: "===NEEDRESTART===\nSTATUS=missing\n", stderr: "", exitCode: 0 };
      }
      if (command === SYSTEM_INFO_CMD) return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    await checkUpdates(systemId);

    const history = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all().at(-1);
    expect(history?.action).toBe("check");
    const steps = JSON.parse(history?.steps ?? "[]");
    expect(steps.slice(0, 2)).toEqual([
      expect.objectContaining({
        label: "Find services that need a restart",
        pkgManager: "system",
        status: "success",
        output: "1 service needs a restart: nginx.service",
        error: null,
        command: expect.stringContaining("===RESTART_SERVICES==="),
      }),
      expect.objectContaining({
        label: "Ask needrestart which services need a restart",
        pkgManager: "system",
        status: "warning",
        error: expect.stringContaining("not installed"),
      }),
    ]);
  });

  test("reports a scan without its section as failed and keeps the list", async () => {
    const systemId = createSystem(["nginx.service"]);
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command === SERVICE_RESTART_SCAN_SCRIPT) return { stdout: "", stderr: "sh: find: not found\n", exitCode: 127 };
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };
    const reported: systemService.SystemInfoStep[] = [];

    await systemService.updateSystemInfo(systemId, sshManager, {} as never, undefined, {
      finished: (step) => reported.push(step),
    });

    expect(reported).toEqual([
      expect.objectContaining({
        label: "Find services that need a restart",
        status: "failed",
        output: "sh: find: not found",
        error: expect.stringContaining("no ===RESTART_SERVICES=== section"),
      }),
      // A failed scan does not cost the rest of system info.
      expect.objectContaining({ label: "Collect system information", status: "success" }),
    ]);
    const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    expect(info).toMatchObject({ stale: true, services: [{ unit: "nginx.service" }] });
  });

  test("runs the scan scripts assigned to the system, step by step", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
    const scanScript = createScript({
      name: "Custom scan",
      type: "system",
      operation: "service_restart_scan",
      steps: [
        { label: "Print header", command: "printf '===RESTART_SERVICES===\\nINIT=systemd\\nSTATUS=ok\\n'" },
        { label: "List services", command: "custom-scan" },
      ],
    });
    const needrestartScript = createScript({
      name: "Custom needrestart",
      type: "system",
      operation: "needrestart_scan",
      steps: [{ label: "Ask checkrestart", command: "custom-needrestart" }],
    });
    setSystemOverrides(systemId, {
      [buildOperationKey("service_restart_scan", null)]: scanScript.id,
      [buildOperationKey("needrestart_scan", null)]: needrestartScript.id,
    });
    const commands: string[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      if (command.startsWith("printf")) return { stdout: "===RESTART_SERVICES===\nINIT=systemd\nSTATUS=ok\n", stderr: "", exitCode: 0 };
      if (command === "custom-scan") return { stdout: "SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3\n", stderr: "", exitCode: 0 };
      if (command === "custom-needrestart") return { stdout: "===NEEDRESTART===\nSTATUS=ok\ncron.service\n", stderr: "", exitCode: 0 };
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };
    const reported: string[] = [];

    await systemService.updateSystemInfo(systemId, sshManager, {} as never, undefined, {
      finished: (step) => reported.push(`${step.label}: ${step.status}`),
    });

    expect(commands).toEqual([
      "printf '===RESTART_SERVICES===\\nINIT=systemd\\nSTATUS=ok\\n'",
      "custom-scan",
      "custom-needrestart",
      SYSTEM_INFO_CMD,
    ]);
    expect(reported).toEqual([
      "Print header: success",
      "List services: success",
      "Ask checkrestart: success",
      "Collect system information: success",
    ]);
    const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    expect(info?.services.map((service) => [service.unit, service.needrestartOnly === true])).toEqual([
      ["cron.service", true],
      ["nginx.service", false],
    ]);
  });

  test("keeps the list when a scan step times out after the header printed", async () => {
    const systemId = createSystem(["nginx.service"]);
    const scanScript = createScript({
      name: "Custom scan",
      type: "system",
      operation: "service_restart_scan",
      steps: [
        { label: "Print header", command: "printf '===RESTART_SERVICES===\\nINIT=systemd\\nSTATUS=ok\\n'" },
        { label: "List services", command: "custom-scan" },
      ],
    });
    setSystemOverrides(systemId, { [buildOperationKey("service_restart_scan", null)]: scanScript.id });
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command.startsWith("printf")) return { stdout: "===RESTART_SERVICES===\nINIT=systemd\nSTATUS=ok\n", stderr: "", exitCode: 0 };
      if (command === "custom-scan") return { stdout: "", stderr: "Command timed out after 300s", exitCode: -1 };
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };
    const reported: systemService.SystemInfoStep[] = [];

    await systemService.updateSystemInfo(systemId, sshManager, {} as never, undefined, {
      finished: (step) => reported.push(step),
    });

    expect(reported.find((step) => step.label === "List services")).toMatchObject({
      status: "failed",
      error: expect.stringContaining("timed out"),
    });
    const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    // The header alone would parse as an empty, valid list.
    expect(info).toMatchObject({ stale: true, services: [{ unit: "nginx.service" }] });
  });

  test("stops a multi-step needrestart scan once it is turned off", async () => {
    const systemId = createSystem([]);
    getDb().update(systems).set({ serviceRestartNeedrestart: 1 }).where(eq(systems.id, systemId)).run();
    const needrestartScript = createScript({
      name: "Custom needrestart",
      type: "system",
      operation: "needrestart_scan",
      steps: [
        { label: "Prepare", command: "custom-prepare" },
        { label: "Run needrestart", command: "custom-needrestart" },
      ],
    });
    setSystemOverrides(systemId, { [buildOperationKey("needrestart_scan", null)]: needrestartScript.id });
    const commands: string[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      if (command === SERVICE_RESTART_SCAN_SCRIPT) return { stdout: restartSection([]), stderr: "", exitCode: 0 };
      if (command === "custom-prepare") {
        // The user turns needrestart off while the first step runs.
        getDb().update(systems).set({ serviceRestartNeedrestart: 0 }).where(eq(systems.id, systemId)).run();
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };
    const reported: systemService.SystemInfoStep[] = [];

    await systemService.updateSystemInfo(systemId, sshManager, {} as never, undefined, {
      finished: (step) => reported.push(step),
    });

    expect(commands).not.toContain("custom-needrestart");
    // Each step is reported once: the one that ran, and the one skipped.
    expect(reported.map((step) => [step.label, step.status])).toEqual([
      ["Find services that need a restart", "success"],
      ["Prepare", "success"],
      ["Run needrestart", "warning"],
      ["Collect system information", "success"],
    ]);
    expect(reported[2].error).toContain("turned off");
  });

  test("stops a multi-step scan once the operation is cancelled", async () => {
    const systemId = createSystem(["nginx.service"]);
    const scanScript = createScript({
      name: "Custom scan",
      type: "system",
      operation: "service_restart_scan",
      steps: [
        { label: "Print header", command: "custom-header" },
        { label: "List services", command: "custom-scan" },
      ],
    });
    setSystemOverrides(systemId, { [buildOperationKey("service_restart_scan", null)]: scanScript.id });
    const controller = new AbortController();
    const commands: string[] = [];
    const signals: unknown[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string, ...rest: unknown[]) => {
      commands.push(command);
      signals.push(rest[3]);
      // The user cancels while the first step runs.
      controller.abort();
      return { stdout: "===RESTART_SERVICES===\nINIT=systemd\nSTATUS=ok\n", stderr: "", exitCode: 0 };
    };
    const reported: systemService.SystemInfoStep[] = [];

    const result = await systemService.updateSystemInfo(systemId, sshManager, {} as never, undefined, {
      finished: (step) => reported.push(step),
    }, controller.signal);

    expect(result).toBeUndefined();
    expect(commands).toEqual(["custom-header"]);
    // The command can be stopped while it runs, too.
    expect(signals).toEqual([controller.signal]);
    expect(reported.map((step) => [step.label, step.status])).toEqual([["Print header", "cancelled"]]);
    // Nothing from the cancelled run is stored.
    const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    expect(info?.services.map((service) => service.unit)).toEqual(["nginx.service"]);
  });

  test("lists the other commands of a system whose scan script cannot be prepared", () => {
    const systemId = createSystem([]);
    const scanScript = createScript({
      name: "Custom scan",
      type: "system",
      operation: "service_restart_scan",
      steps: [{ label: "List services", command: "custom-scan" }],
    });
    getDb().update(customScripts)
      .set({ steps: JSON.stringify([{ label: "List services", command: "custom-scan {{bogus}}" }]) })
      .where(eq(customScripts.id, Number(String(scanScript.id).replace(/\D/g, ""))))
      .run();
    setSystemOverrides(systemId, { [buildOperationKey("service_restart_scan", null)]: scanScript.id });

    const reference = buildCommandReference(systemService.getSystem(systemId)!);

    expect(reference.exact.some((entry) => entry.id.startsWith("service-restart-scan"))).toBe(false);
    expect(reference.exact.some((entry) => entry.id === "system-info")).toBe(true);
  });

  test("collects system info when a scan script cannot be prepared", async () => {
    const systemId = createSystem(["nginx.service"]);
    const scanScript = createScript({
      name: "Custom scan",
      type: "system",
      operation: "service_restart_scan",
      steps: [{ label: "List services", command: "custom-scan" }],
    });
    // Saved before the placeholder became unknown, for example.
    getDb().update(customScripts)
      .set({ steps: JSON.stringify([{ label: "List services", command: "custom-scan {{bogus}}" }]) })
      .where(eq(customScripts.id, Number(String(scanScript.id).replace(/\D/g, ""))))
      .run();
    setSystemOverrides(systemId, { [buildOperationKey("service_restart_scan", null)]: scanScript.id });
    const commands: string[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };
    const reported: systemService.SystemInfoStep[] = [];

    await systemService.updateSystemInfo(systemId, sshManager, {} as never, undefined, {
      finished: (step) => reported.push(step),
    });

    expect(commands).toEqual([SYSTEM_INFO_CMD]);
    expect(reported).toEqual([
      expect.objectContaining({ status: "failed", error: expect.stringContaining("{{bogus}}") }),
      expect.objectContaining({ label: "Collect system information", status: "success" }),
    ]);
    const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    expect(info).toMatchObject({ stale: true, services: [{ unit: "nginx.service" }] });
  });

  test.each(["empty output", "exception"])("keeps a completed scan when system info fails with %s", async (failure) => {
    const systemId = createSystem(["nginx.service"]);
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    sshManager.runCommand = async (_conn, command) => {
      if (command.includes("===RESTART_SERVICES===")) return { stdout: restartSection([]), stderr: "", exitCode: 0 };
      if (failure === "exception") throw new Error("SSH connection closed");
      return { stdout: "", stderr: "timed out", exitCode: -1 };
    };

    const refresh = systemService.updateSystemInfo(systemId, sshManager, {} as never);
    if (failure === "exception") await expect(refresh).rejects.toThrow("SSH connection closed");
    else await refresh;

    const system = systemService.getSystem(systemId);
    expect(system?.serviceRestartCount).toBe(0);
    expect(systemService.parseServiceRestartInfo(system?.serviceRestartInfo)?.services).toEqual([]);
    await expect(restartServices(systemId, ["nginx.service"])).rejects.toThrow("Not flagged for restart");
  });

  test("marks the list out of date when the scan and system info both fail", async () => {
    const systemId = createSystem(["nginx.service"]);
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async () => ({ stdout: "", stderr: "sh: not found", exitCode: 127 });

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);

    const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
    // A stale list blocks restarts until a scan succeeds.
    expect(info).toMatchObject({ stale: true, services: [{ unit: "nginx.service" }] });
  });

  test("masks a password crossing the restart summary limit in the response and history", async () => {
    const systemId = createSystem(["nginx.service"]);
    const prefix = "x".repeat(195);
    mockSsh((command) => command.includes("systemctl try-restart")
      ? { stdout: "", stderr: prefix + "secret and more", exitCode: 1 }
      : { stdout: command === SYSTEM_INFO_CMD ? OS_SECTION : restartSection([]), stderr: "", exitCode: 0 });

    const response = await systemsRoutes.request(`/${systemId}/restart-services`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ services: ["nginx.service"] }),
    });

    const history = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).get();
    const body = await response.json();
    expect(body.message).toContain(prefix + "***");
    expect(history?.error).toBe(body.message);
    expect(JSON.stringify(body)).not.toContain(prefix + "secre");
  });

  test("shows a failed restart on its own step live, and the refresh after it as a success", async () => {
    const systemId = createSystem(["nginx.service"]);
    mockSsh((command) => command.includes("systemctl try-restart")
      // The system's sudo password is "secret"; a failing script echoes it.
      ? { stdout: "", stderr: "Job failed; stdin was secret", exitCode: 1 }
      : command.includes("===RESTART_SERVICES===")
        ? { stdout: restartSection([]), stderr: "", exitCode: 0 }
        : { stdout: OS_SECTION, stderr: "", exitCode: 0 });
    outputStream.removeStream(systemId);
    const live: outputStream.WsMessage[] = [];
    outputStream.subscribe(systemId, { send: (json: string) => live.push(JSON.parse(json)) } as never);

    const hono = new Hono();
    hono.route("/api/systems", systemsRoutes);
    const response = await hono.request(`/api/systems/${systemId}/restart-services`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ services: ["nginx.service"] }),
    });

    const body = await response.json();
    expect(body.status).toBe("failed");
    // The response quotes what the restart printed, masked.
    expect(JSON.stringify(body)).toContain("stdin was ***");
    expect(JSON.stringify(body)).not.toContain("stdin was secret");
    const steps = deriveLiveActivitySteps(live.filter((message) => message.type !== "reset"));
    expect(steps.map((step) => [step.label, step.status])).toEqual([
      ["Connect over SSH", "success"],
      ["Restart service: nginx.service", "failed"],
      ["Find services that need a restart", "success"],
      ["Collect system information", "success"],
    ]);
    expect(steps[1].error).toContain("stdin was ***");
    expect(JSON.stringify(live)).not.toContain("stdin was secret");
  });

  test("leaves needrestart off unless a system opts in", () => {
    // It runs as root, and unpatched releases allow a local privilege escalation.
    expect(systemService.getSystem(createSystem([]))?.serviceRestartNeedrestart).toBe(0);
  });

  test("drops needrestart's findings when it is turned off", async () => {
    const systemId = createSystem(["nginx.service"]);
    const info = mergeNeedrestartScan(scan(["nginx.service"]), nrScan("ok", ["kometa-webui.service"]));
    getDb().update(systems)
      .set({ serviceRestartNeedrestart: 1, serviceRestartInfo: JSON.stringify(info), serviceRestartCount: 2 })
      .where(eq(systems.id, systemId))
      .run();
    const credentialId = createCredential({
      name: "root", kind: "usernamePassword", payload: { username: "root", password: "secret" },
    });
    getDb().update(systems).set({ credentialId }).where(eq(systems.id, systemId)).run();
    const system = systemService.getSystem(systemId)!;

    systemService.updateSystem(systemId, {
      name: system.name,
      hostname: system.hostname,
      port: system.port,
      credentialId,
      serviceRestartNeedrestart: false,
    });

    const updated = systemService.getSystem(systemId);
    const kept = systemService.parseServiceRestartInfo(updated?.serviceRestartInfo);
    expect(kept?.services.map((service) => service.unit)).toEqual(["nginx.service"]);
    expect(kept?.needrestart).toBeUndefined();
    expect(updated?.serviceRestartCount).toBe(1);
  });

  test("refuses services only needrestart reported while it is turned off", async () => {
    const systemId = createSystem([]);
    const info = mergeNeedrestartScan(scan([]), nrScan("ok", ["kometa-webui.service"]));
    getDb().update(systems).set({ serviceRestartInfo: JSON.stringify(info) }).where(eq(systems.id, systemId)).run();

    await expect(restartServices(systemId, ["kometa-webui.service"])).rejects.toThrow(/Not flagged for restart/);
  });

  test("runs no scan and ignores a scan section while detection is off", async () => {
    const systemId = createSystem(["nginx.service"]);
    systemService.setServiceRestartEnabled(systemId, false);
    const commands: string[] = [];
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      // A copied system-info script may still print the section.
      return { stdout: restartSection(["SERVICE\tnginx.service\t812\tnginx\t/usr/lib/libssl.so.3"]) + OS_SECTION, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);

    expect(commands).toEqual([SYSTEM_INFO_CMD]);
    const system = systemService.getSystem(systemId);
    expect(system?.serviceRestartInfo).toBeNull();
    expect(system?.serviceRestartCount).toBe(0);
    await expect(restartServices(systemId, ["nginx.service"])).rejects.toThrow(/turned off/);
  });

  test("keeps the last scan marked out of date when the scan command fails", async () => {
    const systemId = createSystem(["nginx.service"]);
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command.includes("===RESTART_SERVICES===")) throw new Error("Command timed out");
      return { stdout: OS_SECTION, stderr: "", exitCode: 0 };
    };

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);

    const system = systemService.getSystem(systemId);
    expect(system?.osName).toBe("Debian GNU/Linux 12");
    const info = systemService.parseServiceRestartInfo(system?.serviceRestartInfo);
    expect(info?.stale).toBe(true);
    expect(info?.services.map((service) => service.unit)).toEqual(["nginx.service"]);
  });

  test("keeps a dismissed scan warning hidden only while the scan reports the same problem", async () => {
    const systemId = createSystem([]);
    let status = "denied";
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => ({
      stdout: command.includes("===RESTART_SERVICES===") ? restartSection([], status) : OS_SECTION,
      stderr: "",
      exitCode: 0,
    });

    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    systemService.dismissServiceRestartWarning(systemId, "denied");
    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    expect(systemService.getSystem(systemId)?.serviceRestartWarningDismissed).toBe("denied");

    // A different problem is new and warns.
    status = "partial";
    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    expect(systemService.getSystem(systemId)?.serviceRestartWarningDismissed).toBeNull();

    systemService.dismissServiceRestartWarning(systemId, "partial");
    status = "ok";
    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    expect(systemService.getSystem(systemId)?.serviceRestartWarningDismissed).toBeNull();

    // The same problem after a successful scan warns again.
    status = "partial";
    await systemService.updateSystemInfo(systemId, sshManager, {} as never);
    const system = systemService.getSystem(systemId);
    expect(system?.serviceRestartWarningDismissed).toBeNull();
    expect(systemService.parseServiceRestartInfo(system?.serviceRestartInfo)?.status).toBe("partial");
  });

  test("turning detection off discards the scan and hides the notice", () => {
    const systemId = createSystem(["nginx.service"]);
    systemService.setServiceRestartEnabled(systemId, false);
    const system = systemService.getSystem(systemId);
    expect(system).toMatchObject({
      serviceRestartEnabled: 0,
      serviceRestartInfo: null,
      serviceRestartCount: 0,
      serviceRestartBannerDismissed: 1,
    });
  });
});

describe("service restart routes", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-service-restart-routes-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function app() {
    const hono = new Hono();
    hono.route("/api/systems", systemsRoutes);
    return hono;
  }

  function createSystem(): number {
    return getDb().insert(systems).values({
      name: "Debian",
      hostname: "debian.local",
      port: 22,
      authType: "password",
      username: "root",
      serviceRestartEnabled: 1,
      serviceRestartInfo: JSON.stringify(scan(["nginx.service"])),
      serviceRestartCount: 1,
    }).returning({ id: systems.id }).get().id;
  }

  test("serializes the scan and the skip list", async () => {
    const systemId = createSystem();
    const body = await (await app().request(`/api/systems/${systemId}`)).json();
    expect(body.system.serviceRestartInfo.services[0].unit).toBe("nginx.service");
    expect(body.system.serviceRestartCount).toBe(1);
    expect(body.system.serviceRestartSkipPatterns).toBeNull();
  });

  test("rejects a restart of a service that is not flagged", async () => {
    const systemId = createSystem();
    const response = await app().request(`/api/systems/${systemId}/restart-services`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ services: ["sshd.service"] }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Not flagged for restart: sshd.service");
  });

  test("validates and saves the skip list", async () => {
    const systemId = createSystem();
    const put = (patterns: unknown) => app().request(`/api/systems/${systemId}/service-restart-skip-patterns`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ patterns }),
    });

    expect((await put(["bad pattern"])).status).toBe(400);
    const saved = await put(["nginx", " nginx "]);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ patterns: ["nginx"] });
    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(0);

    const reset = await put(null);
    expect(await reset.json()).toEqual({ patterns: null });
    expect(systemService.getSystem(systemId)?.serviceRestartCount).toBe(1);
  });

  test("turns detection on and off", async () => {
    const systemId = createSystem();
    const put = (body: unknown) => app().request(`/api/systems/${systemId}/service-restart`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    expect((await put({ enabled: "yes" })).status).toBe(400);
    expect((await put({ enabled: false })).status).toBe(200);
    expect(systemService.getSystem(systemId)).toMatchObject({ serviceRestartEnabled: 0, serviceRestartInfo: null });
    const body = await (await app().request(`/api/systems/${systemId}`)).json();
    expect(body.system.serviceRestartEnabled).toBe(0);
    expect(body.commandReference.exact.some((entry: { id: string }) => entry.id === "service-restart-scan")).toBe(false);

    expect((await put({ enabled: true })).status).toBe(200);
    expect(systemService.getSystem(systemId)?.serviceRestartEnabled).toBe(1);
    const enabled = await (await app().request(`/api/systems/${systemId}`)).json();
    expect(enabled.commandReference.exact.some((entry: { id: string }) => entry.id === "service-restart-scan")).toBe(true);
  });

  test("dismisses the warning about one scan problem", async () => {
    const systemId = createSystem();
    const dismiss = (problem: unknown) => app().request(`/api/systems/${systemId}/dismiss-service-restart-warning`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ problem }),
    });

    expect((await dismiss("ok")).status).toBe(400);
    expect((await dismiss(undefined)).status).toBe(400);
    expect((await dismiss("unsupported")).status).toBe(200);
    expect(systemService.getSystem(systemId)?.serviceRestartWarningDismissed).toBe("unsupported");
    const body = await (await app().request(`/api/systems/${systemId}`)).json();
    expect(body.system.serviceRestartWarningDismissed).toBe("unsupported");
  });

  test("dismisses the notice for one system", async () => {
    const systemId = createSystem();
    getDb().update(systems).set({ hostname: "first.local" }).where(eq(systems.id, systemId)).run();
    const otherId = createSystem();
    const response = await app().request(`/api/systems/${systemId}/dismiss-service-restart-banner`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(systemService.getSystem(systemId)?.serviceRestartBannerDismissed).toBe(1);
    expect(systemService.getSystem(otherId)?.serviceRestartBannerDismissed).toBe(0);
  });
});
