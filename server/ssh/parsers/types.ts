import type { PackageManagerConfigValue } from "../../package-manager-configs";

export interface ParsedUpdate {
  packageName: string;
  currentVersion: string | null;
  /** Shown instead of `currentVersion` when that is not readable, such as the ID of a container image. */
  currentVersionLabel?: string | null;
  /** Identifies the update, for example to keep it hidden. */
  newVersion: string | null;
  /** Shown instead of `newVersion`, like `currentVersionLabel`. */
  newVersionLabel?: string | null;
  architecture: string | null;
  repository: string | null;
  isSecurity: boolean;
  isKeptBack: boolean;
  pkgManager: string;
}

export interface CheckCommandResult {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface PackageParser {
  name: string;
  parseCheckOutput(
    stdout: string,
    stderr: string,
    exitCode: number,
    context?: {
      commandResults?: CheckCommandResult[];
    }
  ): ParsedUpdate[];
  getCheckErrorMessage?(stdout: string, stderr: string, exitCode: number): string | null;
  /**
   * A partial check can still provide updates while recording a warning.
   * `context.commandResults` holds the steps that ran before this one.
   */
  getCheckWarningMessage?(
    result: CheckCommandResult,
    context?: { commandResults?: CheckCommandResult[] },
  ): string | null;
  /** True when a failed lookup means this check cannot tell which packages are pinned. */
  isPinDetectionIncomplete?(commandResults: CheckCommandResult[]): boolean;
  getCheckCommands(config?: PackageManagerConfigValue): string[];
  /** Human-readable label for each check command step, shown in live output. */
  getCheckCommandLabels?(config?: PackageManagerConfigValue): string[];
  getUpgradeAllCommand(config?: PackageManagerConfigValue): string;
  getFullUpgradeAllCommand(config?: PackageManagerConfigValue): string | null;
  getUpgradePackagesCommand(pkgs: string[], config?: PackageManagerConfigValue): string;
  getUpgradePackageCommand(pkg: string, config?: PackageManagerConfigValue): string;
}

/** Find a check step's result by a distinctive part of its command. */
export function findCommandResult(
  commandResults: CheckCommandResult[] | undefined,
  pattern: string,
): CheckCommandResult | undefined {
  return commandResults?.find((result) => result.command.includes(pattern));
}

const VALID_PKG_NAME = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._+:~-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._+:~-]*$/;

export function isValidPackageName(pkg: string): boolean {
  return !!pkg && VALID_PKG_NAME.test(pkg);
}

/**
 * Validate a package name to prevent shell injection.
 * Allows standard package names plus npm scoped package names like
 * @scope/package. Shell metacharacters and arbitrary paths remain rejected.
 * Throws if the name contains shell metacharacters or is empty.
 */
export function validatePackageName(pkg: string): string {
  if (!isValidPackageName(pkg)) {
    throw new Error(`Invalid package name: ${pkg.slice(0, 80)}`);
  }
  return pkg;
}

export function validatePackageNames(pkgs: string[]): string[] {
  if (!Array.isArray(pkgs)) {
    throw new Error("Package names must be an array");
  }
  return pkgs.map((pkg) => validatePackageName(pkg));
}

/**
 * Wrap a command to use sudo if available, otherwise run directly.
 * Handles: root user, sudo available, no root/no sudo.
 */
export function sudo(cmd: string): string {
  return `if [ "$(id -u)" = "0" ]; then ${cmd}; elif command -v sudo >/dev/null 2>&1; then sudo -S -p '' ${cmd}; else ${cmd}; fi`;
}
