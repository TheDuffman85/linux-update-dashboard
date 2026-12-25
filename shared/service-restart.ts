/**
 * Services that keep running replaced binaries or libraries after an upgrade.
 * Shared by the server (detection, restart validation) and the client (display,
 * skip-list editing).
 */

export type ServiceRestartScanStatus =
  /** Every process was scanned (root or allowed sudo). */
  | "ok"
  /** Some results were withheld because they matched a credential. */
  | "filtered"
  /** No root or sudo: only the SSH user's own processes could be scanned. */
  | "partial"
  /** sudo refused the scan, usually because the sudoers rule is missing. */
  | "denied"
  /** The host lacks what the scan needs, such as /bin/grep, or it did not run. */
  | "unsupported";

/** Scan results that leave the check incomplete; the system page warns about them. */
export type ServiceRestartScanProblem = Exclude<ServiceRestartScanStatus, "ok">;

export function isServiceRestartScanProblem(value: unknown): value is ServiceRestartScanProblem {
  return value === "partial" || value === "denied" || value === "unsupported" || value === "filtered";
}

export type ServiceRestartInitSystem = "systemd" | "openrc" | /** OpenWrt */ "procd" | "other";

export interface ServiceRestartProcess {
  pid: number;
  comm: string;
}

export interface ServiceRestartService {
  /** systemd unit (`nginx.service`), or OpenRC or procd service name (`nginx`). */
  unit: string;
  processes: ServiceRestartProcess[];
  /** A sample of the replaced files the service still maps. */
  files: string[];
  /**
   * Reported only by needrestart, which also checks interpreted code such as
   * Python scripts; the dashboard's own scan found no replaced files for it.
   */
  needrestartOnly?: boolean;
}

export type NeedrestartStatus =
  /** needrestart ran with root rights. */
  | "ok"
  /** Some results were withheld because they matched a credential. */
  | "filtered"
  /** No root or sudo: needrestart saw only the SSH user's own processes. */
  | "partial"
  /**
   * Run through sudo, needrestart printed nothing: sudo refused it, usually for
   * a missing sudoers rule, or it failed while starting. Both can exit 1.
   */
  | "not_started"
  /** /usr/sbin/needrestart is not installed. */
  | "missing"
  /** needrestart exited with an error or printed no batch output. */
  | "failed";

/**
 * An update needrestart found that only a reboot applies. Either version is
 * empty when needrestart did not print it or printed something unexpected.
 */
export interface NeedrestartRebootItem {
  current: string;
  expected: string;
}

/** What needrestart reported that needs a reboot; each part only when pending. */
export interface NeedrestartReboot {
  /** The running kernel is older than the installed one (NEEDRESTART-KSTA 2 or 3). */
  kernel?: NeedrestartRebootItem;
  /** The loaded CPU microcode is older than the installed one (NEEDRESTART-UCSTA 2). */
  microcode?: NeedrestartRebootItem;
}

/** needrestart results that leave its part of the check incomplete. */
export function isNeedrestartProblem(value: unknown): value is Exclude<NeedrestartStatus, "ok"> {
  return value === "partial" || value === "not_started" || value === "missing" || value === "failed" || value === "filtered";
}

export interface ServiceRestartInfo {
  status: ServiceRestartScanStatus;
  init: ServiceRestartInitSystem;
  services: ServiceRestartService[];
  /** PID 1 maps replaced files; only `systemctl daemon-reexec` or a reboot fixes it. */
  managerNeedsReexec: boolean;
  /** Processes in user sessions; they are left to the users that own them. */
  sessionProcessCount: number;
  /** Processes outside a service, such as VMs or manually started daemons. */
  otherProcesses: ServiceRestartProcess[];
  /** Set when the system also asks needrestart; absent otherwise. */
  needrestart?: NeedrestartStatus;
  /** Set when needrestart reported a kernel or microcode update that needs a reboot. */
  needrestartReboot?: NeedrestartReboot;
  /**
   * Set once services were restarted from this scan. Restarted services are
   * removed, but the rest is unconfirmed until the next scan replaces it.
   */
  stale?: boolean;
}

/**
 * Services that are listed but not restarted by default, because a restart
 * drops sessions, network, containers, guests, or cluster membership.
 * Patterns match the unit name with or without its `.service` suffix.
 */
export const DEFAULT_SERVICE_RESTART_SKIP_PATTERNS: readonly string[] = [
  "dbus",
  "dbus-broker",
  "systemd-logind",
  "getty@*",
  "serial-getty@*",
  "user@*",
  "display-manager",
  "gdm*",
  "sddm",
  "lightdm",
  "networking",
  // OpenWrt: netifd and the Wi-Fi daemons.
  "network",
  "wpad",
  "NetworkManager",
  "systemd-networkd",
  "wpa_supplicant",
  "docker",
  "containerd",
  "podman",
  "libvirtd",
  "lxc*",
  "pve-cluster",
  "pve-guests",
  "pve-ha-*",
  "corosync",
  "unattended-upgrades",
];

export const MAX_SERVICE_RESTART_SKIP_PATTERNS = 100;
/** Services one restart request may name. */
export const MAX_SERVICES_PER_RESTART = 50;
const SKIP_PATTERN = /^[A-Za-z0-9@._:*?-]{1,128}$/;

/**
 * Names that are safe to pass to systemctl or rc-service without quoting, so
 * they also match an exact sudoers rule. systemd's `\x2d` escapes are excluded.
 */
export const SERVICE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._:-]{0,254}$/;

export function isValidServiceName(value: unknown): value is string {
  return typeof value === "string" && SERVICE_NAME_PATTERN.test(value);
}

export function isValidServiceSkipPattern(value: unknown): value is string {
  return typeof value === "string" && SKIP_PATTERN.test(value);
}

/** Trims, drops blanks and duplicates. Returns an error message for invalid input. */
export function normalizeServiceSkipPatterns(
  value: unknown,
): { patterns: string[] } | { error: string } {
  if (!Array.isArray(value)) return { error: "patterns must be an array of strings" };
  const patterns: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return { error: "patterns must be an array of strings" };
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!SKIP_PATTERN.test(trimmed)) {
      return { error: `Invalid pattern: ${trimmed.slice(0, 64)}. Use letters, digits, @ . _ : - and the wildcards * and ?.` };
    }
    if (!patterns.includes(trimmed)) patterns.push(trimmed);
  }
  if (patterns.length > MAX_SERVICE_RESTART_SKIP_PATTERNS) {
    return { error: `At most ${MAX_SERVICE_RESTART_SKIP_PATTERNS} patterns are allowed` };
  }
  return { patterns };
}

/**
 * Case-insensitive glob match with `*` and `?`. It backtracks only to the last
 * `*`, so it runs in O(pattern × value) time whatever the pattern; a regex
 * built from the glob could backtrack exponentially on patterns like `a*a*a*b`.
 */
export function matchesGlob(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase();
  const v = value.toLowerCase();
  let pi = 0;
  let vi = 0;
  let starPi = -1;
  let starVi = 0;
  while (vi < v.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === v[vi])) {
      pi += 1;
      vi += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starPi = pi;
      starVi = vi;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starVi += 1;
      vi = starVi;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi += 1;
  return pi === p.length;
}

/** The effective skip list: the system's own list, or the defaults when it has none. */
export function resolveServiceSkipPatterns(patterns: readonly string[] | null | undefined): readonly string[] {
  return patterns ?? DEFAULT_SERVICE_RESTART_SKIP_PATTERNS;
}

export function isServiceSkipped(unit: string, patterns: readonly string[]): boolean {
  const bare = unit.endsWith(".service") ? unit.slice(0, -".service".length) : unit;
  return patterns.some((pattern) => matchesGlob(pattern, unit) || matchesGlob(pattern, bare));
}

/** Reads a system's own stored skip list, or null when it uses the defaults. */
export function parseServiceRestartSkipPatterns(value: string | null | undefined): string[] | null {
  if (!value) return null;
  try {
    const normalized = normalizeServiceSkipPatterns(JSON.parse(value));
    return "patterns" in normalized ? normalized.patterns : null;
  } catch {
    return null;
  }
}

/** Reads a stored scan; returns null for missing or malformed data. */
export function parseServiceRestartInfo(value: string | null | undefined): ServiceRestartInfo | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as ServiceRestartInfo;
    return parsed && typeof parsed === "object" && Array.isArray(parsed.services) ? parsed : null;
  } catch {
    return null;
  }
}

/** Flagged services that are not on the skip list. */
export function listRestartableServices(
  info: ServiceRestartInfo | null | undefined,
  patterns: readonly string[],
): ServiceRestartService[] {
  return (info?.services ?? []).filter((service) => !isServiceSkipped(service.unit, patterns));
}

/**
 * Names of affected programs outside a service, such as VMs or manually started
 * daemons. No service restart fixes them, but they still run replaced files, so
 * each name counts once. On a host whose init system the scan does not know, or
 * cannot query, such as OpenWrt without root, these are all of its daemons.
 * Names on the skip list or already listed as a service are left out.
 */
export function listRestartableProcessNames(
  info: ServiceRestartInfo | null | undefined,
  patterns: readonly string[],
): string[] {
  if (!info) return [];
  const units = new Set(info.services.map((service) => service.unit.replace(/\.service$/, "")));
  const names = new Set((info.otherProcesses ?? []).map((process) => process.comm || String(process.pid)));
  return [...names].filter((name) => !units.has(name) && !isServiceSkipped(name, patterns)).sort();
}

/** The number behind the service-restart flag on the dashboard and in lists. */
export function countServicesNeedingRestart(
  info: ServiceRestartInfo | null | undefined,
  patterns: readonly string[],
): number {
  return listRestartableServices(info, patterns).length + listRestartableProcessNames(info, patterns).length;
}
