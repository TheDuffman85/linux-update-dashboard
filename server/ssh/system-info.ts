import { PFSENSE_TEST } from "./parsers/pkg";
import type {
  NeedrestartReboot,
  NeedrestartRebootItem,
  NeedrestartStatus,
  ServiceRestartInfo,
  ServiceRestartProcess,
  ServiceRestartService,
} from "../../shared/service-restart";
import { isValidServiceName } from "../../shared/service-restart";

/**
 * Always listed by the scan, so its absence means the scan did not run, for
 * example because sudo refused it. Exit codes cannot tell this apart: find and
 * grep also fail when a process exits during the scan.
 */
export const SERVICE_RESTART_SCAN_SENTINEL = "/proc/1/root";

/**
 * Exact command run with root rights to find processes that still map deleted
 * (replaced) files. It is fixed so it fits one exact sudoers rule. grep has an
 * absolute path because find runs it as root, and a PATH lookup could pick a
 * user's binary; /bin/grep exists on merged-/usr, older Debian, and BusyBox
 * systems. `{} +` keeps it free of the `;` that ends a sudoers-relevant command.
 */
export const SERVICE_RESTART_SCAN_COMMAND =
  `find /proc -mindepth 2 -maxdepth 2 -name maps -exec /bin/grep -HsF deleted {} + -o -path ${SERVICE_RESTART_SCAN_SENTINEL} -print`;

/**
 * Turns `ubus call service list` (OpenWrt's procd) into one "procd PID SERVICE"
 * line per running instance. ubus indents its JSON with tabs, so the depth of a
 * line tells an instance's own pid from a "pid" in its data. Single-quoted in
 * the shell script, so it must not contain a single quote.
 */
export const PROCD_SERVICES_AWK = `
  /^\t"/ { name = $0; sub(/^\t"/, "", name); sub(/".*$/, "", name); instances = 0; next }
  /^\t\t"/ { instances = ($1 == "\\"instances\\":"); next }
  instances && /^\t\t\t\t"pid": [0-9]+,?$/ && name ~ /^[A-Za-z0-9][A-Za-z0-9@._:-]*$/ {
    pid = $2; sub(/,$/, "", pid); print "procd", pid, name
  }`;

/**
 * Turns scan output into one line per process: KIND, unit, PID, name, files.
 * On procd hosts, PROCD_SERVICES_AWK lines precede the scan output.
 * Reads each process's cgroup and name below the awk variable `proc`, so tests
 * can point it at a fixture tree. It is single-quoted in the shell script, so
 * it must not contain a single quote, not even in a comment.
 */
export const SERVICE_RESTART_CLASSIFIER_AWK = `
  # procd has no unit in the cgroup: follow parents up to a service instance.
  function procdowner(pid,   file, line, hops) {
    for (hops = 0; pid > 1 && hops < 32; hops++) {
      if (pid in procd) return pid
      file = proc "/" pid "/status"; pid = 0
      while ((getline line < file) > 0) if (line ~ /^PPid:/) { sub(/^PPid:[ \t]*/, "", line); pid = line + 0; break }
      close(file)
    }
    return 0
  }
  $1 == "procd" && NF == 3 { procd[$2] = $3; hasprocd = 1; next }
  # Input: /proc/PID/maps:ADDRESS PERMS OFFSET DEVICE INODE PATH (deleted)
  / \\(deleted\\)$/ && index($0, "/proc/") == 1 {
    split($1, head, "/"); pid = head[3]
    if (pid == self) next
    # Like needrestart, only executable mappings count. Replaced binaries and
    # libraries always map code (r-xp); data files and IL-only .NET assemblies,
    # which some apps compile to disk, load, and delete, are mapped without x.
    if ($2 !~ /x/) next
    path = $6; for (i = 7; i < NF; i++) path = path " " $i
    if (path !~ /^\\/(usr|lib|lib32|lib64|libx32|bin|sbin|opt)\\//) next
    if (path ~ /locale-archive$|\\.cache$|^\\/usr\\/share\\//) next
    if (!(pid in files)) order[++n] = pid
    if (index(files[pid], "\\t" path) == 0 && count[pid]++ < 5) files[pid] = files[pid] "\\t" path
  }
  END {
    # With hidepid, other users have no readable names at all, not even PID 1.
    file = proc "/1/comm"; readable = (getline line < file) > 0; close(file)
    for (k = 1; k <= n; k++) {
      pid = order[k]; cgroup = ""; openrc = ""
      file = proc "/" pid "/cgroup"
      while ((getline line < file) > 0) {
        if (line ~ /^0::/ || line ~ /:name=systemd:/) { sub(/^[^:]*:[^:]*:/, "", line); cgroup = line }
        # OpenRC on cgroup v1 keeps its own hierarchy: N:name=openrc:/SERVICE
        else if (line ~ /:name=openrc:/) { sub(/^[^:]*:[^:]*:/, "", line); openrc = line }
      }
      close(file)
      comm = ""; file = proc "/" pid "/comm"; found = (getline comm < file) > 0; close(file)
      # Without a name where names are readable, the process exited during the scan.
      if (!found && readable) continue
      gsub(/[\\t\\r\\n]/, " ", comm)
      parts = split(cgroup, segment, "/"); leaf = segment[parts]
      # Guests come first: their processes, including their own init in
      # machine.slice/*/init.scope or /lxc/101/ns/init.scope, belong to the guest.
      if (cgroup ~ /^\\/(lxc|lxc\\.payload|machine\\.slice|docker|kubepods)/ || cgroup ~ /\\/(docker|libpod)-[^\\/]*\\.scope/) continue
      # So do containers a unit runs in its own cgroup, such as Podman Quadlets.
      else if (cgroup ~ /\\.service\\/(.*\\/)?(libpod-|lxc|docker|kubepods|payload(\\/|$))/) continue
      # Only PID 1 of this host is the service manager.
      else if (pid == 1) { kind = "MANAGER"; unit = "-" }
      else if (cgroup ~ /^\\/user\\.slice\\//) { kind = "SESSION"; unit = "-" }
      # Host units sit directly under slices. Some keep their processes in cgroups
      # of their own below the unit, such as systemd-udevd.service/udev.
      else if (cgroup ~ /^\\/([^\\/]+\\.slice\\/)*[^\\/]+\\.service(\\/|$)/) {
        for (i = 2; segment[i] !~ /\\.service$/; i++);
        kind = "SERVICE"; unit = segment[i]
      }
      else if (cgroup ~ /^\\/openrc\\.[^\\/]+$/) { kind = "SERVICE"; unit = substr(leaf, 8) }
      else if (openrc ~ /^\\/[^\\/]+$/) { kind = "SERVICE"; unit = substr(openrc, 2) }
      else if (hasprocd && (owner = procdowner(pid))) {
        # Children of the SSH server are logins, which its restart leaves alone.
        if (owner != pid && procd[owner] ~ /^(dropbear|sshd)$/) { kind = "SESSION"; unit = "-" }
        else { kind = "SERVICE"; unit = procd[owner] }
      }
      else { kind = "PROCESS"; unit = "-" }
      print kind "\\t" unit "\\t" pid "\\t" comm files[pid]
    }
  }`;

/** Activity step label of SERVICE_RESTART_SCAN_SCRIPT. */
export const SERVICE_RESTART_SCAN_LABEL = "Find services that need a restart";

/**
 * Scans for services that still run replaced files. It runs as its own command
 * before system info, and only on systems that enabled the scan: on hosts
 * without the sudoers rule, every refused sudo call is logged and may be mailed
 * to root. Only the find command is elevated; filtering and the PID-to-service
 * mapping (from the world-readable /proc/PID/cgroup) run as the SSH user.
 */
export const SERVICE_RESTART_SCAN_SCRIPT = `# Find services that still run replaced binaries or libraries.
echo "===RESTART_SERVICES==="
ludash_procd=
if [ -d /run/systemd/system ]; then
  echo "INIT=systemd"
elif command -v rc-service >/dev/null 2>&1; then
  echo "INIT=openrc"
else
  # OpenWrt: procd tells only root which process belongs to which service.
  if [ -x /sbin/procd ] && command -v ubus >/dev/null 2>&1; then
    ludash_procd=$(ubus -t 5 call service list 2>/dev/null | awk '${PROCD_SERVICES_AWK}')
  fi
  if [ -n "$ludash_procd" ]; then
    echo "INIT=procd"
  else
    echo "INIT=other"
  fi
fi
ludash_restart_status=ok
ludash_restart_scan=
if [ ! -x /bin/grep ] || ! command -v find >/dev/null 2>&1; then
  ludash_restart_status=unsupported
elif [ "$(id -u)" = "0" ]; then
  ludash_restart_scan=$(${SERVICE_RESTART_SCAN_COMMAND} 2>/dev/null)
elif command -v sudo >/dev/null 2>&1; then
  ludash_restart_scan=$(
    # Sudoers-relevant command: ${SERVICE_RESTART_SCAN_COMMAND}
    sudo -S -p '' ${SERVICE_RESTART_SCAN_COMMAND} 2>/dev/null
  )
  # sudo prints refusals in several forms; the missing sentinel covers them all.
  if ! printf '%s\\n' "$ludash_restart_scan" | grep -qxF '${SERVICE_RESTART_SCAN_SENTINEL}'; then
    ludash_restart_status=denied
  fi
else
  ludash_restart_status=partial
  ludash_restart_scan=$(${SERVICE_RESTART_SCAN_COMMAND} 2>/dev/null)
fi
if [ "$ludash_restart_status" != denied ] && ! printf '%s\\n' "$ludash_restart_scan" | grep -qxF '${SERVICE_RESTART_SCAN_SENTINEL}'; then
  ludash_restart_status=unsupported
fi
case $ludash_restart_status in denied|unsupported) ludash_restart_scan= ;; esac
echo "STATUS=$ludash_restart_status"
printf '%s\\n' "$ludash_procd" "$ludash_restart_scan" | awk -v self="$$" -v proc=/proc '${SERVICE_RESTART_CLASSIFIER_AWK}' | head -n 1000`;

/**
 * Exact command run with root rights to ask needrestart which services need a
 * restart. Batch mode (-b) only reports: it never restarts anything, whatever
 * needrestart.conf says. Advanced mode (-m a) overrides a configured easy mode
 * (ui_mode 'e'), in which even batch mode lists no services. The absolute path
 * keeps it to one exact sudoers rule.
 */
export const NEEDRESTART_COMMAND = "/usr/sbin/needrestart -b -m a";

/** Activity step label of NEEDRESTART_SCAN_SCRIPT. */
export const NEEDRESTART_SCAN_LABEL = "Ask needrestart which services need a restart";

/**
 * Runs needrestart, when installed, on systems that opted in. It checks what
 * the /proc scan cannot see, such as Python or Perl daemons whose scripts
 * changed. It runs as its own command because the sudo password is sent once
 * per command. Only the service names and needrestart's kernel and CPU
 * microcode status lines leave the host.
 */
export const NEEDRESTART_SCAN_SCRIPT = `# Ask needrestart which services need a restart, including interpreted daemons.
echo "===NEEDRESTART==="
ludash_nr_status=ok
ludash_nr_rc=0
ludash_nr=
if [ ! -x /usr/sbin/needrestart ]; then
  ludash_nr_status=missing
elif [ "$(id -u)" = "0" ]; then
  ludash_nr=$(${NEEDRESTART_COMMAND} 2>/dev/null) || ludash_nr_rc=$?
elif command -v sudo >/dev/null 2>&1; then
  ludash_nr=$(
    # Sudoers-relevant command: ${NEEDRESTART_COMMAND}
    sudo -S -p '' ${NEEDRESTART_COMMAND} 2>/dev/null
  ) || ludash_nr_rc=$?
  # Batch output starts with its version. Without it, either sudo refused the
  # command or needrestart failed while starting; both can exit 1, and sudo's
  # messages are localized, so the status names both causes instead of guessing.
  if ! printf '%s\\n' "$ludash_nr" | grep -q '^NEEDRESTART-VER:'; then
    ludash_nr_status=not_started
  fi
else
  ludash_nr_status=partial
  ludash_nr=$(${NEEDRESTART_COMMAND} 2>/dev/null) || ludash_nr_rc=$?
fi
# needrestart prints its version before it scans, so only exit status 0 means
# the scan finished; a failed scan's partial list is discarded.
if [ "$ludash_nr_status" = ok ] || [ "$ludash_nr_status" = partial ]; then
  if [ "$ludash_nr_rc" -ne 0 ] || ! printf '%s\\n' "$ludash_nr" | grep -q '^NEEDRESTART-VER:'; then
    ludash_nr_status=failed
    ludash_nr=
  fi
fi
echo "STATUS=$ludash_nr_status"
# Kernel and CPU microcode status; only root runs print them.
printf '%s\\n' "$ludash_nr" | grep -E '^NEEDRESTART-(KSTA|KCUR|KEXP|UCSTA|UCCUR|UCEXP):' | head -n 12
printf '%s\\n' "$ludash_nr" | sed -n 's/^NEEDRESTART-SVC: *//p' | head -n 200`;

// Each section is intentionally independent so a missing tool (e.g. hostname
// on minimal containers) does not break the rest of the collection script.
export const SYSTEM_INFO_CMD = `# Collect OS, hardware, uptime, boot, and reboot-required details for the dashboard.
# Section markers are parsed by the built-in system-info parser.
echo "===OS==="
ludash_boot=
if [ "$(uname -s)" = FreeBSD ]; then
  ludash_boot=$(sysctl -n kern.boottime | awk '{print $4 + 0}')
  if ${PFSENSE_TEST}; then
    ludash_version=$(head -n 1 /etc/version 2>/dev/null)
    echo "ID=pfsense"
    echo "ID_LIKE=freebsd"
    echo "PRETTY_NAME=pfSense $ludash_version"
    echo "VERSION_ID=$ludash_version"
  else
    ludash_version=$(freebsd-version -u 2>/dev/null || uname -r)
    echo "ID=freebsd"
    echo "PRETTY_NAME=FreeBSD $ludash_version"
    echo "VERSION_ID=$ludash_version"
  fi
else
  cat /etc/os-release 2>/dev/null
fi

echo "===RPI_ISSUE==="
cat /etc/rpi-issue 2>/dev/null

echo "===PVE_VERSION==="
if command -v pveversion >/dev/null 2>&1; then
  pveversion 2>/dev/null | head -1
fi

echo "===KERNEL==="
uname -r 2>/dev/null

echo "===HOSTNAME==="
hostname 2>/dev/null || cat /etc/hostname 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null

echo "===UPTIME==="
uptime -p 2>/dev/null || uptime 2>/dev/null

echo "===UPTIME_SECONDS==="
if [ -n "$ludash_boot" ]; then
  echo $(( $(date +%s) - ludash_boot ))
else
  cut -d " " -f1 /proc/uptime 2>/dev/null
fi

echo "===ARCH==="
uname -m 2>/dev/null

echo "===CPU==="
nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null

echo "===MEM==="
if [ -n "$ludash_boot" ]; then
  sysctl -n hw.physmem | awk '{printf "Mem: %.0fMi\\n", $1 / 1048576}'
else
  free -h 2>/dev/null | grep Mem
fi

echo "===DISK==="
df -h / 2>/dev/null | tail -1

echo "===BOOT_ID==="
if [ -n "$ludash_boot" ]; then
  sysctl -b kern.boot_id 2>/dev/null | od -An -tx1 | tr -d '[:space:]'
  echo
else
  cat /proc/sys/kernel/random/boot_id 2>/dev/null
fi

echo "===REBOOT_FILE==="
if [ -f /run/reboot-required ] || [ -f /var/run/reboot-required ]; then
  echo "PRESENT"
else
  echo "ABSENT"
fi

echo "===REBOOT_PACKAGES==="
if [ -f /run/reboot-required.pkgs ]; then
  head -100 /run/reboot-required.pkgs 2>/dev/null
elif [ -f /var/run/reboot-required.pkgs ]; then
  head -100 /var/run/reboot-required.pkgs 2>/dev/null
fi

echo "===NEEDS_RESTARTING==="
if command -v needs-restarting >/dev/null 2>&1; then
  needs-restarting -r >/dev/null 2>&1
  echo $?
else
  echo "UNAVAILABLE"
fi

echo "===INSTALLED_KERNELS==="
ls -1 /lib/modules 2>/dev/null

# Kernels whose boot image is installed too; modules can be installed first.
echo "===INSTALLED_KERNEL_IMAGES==="
for ludash_k in /lib/modules/*; do
  ludash_v=\${ludash_k##*/}
  for ludash_i in "/boot/vmlinuz-$ludash_v" "/boot/vmlinux-$ludash_v" "/boot/bzImage-$ludash_v" "/boot/Image-$ludash_v" "/boot/kernel-$ludash_v" "$ludash_k/vmlinuz"; do
    if [ -e "$ludash_i" ]; then
      echo "$ludash_v"
      break
    fi
  done
done`;

export type NeedsRestartingStatus =
  | "required"
  | "not_required"
  | "unsupported";

export interface SystemInfo {
  osId: string;
  osIdLike: string;
  osName: string;
  osVersion: string;
  osVersionCodename: string;
  kernel: string;
  hostname: string;
  uptime: string;
  uptimeSeconds: number | null;
  arch: string;
  cpuCores: string;
  memory: string;
  disk: string;
  bootId: string;
  rebootRequiredFilePresent: boolean;
  rebootRequiredPackages: string[];
  needsRestartingStatus: NeedsRestartingStatus;
  installedKernels: string[];
  /** Installed kernels with a boot image in /boot or their modules directory. */
  installedKernelImages: string[];
  needsReboot: boolean;
  /** Null when the script printed no service-restart section. */
  serviceRestart: ServiceRestartInfo | null;
}

export interface PreviousRebootState {
  bootId?: string | null;
  uptimeSeconds?: number | null;
  lastSeenAt?: string | null;
  rebootDismissedBootId?: string | null;
  rebootDismissedUptimeSeconds?: number | null;
  rebootDismissedAt?: string | null;
}

export interface RebootDismissalResolution {
  needsReboot: boolean;
  dismissalActive: boolean;
  dismissalExpired: boolean;
}

const STALE_REBOOT_UPTIME_TOLERANCE_SECONDS = 120;

const KERNEL_VERSION_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

const PLAIN_KERNEL_PATTERN = /^\d+(?:\.\d+)+\+?$/;

/**
 * What Linux's setlocalversion appends to a self-built kernel: with
 * CONFIG_LOCALVERSION_AUTO, the commits since the release tag and the commit
 * hash, as in 6.18.64-00001-g292a089d78d3; a shallow checkout has no count.
 * "-dirty" marks local changes, after the hash or on its own at a release tag.
 */
const KERNEL_GIT_DESCRIBE_PATTERN = /(?:-(\d+))?-g[0-9a-f]{7,40}(?:-dirty)?$/;
const KERNEL_DIRTY_PATTERN = /-dirty$/;

interface KernelRelease {
  /** The release without what setlocalversion appended, and a plain one without its "+". */
  base: string;
  /** Commits since the release tag; null when the release does not say. */
  commits: number | null;
  /** setlocalversion appended something, so the kernel was built from a source tree. */
  selfBuilt: boolean;
}

function parseKernelRelease(kernel: string): KernelRelease {
  let base = kernel.trim();
  let commits: number | null = null;
  let selfBuilt = false;
  const git = KERNEL_GIT_DESCRIBE_PATTERN.exec(base);
  if (git) {
    base = base.slice(0, git.index);
    commits = git[1] !== undefined ? Number.parseInt(git[1], 10) : null;
    selfBuilt = true;
  } else if (KERNEL_DIRTY_PATTERN.test(base)) {
    base = base.replace(KERNEL_DIRTY_PATTERN, "");
    selfBuilt = true;
  }
  // Linux appends "+" for a checkout past its release tag, so builds of one
  // line can gain or lose it; it says nothing about which one is newer.
  if (PLAIN_KERNEL_PATTERN.test(base)) {
    if (base.endsWith("+")) selfBuilt = true;
    base = base.replace(/\+$/, "");
  }
  return { base, commits, selfBuilt };
}

/**
 * Positive when `a` is newer than `b`. Builds of one release are told apart
 * only by their commit counts, and only when both are known: a build without
 * one may be older or newer.
 */
function compareKernelReleases(a: KernelRelease, b: KernelRelease): number {
  const byBase = KERNEL_VERSION_COLLATOR.compare(a.base, b.base);
  if (byBase !== 0) return byBase;
  return a.commits !== null && b.commits !== null ? a.commits - b.commits : 0;
}

/** Self-built kernels: plain versions, or ones setlocalversion added to. */
function isSelfBuiltKernel(kernel: string): boolean {
  const release = parseKernelRelease(kernel);
  return release.selfBuilt || PLAIN_KERNEL_PATTERN.test(release.base);
}

function normalizeKernelFamily(kernel: string): string {
  const trimmed = parseKernelRelease(kernel).base;
  if (!trimmed) return "";

  const match = trimmed.match(/(?:[-+.][A-Za-z][A-Za-z0-9_+-]*)+$/);
  if (match) return match[0].toLowerCase().replace(/\d+/g, "#");

  // Self-built kernels often carry no distribution suffix.
  if (PLAIN_KERNEL_PATTERN.test(trimmed)) return "plain";

  return "";
}

function buildRaspberryPiOsName(osFields: Record<string, string>): string {
  const prettyName = osFields["PRETTY_NAME"] || osFields["NAME"] || "";
  if (/raspberry pi os|raspbian/i.test(prettyName)) {
    return prettyName;
  }

  const versionLabel = osFields["VERSION"] || osFields["VERSION_ID"] || "";
  return versionLabel ? `Raspberry Pi OS ${versionLabel}` : "Raspberry Pi OS";
}

function extractProxmoxVersion(pveVersion: string): string {
  const match = pveVersion.match(/pve-manager\/([0-9][^/\s]*)/i);
  return match?.[1] || "";
}

function resolveOsDisplayName(
  osFields: Record<string, string>,
  sections: Record<string, string>
): { osName: string; osVersion: string } {
  const prettyName = osFields["PRETTY_NAME"] || osFields["NAME"] || "Unknown";
  const defaultVersion = osFields["VERSION_ID"] || osFields["VERSION"] || "";
  const rpiIssue = (sections["RPI_ISSUE"] || "").trim();
  const pveVersion = (sections["PVE_VERSION"] || "").trim();

  if (pveVersion) {
    const proxmoxVersion = extractProxmoxVersion(pveVersion);
    return {
      osName: proxmoxVersion ? `Proxmox VE ${proxmoxVersion}` : "Proxmox VE",
      osVersion: proxmoxVersion || defaultVersion,
    };
  }

  if (rpiIssue) {
    return {
      osName: buildRaspberryPiOsName(osFields),
      osVersion: defaultVersion,
    };
  }

  return {
    osName: prettyName,
    osVersion: defaultVersion,
  };
}

function resolveOsVersionCodename(osFields: Record<string, string>): string {
  const explicit = osFields["VERSION_CODENAME"] || osFields["UBUNTU_CODENAME"] || "";
  if (explicit.trim()) return explicit.trim().toLowerCase();

  const version = osFields["VERSION"] || "";
  const match = version.match(/\(([^)]+)\)/);
  const codename = match?.[1]?.split(/\s+/)[0] ?? "";
  return codename.trim().toLowerCase();
}

export function hasPendingKernelUpdate(
  runningKernel: string,
  installedKernels: string[]
): boolean {
  const running = runningKernel.trim();
  if (!running) return false;

  const runningFamily = normalizeKernelFamily(running);
  if (!runningFamily) return false;

  const runningRelease = parseKernelRelease(running);
  return installedKernels
    .map((kernel) => kernel.trim())
    .filter((kernel) => kernel && normalizeKernelFamily(kernel) === runningFamily)
    .some((kernel) => compareKernelReleases(parseKernelRelease(kernel), runningRelease) > 0);
}

/**
 * Installed kernels to compare with the running one. Distribution packages
 * install the image with the modules, but a self-built kernel's modules can be
 * installed before its image, so those count only once the image is there.
 */
export function installedKernelsForRebootCheck(info: Pick<SystemInfo, "installedKernels" | "installedKernelImages">): string[] {
  const images = new Set(info.installedKernelImages);
  return info.installedKernels.filter((kernel) => !isSelfBuiltKernel(kernel) || images.has(kernel));
}

function parseDbTimestampAsUtcMillis(value: string | null | undefined): number | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;

  const match = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
  );
  if (!match) return null;

  const [, year, month, day, hour, minute, second] = match;
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  );
}

function rebootCanBeInferredFromUptime(
  previous: PreviousRebootState | null | undefined,
  info: SystemInfo,
  now = Date.now()
): boolean {
  if (info.uptimeSeconds == null) return false;

  if (
    previous?.uptimeSeconds != null &&
    previous.uptimeSeconds > info.uptimeSeconds + STALE_REBOOT_UPTIME_TOLERANCE_SECONDS
  ) {
    return true;
  }

  const lastSeenAtMs = parseDbTimestampAsUtcMillis(previous?.lastSeenAt);
  if (lastSeenAtMs == null) return false;

  const elapsedSeconds = (now - lastSeenAtMs) / 1000;
  return elapsedSeconds > info.uptimeSeconds + STALE_REBOOT_UPTIME_TOLERANCE_SECONDS;
}

export function resolveRebootRequired(
  previous: PreviousRebootState | null | undefined,
  info: SystemInfo,
  now = Date.now()
): boolean {
  if (info.needsRestartingStatus === "required") {
    return true;
  }

  if (hasPendingKernelUpdate(info.kernel, installedKernelsForRebootCheck(info))) {
    return true;
  }

  if (!info.rebootRequiredFilePresent) {
    return false;
  }

  const previousBootId = previous?.bootId?.trim() || "";
  const currentBootId = info.bootId.trim();

  if (previousBootId && currentBootId && previousBootId !== currentBootId) {
    return false;
  }

  if (
    (!previousBootId || !currentBootId || previousBootId === currentBootId) &&
    rebootCanBeInferredFromUptime(previous, info, now)
  ) {
    return false;
  }

  return true;
}

export function resolveRebootDismissal(
  previous: PreviousRebootState | null | undefined,
  info: SystemInfo,
  rawNeedsReboot: boolean
): RebootDismissalResolution {
  const dismissedBootId = previous?.rebootDismissedBootId?.trim() || "";
  const dismissedUptimeSeconds = previous?.rebootDismissedUptimeSeconds ?? null;
  const currentBootId = info.bootId.trim();
  const hasDismissal =
    !!previous?.rebootDismissedAt ||
    !!dismissedBootId ||
    dismissedUptimeSeconds != null;

  if (!hasDismissal) {
    return {
      needsReboot: rawNeedsReboot,
      dismissalActive: false,
      dismissalExpired: false,
    };
  }

  if (dismissedBootId && currentBootId && dismissedBootId !== currentBootId) {
    return {
      needsReboot: rawNeedsReboot,
      dismissalActive: false,
      dismissalExpired: true,
    };
  }

  if (
    dismissedUptimeSeconds != null &&
    info.uptimeSeconds != null &&
    info.uptimeSeconds < dismissedUptimeSeconds
  ) {
    return {
      needsReboot: rawNeedsReboot,
      dismissalActive: false,
      dismissalExpired: true,
    };
  }

  return {
    needsReboot: false,
    dismissalActive: true,
    dismissalExpired: false,
  };
}

export function parseSystemInfo(stdout: string): SystemInfo {
  const info: SystemInfo = {
    osId: "",
    osIdLike: "",
    osName: "",
    osVersion: "",
    osVersionCodename: "",
    kernel: "",
    hostname: "",
    uptime: "",
    uptimeSeconds: null,
    arch: "",
    cpuCores: "",
    memory: "",
    disk: "",
    bootId: "",
    rebootRequiredFilePresent: false,
    rebootRequiredPackages: [],
    needsRestartingStatus: "unsupported",
    installedKernels: [],
    installedKernelImages: [],
    needsReboot: false,
    serviceRestart: null,
  };

  const sections: Record<string, string> = {};
  let currentKey: string | null = null;
  let currentLines: string[] = [];

  for (const line of stdout.split("\n")) {
    const stripped = line.trim();
    if (stripped.startsWith("===") && stripped.endsWith("===")) {
      if (currentKey) {
        sections[currentKey] = currentLines.join("\n").trim();
      }
      currentKey = stripped.replace(/^=+|=+$/g, "");
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  if (currentKey) {
    sections[currentKey] = currentLines.join("\n").trim();
  }

  // Parse OS
  const osData = sections["OS"] || "";
  const osFields: Record<string, string> = {};
  for (const line of osData.split("\n")) {
    if (line.includes("=")) {
      const idx = line.indexOf("=");
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^"|"$/g, "");
      osFields[key] = val;
    }
  }

  const osDisplay = resolveOsDisplayName(osFields, sections);
  const pveVersion = (sections["PVE_VERSION"] || "").trim();
  const rpiIssue = (sections["RPI_ISSUE"] || "").trim();
  info.osId = pveVersion
    ? "proxmox"
    : rpiIssue
      ? "raspbian"
      : (osFields["ID"] || "").trim().toLowerCase();
  info.osIdLike = (osFields["ID_LIKE"] || "").trim().toLowerCase();
  info.osName = osDisplay.osName;
  info.osVersion = osDisplay.osVersion;
  info.osVersionCodename = resolveOsVersionCodename(osFields);
  info.kernel = (sections["KERNEL"] || "").trim();
  info.hostname = (sections["HOSTNAME"] || "").trim();
  info.uptime = (sections["UPTIME"] || "").trim();

  const uptimeSeconds = Number.parseFloat((sections["UPTIME_SECONDS"] || "").trim());
  if (Number.isFinite(uptimeSeconds) && uptimeSeconds >= 0) {
    info.uptimeSeconds = uptimeSeconds;
  }

  info.arch = (sections["ARCH"] || "").trim();
  info.cpuCores = (sections["CPU"] || "").trim();

  const memLine = (sections["MEM"] || "").trim();
  if (memLine) {
    const parts = memLine.split(/\s+/);
    if (parts.length >= 2) {
      info.memory = parts[1]; // Total memory
    }
  }

  const diskLine = (sections["DISK"] || "").trim();
  if (diskLine) {
    const parts = diskLine.split(/\s+/);
    if (parts.length >= 5) {
      info.disk = `${parts[2]}/${parts[1]} (${parts[4]})`;
    } else if (parts.length >= 2) {
      info.disk = parts[1];
    }
  }

  info.bootId = (sections["BOOT_ID"] || "").trim();
  info.rebootRequiredFilePresent = (sections["REBOOT_FILE"] || "").trim() === "PRESENT";
  info.rebootRequiredPackages = [...new Set((sections["REBOOT_PACKAGES"] || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9.+_:-]*$/.test(line)))]
    .slice(0, 50);

  const needsRestartingLine = (sections["NEEDS_RESTARTING"] || "").trim();
  if (needsRestartingLine === "1") {
    info.needsRestartingStatus = "required";
  } else if (needsRestartingLine === "0") {
    info.needsRestartingStatus = "not_required";
  }

  info.installedKernels = (sections["INSTALLED_KERNELS"] || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  info.installedKernelImages = (sections["INSTALLED_KERNEL_IMAGES"] || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if ("RESTART_SERVICES" in sections) {
    info.serviceRestart = parseServiceRestartSection(sections["RESTART_SERVICES"]);
  }

  return info;
}

const MAX_RESTART_SERVICES = 200;
const MAX_PROCESSES_PER_SERVICE = 20;
const MAX_FILES_PER_SERVICE = 5;
const MAX_OTHER_PROCESSES = 50;
const MAX_FILE_PATH_LENGTH = 512;

function sanitizeComm(value: string): string {
  return value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 64);
}

function sanitizeFilePath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.length > MAX_FILE_PATH_LENGTH) return null;
  return /[\x00-\x1f\x7f]/.test(trimmed) ? null : trimmed;
}

export interface ServiceRestartParseOptions {
  /**
   * True for a value that holds a secret, such as the sudo password a custom
   * script echoed. What holds one is dropped before its fields are cleaned or
   * cut to length, which could leave part of the secret unnoticed, and the
   * scan is marked `filtered`.
   */
  holdsSecret?: (value: string) => boolean;
}

/** Parses the output of SERVICE_RESTART_SCAN_SCRIPT; null when it printed no scan section. */
export function parseServiceRestartScan(stdout: string, options?: ServiceRestartParseOptions): ServiceRestartInfo | null {
  const marker = stdout.indexOf("===RESTART_SERVICES===");
  if (marker < 0) return null;
  const rest = stdout.slice(marker + "===RESTART_SERVICES===".length);
  // The scan prints one section; anything after another marker is not part of it.
  const end = rest.search(/^===[A-Z_]+===$/m);
  return parseServiceRestartSection(end < 0 ? rest : rest.slice(0, end), options);
}

export interface NeedrestartScan {
  status: NeedrestartStatus;
  /** Kernel or microcode updates needrestart says need a reboot; absent when none. */
  reboot?: NeedrestartReboot;
  services: string[];
  /** needrestart reported PID 1 (`systemd-manager`, or `sysv-init` without systemd). */
  managerNeedsReexec: boolean;
  /** needrestart reported at least one `systemd --user` manager (`systemd-user`). */
  userManagers: boolean;
}

/**
 * Names needrestart lists among services that are not services: PID 1 and the
 * `systemd --user` managers. Neither can be restarted as a unit; `systemctl
 * try-restart systemd-manager` would not touch PID 1.
 */
const NEEDRESTART_MANAGER_NAMES = new Set(["systemd-manager", "sysv-init"]);
const NEEDRESTART_USER_MANAGER_NAME = "systemd-user";

const NEEDRESTART_STATUS_LINE = /^NEEDRESTART-(KSTA|KCUR|KEXP|UCSTA|UCCUR|UCEXP):\s*(.*)$/;
const KERNEL_RELEASE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}$/;
const MICROCODE_REVISION_PATTERN = /^0x[0-9a-fA-F]{1,16}$/;

function needrestartRebootItem(current: string | undefined, expected: string | undefined, pattern: RegExp): NeedrestartRebootItem {
  const valid = (value: string | undefined) => (value && pattern.test(value) ? value : "");
  return { current: valid(current), expected: valid(expected) };
}

/**
 * Whether needrestart's kernel finding means the running kernel is outdated.
 * needrestart compares the running kernel with the image it would boot, which
 * may be another variant: on Arch, linux-lts runs while /boot also holds the
 * newer linux kernel, so status 3 alone does not mean the running line has an
 * update. A version upgrade counts only when the expected kernel is a newer
 * release in the running kernel's family, and an ABI compatible upgrade only
 * when the expected kernel, if named, is in that family.
 */
function needrestartKernelOutdated(status: string | undefined, kernel: NeedrestartRebootItem): boolean {
  if (status === "3") {
    return !!kernel.current && !!kernel.expected && hasPendingKernelUpdate(kernel.current, [kernel.expected]);
  }
  if (status === "2") {
    // A rebuild keeps the release name, which then names the running kernel.
    if (!kernel.expected || kernel.expected === kernel.current) return true;
    const family = normalizeKernelFamily(kernel.current);
    return !!family && family === normalizeKernelFamily(kernel.expected);
  }
  return false;
}

/**
 * Reads needrestart's kernel and microcode status lines. Kernel status 2 is an
 * ABI compatible upgrade, 3 a version upgrade; microcode status 2 is obsolete.
 * 0 is unknown and 1 current: both, like a missing line, flag nothing.
 */
function parseNeedrestartReboot(fields: Map<string, string>): NeedrestartReboot | undefined {
  const reboot: NeedrestartReboot = {};
  const kernel = needrestartRebootItem(fields.get("KCUR"), fields.get("KEXP"), KERNEL_RELEASE_PATTERN);
  if (needrestartKernelOutdated(fields.get("KSTA"), kernel)) reboot.kernel = kernel;
  if (fields.get("UCSTA") === "2") {
    reboot.microcode = needrestartRebootItem(fields.get("UCCUR"), fields.get("UCEXP"), MICROCODE_REVISION_PATTERN);
  }
  return reboot.kernel || reboot.microcode ? reboot : undefined;
}

/** Parses the output of NEEDRESTART_SCAN_SCRIPT; null when it printed no section. */
export function parseNeedrestartScan(stdout: string): NeedrestartScan | null {
  const marker = stdout.indexOf("===NEEDRESTART===");
  if (marker < 0) return null;
  const result: NeedrestartScan = { status: "failed", services: [], managerNeedsReexec: false, userManagers: false };
  const statusFields = new Map<string, string>();
  for (const rawLine of stdout.slice(marker + "===NEEDRESTART===".length).split("\n")) {
    const line = rawLine.replace(/\r$/, "").trim();
    if (/^===[A-Z_]+===$/.test(line)) break;
    if (line.startsWith("STATUS=")) {
      const status = line.slice("STATUS=".length);
      if (status === "ok" || status === "partial" || status === "not_started" || status === "missing") {
        result.status = status;
      }
      continue;
    }
    const statusLine = NEEDRESTART_STATUS_LINE.exec(line);
    if (statusLine) {
      if (!statusFields.has(statusLine[1])) statusFields.set(statusLine[1], statusLine[2].trim());
      continue;
    }
    if (NEEDRESTART_MANAGER_NAMES.has(line)) {
      result.managerNeedsReexec = true;
    } else if (line === NEEDRESTART_USER_MANAGER_NAME) {
      result.userManagers = true;
    } else if (isValidServiceName(line) && !result.services.includes(line) && result.services.length < MAX_RESTART_SERVICES) {
      result.services.push(line);
    }
  }
  // A refused or missing needrestart reports nothing, whatever it printed.
  if (result.status !== "ok" && result.status !== "partial") {
    result.services = [];
    result.managerNeedsReexec = false;
    result.userManagers = false;
  } else {
    const reboot = parseNeedrestartReboot(statusFields);
    if (reboot) result.reboot = reboot;
  }
  return result;
}

/**
 * Adds the services needrestart reported to a scan. Services the scan already
 * found keep their processes and files; the rest are marked as reported only
 * by needrestart. `needrestart` null means it could not be run at all.
 */
export function mergeNeedrestartScan(
  info: ServiceRestartInfo,
  needrestart: NeedrestartScan | null,
): ServiceRestartInfo {
  const merged: ServiceRestartInfo = { ...info, needrestart: needrestart?.status ?? "failed" };
  if (!needrestart) return merged;
  if (needrestart.reboot) merged.needrestartReboot = needrestart.reboot;
  if (needrestart.managerNeedsReexec) merged.managerNeedsReexec = true;
  // User managers run in user sessions, which are left to the users that own
  // them, as the /proc scan does with every process under user.slice.
  // needrestart does not count them, so at least one is known.
  if (needrestart.userManagers) merged.sessionProcessCount = Math.max(info.sessionProcessCount, 1);
  if (needrestart.services.length === 0) return merged;
  const known = new Set(info.services.map((service) => service.unit));
  const added: ServiceRestartService[] = [];
  for (const unit of needrestart.services) {
    if (known.has(unit) || info.services.length + added.length >= MAX_RESTART_SERVICES) continue;
    known.add(unit);
    added.push({ unit, processes: [], files: [], needrestartOnly: true });
  }
  merged.services = [...info.services, ...added].sort((a, b) => a.unit.localeCompare(b.unit));
  return merged;
}

/** Parses the `===RESTART_SERVICES===` section into bounded, validated data. */
export function parseServiceRestartSection(section: string, options?: ServiceRestartParseOptions): ServiceRestartInfo {
  const result: ServiceRestartInfo = {
    status: "ok",
    init: "other",
    services: [],
    managerNeedsReexec: false,
    sessionProcessCount: 0,
    otherProcesses: [],
  };
  const services = new Map<string, ServiceRestartService>();
  // One process per program comes first: the limit must not hide a program
  // behind many processes of another, such as the VMs of a hypervisor.
  const programs = new Map<string, ServiceRestartProcess>();
  const furtherProcesses: ServiceRestartProcess[] = [];
  let filtered = false;

  for (const rawLine of section.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.startsWith("INIT=")) {
      const init = line.slice("INIT=".length).trim();
      if (init === "systemd" || init === "openrc" || init === "procd") result.init = init;
      continue;
    }
    if (line.startsWith("STATUS=")) {
      const status = line.slice("STATUS=".length).trim();
      if (status === "partial" || status === "denied" || status === "unsupported") result.status = status;
      continue;
    }

    const fields = line.split("\t");
    const [kind, unit, pidText, comm = "", ...rawFiles] = fields;
    const pid = Number.parseInt(pidText ?? "", 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    // Fields of a line that is stored are checked as printed, before they are
    // cleaned or cut to length. A secret in the unit or PID, or one split
    // across fields by a tab, drops the line; one in the process name only the
    // process, and one in a path only the path.
    const secret = (kind === "SERVICE" || kind === "PROCESS") ? options?.holdsSecret : undefined;
    if (secret && (secret(unit ?? "") || secret(pidText) ||
      (secret(line) && !fields.some((field) => secret(field))))) {
      filtered = true;
      continue;
    }
    const commHidden = !!secret?.(comm);
    const files = secret ? rawFiles.filter((file) => !secret(file)) : rawFiles;
    if (commHidden || (kind === "SERVICE" && files.length !== rawFiles.length)) filtered = true;
    const process: ServiceRestartProcess | null = commHidden ? null : { pid, comm: sanitizeComm(comm) };

    if (kind === "MANAGER") {
      result.managerNeedsReexec = true;
    } else if (kind === "SESSION") {
      result.sessionProcessCount += 1;
    } else if (kind === "PROCESS") {
      if (!process) continue;
      const program = process.comm || String(process.pid);
      if (!programs.has(program)) {
        if (programs.size < MAX_OTHER_PROCESSES) programs.set(program, process);
      } else if (furtherProcesses.length < MAX_OTHER_PROCESSES) {
        furtherProcesses.push(process);
      }
    } else if (kind === "SERVICE" && isValidServiceName(unit)) {
      let service = services.get(unit);
      if (!service) {
        if (services.size >= MAX_RESTART_SERVICES) continue;
        service = { unit, processes: [], files: [] };
        services.set(unit, service);
      }
      if (process && service.processes.length < MAX_PROCESSES_PER_SERVICE) service.processes.push(process);
      for (const file of files) {
        const path = sanitizeFilePath(file);
        if (path && service.files.length < MAX_FILES_PER_SERVICE && !service.files.includes(path)) {
          service.files.push(path);
        }
      }
    }
  }

  result.services = [...services.values()].sort((a, b) => a.unit.localeCompare(b.unit));
  result.otherProcesses = [...programs.values(), ...furtherProcesses].slice(0, MAX_OTHER_PROCESSES);
  if (filtered && result.status === "ok") result.status = "filtered";
  return result;
}
