import type { PkgPackageManagerConfig } from "../../package-manager-configs";
import { sudo, validatePackageName, validatePackageNames, type PackageParser, type ParsedUpdate } from "./types";

// The base system's /usr/sbin/pkg is a bootstrap stub. Never prompt to install it.
export const PKG = "/usr/local/sbin/pkg";
// pfSense uses FreeBSD's kernel and pkg but has its own firmware upgrade process.
export const PFSENSE_TEST = '[ -f /etc/inc/config.inc ] || [ -f /usr/local/sbin/pfSense-upgrade ] || [ "$(cat /etc/platform 2>/dev/null)" = pfSense ]';

// The solver omits locked packages, even when a newer version is available.
// Ask pkg to compare versions (including epochs and revisions) only if needed.
const PKG_CHECK = [
  `${PKG} upgrade -n -U || exit $?`,
  `locks=$(${PKG} query -e '%k = 1' 'LUDASH_LOCK %n %v') || exit $?`,
  'if [ -n "$locks" ]; then',
  '  printf "%s\\n" "$locks"',
  `  ${PKG} version -RUvl '<'`,
  "fi",
].join("\n");

export function pkgCheckSteps(wrap = sudo) {
  return [
    { label: "Refreshing package indexes", command: wrap(PKG + " update") + " 2>&1" },
    { label: "Listing available updates", command: PKG_CHECK },
  ];
}

// Render the privileged command only for an explicit opt-in. The command
// reference also derives its sudoers rules from the rendered script.
export function pfSenseUpgradeAction(enabled: boolean, wrap = sudo): string {
  if (!enabled) {
    return 'echo "pfSense firmware upgrades are disabled in the pkg settings." >&2\nexit 1';
  }
  return [
    '[ -x /usr/local/sbin/pfSense-upgrade ] || { echo "pfSense-upgrade is unavailable." >&2; exit 1; }',
    wrap("/usr/local/sbin/pfSense-upgrade -y") + " 2>&1",
  ].join("\n");
}

export function pkgUpgradeCommand(packages: string, wrap = sudo, firmwareAction = pfSenseUpgradeAction(false)): string {
  const cmd = PKG + " upgrade -y" + (packages ? " " + packages : "");
  return [
    `if ${PFSENSE_TEST}; then`,
    packages
      ? 'echo "Use the pfSense Package Manager for individual packages." >&2\nexit 1'
      : firmwareAction,
    "else",
    wrap(cmd) + " 2>&1",
    "fi",
  ].join("\n");
}

export const pkgParser: PackageParser = {
  name: "pkg",
  getCheckCommands: () => pkgCheckSteps().map((step) => step.command),
  getCheckCommandLabels: () => pkgCheckSteps().map((step) => step.label),
  parseCheckOutput(stdout) {
    const updates: ParsedUpdate[] = [];
    // Downgrades and locked packages can also contain old -> new version pairs.
    const locks = new Map<string, { packageName: string; currentVersion: string }>();
    let upgrading = false;
    for (const raw of stdout.split("\n")) {
      const line = raw.trim();
      const locked = /^LUDASH_LOCK (\S+) (\S+)$/.exec(line);
      if (locked) {
        locks.set(`${locked[1]}-${locked[2]}`, { packageName: locked[1], currentVersion: locked[2] });
        continue;
      }
      const outdated = /^(\S+)\s+<\s+needs updating \(remote has (\S+)\)$/.exec(line);
      const pin = outdated && locks.get(outdated[1]);
      if (pin) {
        updates.push({
          ...pin, pkgManager: "pkg", newVersion: outdated[2], repository: null,
          architecture: null, isSecurity: false, isKeptBack: true,
        });
        continue;
      }
      if (/^(?:New packages|Installed packages|Number of packages)/i.test(line)) {
        upgrading = /^Installed packages to be UPGRADED:/i.test(line);
        continue;
      }
      if (!upgrading) continue;
      const match = /^(\S+):\s+(\S+)\s+->\s+(\S+)(?:\s+\[([^\]]+)\])?/.exec(line);
      if (!match) continue;
      updates.push({
        pkgManager: "pkg", packageName: match[1], currentVersion: match[2],
        newVersion: match[3], repository: match[4] ?? null, architecture: null,
        isSecurity: false, isKeptBack: false,
      });
    }
    return updates;
  },
  getUpgradeAllCommand(config) {
    const enabled = (config as PkgPackageManagerConfig | undefined)?.allowPfSenseFirmwareUpgrade === true;
    return pkgUpgradeCommand("", sudo, pfSenseUpgradeAction(enabled));
  },
  getFullUpgradeAllCommand: () => null,
  getUpgradePackageCommand: (pkg) => pkgUpgradeCommand(validatePackageName(pkg)),
  getUpgradePackagesCommand(pkgs) {
    if (!pkgs.length) throw new Error("No packages selected");
    return pkgUpgradeCommand(validatePackageNames(pkgs).join(" "));
  },
};
