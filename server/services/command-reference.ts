import { getRebootCommand } from "../ssh/reboot";
import {
  getManagerConfig,
  parsePackageManagerConfigs,
} from "../package-manager-configs";
import type { PackageManagerConfigValue } from "../package-manager-configs";
import {
  getBuiltinScripts,
  listPackageManagerDefinitions,
  listPackageManagersToDetect,
  getYumAliasProbe,
  renderCommandTemplate,
  listSystemCustomActions,
  resolveCustomActionSteps,
  resolveGroupUpgradeScript,
  resolveRuntimeSteps as resolveRuntimeStepsOrThrow,
  type ScriptOperation,
  type ScriptStep,
} from "./script-service";
import * as systemService from "./system-service";
import { listSudoEnvKeepEntries, type SudoEnvKeepEntry } from "./package-manager-secret-service";
import { DEB_GET_SHOW_COMMAND } from "../ssh/parsers/deb-get";

/**
 * A script that cannot be resolved, such as one with an unknown placeholder,
 * lists no commands instead of failing the whole reference: the system page
 * reads it. Running the script reports the error instead.
 */
function resolveRuntimeSteps(
  args: Parameters<typeof resolveRuntimeStepsOrThrow>[0],
): ReturnType<typeof resolveRuntimeStepsOrThrow> {
  try {
    return resolveRuntimeStepsOrThrow(args);
  } catch {
    return [];
  }
}

export type PotentialCommandCategory =
  | "detection"
  | "system_info"
  | "check"
  | "list_installed_packages"
  | "package_info"
  | "repair_issue"
  | "autoremove"
  | "upgrade_all"
  | "full_upgrade_all"
  | "upgrade_selected"
  | "reboot"
  | "restart_services"
  | "pre_upgrade"
  | "post_upgrade"
  | "custom_action";

export interface PotentialCommandEntry {
  id: string;
  category: PotentialCommandCategory;
  label: string;
  purpose: string;
  pkgManager: string | null;
  command: string;
  sourceCommand?: string;
  sudoersSafety?: "exact" | "package_placeholder" | "read_only_wildcard" | "unsafe";
  requiresWildcard?: boolean;
  requiresPasswordLauncher?: boolean;
  warnings?: string[];
}

export interface CommandReferenceWarning {
  id: string;
  category: PotentialCommandCategory;
  label: string;
  pkgManager: string | null;
  message: string;
  command?: string;
}

export interface CommandReference {
  exact: PotentialCommandEntry[];
  sudoers: PotentialCommandEntry[];
  warnings: CommandReferenceWarning[];
  /** Secret environment variables that must survive sudo's env_reset. */
  envKeep: SudoEnvKeepEntry[];
}

interface CommandReferenceSystem {
  osId?: string | null;
  id?: number | null;
  pkgManager: string | null;
  detectedPkgManagers: string | null;
  disabledPkgManagers: string | null;
  pkgManagerConfigs?: string | null;
  /** 1 when the system scans for services that need a restart. */
  serviceRestartEnabled?: number | null;
  /** 1 when the scan also asks needrestart. */
  serviceRestartNeedrestart?: number | null;
}

const SINGLE_PACKAGE_PLACEHOLDER = "codex-package-placeholder";
const MULTI_PACKAGE_PLACEHOLDER_ONE = "codex-package-placeholder-one";
const MULTI_PACKAGE_PLACEHOLDER_TWO = "codex-package-placeholder-two";
const SERVICE_PLACEHOLDER = "codex-service-placeholder";

const CHECK_LABEL_PURPOSES: Record<string, string> = {
  "Auditing dpkg state": "Checks for interrupted dpkg package configuration before refreshing APT metadata",
  "Fetching package lists": "Refreshes APT package list metadata before checking updates",
  "Listing available updates": "Lists packages that have updates available",
  "Detecting kept-back packages": "Checks which APT updates are being kept back",
  "Checking for updates": "Checks for available updates on the remote system",
  "Refreshing package databases": "Refreshes package databases before checking updates",
  "Refreshing package indexes": "Refreshes package indexes before checking updates",
  "Refreshing appstream data": "Refreshes Flatpak appstream metadata before checking updates",
};

function managerLabel(manager: string): string {
  return manager.toUpperCase();
}

function normalizeCommandTemplate(command: string): string {
  return command
    .replaceAll(MULTI_PACKAGE_PLACEHOLDER_ONE, "<package1>")
    .replaceAll(MULTI_PACKAGE_PLACEHOLDER_TWO, "<package2>")
    .replaceAll(SINGLE_PACKAGE_PLACEHOLDER, "<package>")
    .replaceAll(SERVICE_PLACEHOLDER, "<service>");
}

function getCheckPurpose(label: string, manager: string): string {
  return CHECK_LABEL_PURPOSES[label] || `Runs a ${managerLabel(manager)} update check step`;
}

function getBuiltinSteps(
  operation: ScriptOperation,
  pkgManager: string | null,
  options: {
    config?: PackageManagerConfigValue;
    packages?: string[];
    service?: string;
  } = {},
): ScriptStep[] {
  const script = getBuiltinScripts().find((candidate) =>
    candidate.operation === operation && candidate.pkgManager === pkgManager
  );
  return script?.steps.map((step) => ({
    label: step.label,
    command: renderCommandTemplate(step.command, {
      pkgManager,
      config: options.config,
      packages: options.packages,
      service: options.service,
    }),
  })).filter(step => step.command.trim()) ?? [];
}

function stripShellRedirects(command: string): string {
  let next = command.trim();
  let previous = "";
  while (next !== previous) {
    previous = next;
    next = next
      .replace(/\s+\d?>&\d\s*$/g, "")
      .replace(/\s+\d?>\/dev\/null\s*$/g, "")
      .replace(/\s+\d?>\/dev\/null\s*\|\|\s*true\s*$/g, "")
      .trim();
  }
  return next;
}

/**
 * The read-only lookups behind the package details view. Their scripts may not
 * use sudo, so they are listed for transparency and add no sudoers rule.
 */
function pushPackageInfoEntries(exact: PotentialCommandEntry[], manager: string, steps: ScriptStep[]): void {
  for (const [index, step] of steps.entries()) {
    exact.push({
      id: steps.length > 1 ? `package-info:${manager}:${index}` : `package-info:${manager}`,
      category: "package_info",
      label: steps.length > 1 && step.label ? step.label : `Show ${managerLabel(manager)} package details`,
      purpose: `Reads the description and metadata of one ${managerLabel(manager)} package when its details are opened (runs without sudo)`,
      pkgManager: manager,
      command: normalizeCommandTemplate(step.command),
    });
  }
}

function extractSudoCommands(command: string): string[] {
  const commands: string[] = [];
  const sudoInvocation = /\bsudo\s+(?:-S(?:\s+-p\s+(?:''|""))?|-n)\s+([^\n;]+)/g;
  let match: RegExpExecArray | null;
  while ((match = sudoInvocation.exec(command)) !== null) {
    const extracted = stripShellRedirects(match[1] ?? "");
    if (extracted) commands.push(extracted);
  }
  return commands;
}

/**
 * Commands that only read state but take a variable argument list, such as a
 * per-app lookup. Each is allowed as an active `<command> *` sudoers rule when
 * a check or inventory step calls it with a single shell variable as its
 * arguments. Anything not listed here keeps the strict exact-rule behavior.
 */
export const READ_ONLY_WILDCARD_COMMANDS: readonly string[] = [DEB_GET_SHOW_COMMAND];
const READ_ONLY_WILDCARD_CATEGORIES = new Set<PotentialCommandCategory>(["check", "list_installed_packages"]);
const SHELL_VARIABLE_ARGUMENT = /^"?\$(?:@|\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)"?$/;

function readOnlyWildcardCommand(category: PotentialCommandCategory, command: string): string | null {
  if (!READ_ONLY_WILDCARD_CATEGORIES.has(category)) return null;
  for (const prefix of READ_ONLY_WILDCARD_COMMANDS) {
    if (!command.startsWith(`${prefix} `)) continue;
    const args = command.slice(prefix.length).trim();
    if (SHELL_VARIABLE_ARGUMENT.test(args)) return `${prefix} *`;
  }
  return null;
}

function getSudoersWarnings(command: string): string[] {
  const warnings: string[] = [];
  if (/^(?:sh|bash|dash|zsh|fish)\s/.test(command)) {
    warnings.push("Runs a shell under sudo; prefer allowing the atomic command instead of a writable script or shell wrapper.");
  }
  if (/(?:^|\s)(?:\/tmp\/|\$\(|`)/.test(command)) {
    warnings.push("Contains a writable path or command substitution, so it cannot be represented as a narrow sudoers rule safely.");
  }
  if (/\$(?:\{[^}]+\}|[a-zA-Z_][a-zA-Z0-9_]*|[@*#?!$0-9])/.test(command)) {
    warnings.push("Contains a shell variable expansion, so it cannot be represented as an exact sudoers rule safely.");
  }
  if (/\*/.test(command)) {
    warnings.push("Contains a wildcard; review the sudoers rule manually before using it.");
  }
  return warnings;
}

function normalizeForSudoers(entry: PotentialCommandEntry): {
  entries: PotentialCommandEntry[];
  warnings: CommandReferenceWarning[];
} {
  const entries: PotentialCommandEntry[] = [];
  const warnings: CommandReferenceWarning[] = [];
  const sudoCommands = extractSudoCommands(entry.command);
  if (sudoCommands.length === 0) return { entries, warnings };

  for (const [index, rawCommand] of sudoCommands.entries()) {
    const command = normalizeCommandTemplate(rawCommand);
    if (command === "-v") continue;
    const warningId = `${entry.id}:sudo:${index}`;
    const readOnlyCommand = readOnlyWildcardCommand(entry.category, command);
    if (readOnlyCommand) {
      entries.push({
        ...entry,
        id: warningId,
        command: readOnlyCommand,
        sourceCommand: entry.command,
        sudoersSafety: "read_only_wildcard",
        requiresWildcard: false,
        requiresPasswordLauncher: false,
        warnings: ["Read-only lookup: the argument wildcard only selects which items are shown."],
      });
      continue;
    }
    const commandWarnings = getSudoersWarnings(command);
    if (commandWarnings.length > 0) {
      for (const message of commandWarnings) {
        warnings.push({
          id: warningId,
          category: entry.category,
          label: entry.label,
          pkgManager: entry.pkgManager,
          message,
          command,
        });
      }
      continue;
    }

    const requiresServiceWildcard = /<service>/.test(command);
    const requiresWildcard = requiresServiceWildcard || /<package\d?>/.test(command);
    entries.push({
      ...entry,
      id: warningId,
      command,
      sourceCommand: entry.command,
      sudoersSafety: requiresWildcard ? "package_placeholder" : "exact",
      requiresWildcard,
      requiresPasswordLauncher: false,
      warnings: requiresServiceWildcard
        ? ["Service restart sudoers rules need service-specific entries or a carefully reviewed argument wildcard."]
        : requiresWildcard
          ? ["Selected-package sudoers rules need package-specific entries or a carefully reviewed argument wildcard."]
          : undefined,
    });
  }
  return {
    entries,
    warnings,
  };
}

function dedupeCommands(entries: PotentialCommandEntry[]): PotentialCommandEntry[] {
  const seen = new Set<string>();
  const unique: PotentialCommandEntry[] = [];

  for (const entry of entries) {
    const key = `${entry.category}:${entry.pkgManager || ""}:${entry.command}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }

  return unique;
}

export function buildCommandReference(system: CommandReferenceSystem): CommandReference {
  const configs = parsePackageManagerConfigs(system.pkgManagerConfigs ?? null, listPackageManagerDefinitions());
  const exact: PotentialCommandEntry[] = [];
  const systemId = system.id ?? 0;

  const managersToDetect = listPackageManagersToDetect();
  if (systemId > 0) {
    for (const manager of managersToDetect) {
      const detectionStep = resolveRuntimeSteps({
        systemId,
        operation: "detect",
        pkgManager: manager,
      })[0];
      if (!detectionStep) continue;
      exact.push({
        id: `detection:${manager}`,
        category: "detection",
        label: detectionStep.label || `Detect ${managerLabel(manager)}`,
        purpose: `Checks whether ${managerLabel(manager)} is available on the remote system`,
        pkgManager: manager,
        command: detectionStep.command,
      });
    }
  } else {
    for (const script of getBuiltinScripts().filter((entry) => entry.operation === "detect" && entry.pkgManager)) {
      const step = getBuiltinSteps("detect", script.pkgManager)[0];
      if (!step || !script.pkgManager || !managersToDetect.includes(script.pkgManager)) continue;
      exact.push({
        id: `detection:${script.pkgManager}`,
        category: "detection",
        label: step.label || `Detect ${managerLabel(script.pkgManager)}`,
        purpose: `Checks whether ${managerLabel(script.pkgManager)} is available on the remote system`,
        pkgManager: script.pkgManager,
        command: step.command,
      });
    }
  }

  const yumAliasProbe = getYumAliasProbe();
  if (yumAliasProbe) {
    exact.push({
      id: "detection:yum-alias",
      category: "detection",
      label: yumAliasProbe.label,
      purpose: "Checks whether YUM is DNF under its old name, as DNF is turned off for all systems",
      pkgManager: "yum",
      command: yumAliasProbe.command,
    });
  }

  // The scan and restarts are opt-in, so their commands are listed only once enabled.
  const serviceRestartEnabled = system.serviceRestartEnabled === 1;
  if (serviceRestartEnabled) {
    const scanSteps = systemId > 0
      ? resolveRuntimeSteps({ systemId, operation: "service_restart_scan" })
      : getBuiltinSteps("service_restart_scan", null);
    for (const [index, step] of scanSteps.entries()) {
      exact.push({
        id: index === 0 ? "service-restart-scan" : `service-restart-scan:${index}`,
        category: "system_info",
        label: step.label,
        purpose: "Lists processes that still use replaced binaries or libraries, before system info is collected",
        pkgManager: null,
        command: step.command,
      });
    }
    if (system.serviceRestartNeedrestart === 1) {
      const needrestartSteps = systemId > 0
        ? resolveRuntimeSteps({ systemId, operation: "needrestart_scan" })
        : getBuiltinSteps("needrestart_scan", null);
      for (const [index, step] of needrestartSteps.entries()) {
        exact.push({
          id: index === 0 ? "service-restart-needrestart" : `service-restart-needrestart:${index}`,
          category: "system_info",
          label: step.label,
          purpose: "Runs needrestart in batch mode, which only reports, and advanced mode, which lists services even where easy mode is configured; it also checks interpreted daemons such as Python, and whether a kernel or CPU microcode update needs a reboot",
          pkgManager: null,
          command: step.command,
        });
      }
    }
  }

  const systemInfoSteps = systemId > 0
    ? resolveRuntimeSteps({ systemId, operation: "system_info" })
    : getBuiltinSteps("system_info", null);
  for (const [index, systemInfo] of systemInfoSteps.entries()) {
    exact.push({
      id: index === 0 ? "system-info" : `system-info:${index}`,
      category: "system_info",
      label: systemInfo.label,
      purpose: "Collects OS, kernel, uptime, resources, and reboot-related system details",
      pkgManager: null,
      command: systemInfo.command,
    });
  }

  const activeManagers = systemService.getActivePkgManagers(system);
  for (const manager of activeManagers) {
    const config = getManagerConfig(configs, manager);
    if (systemId > 0) {
      const checkSteps = resolveRuntimeSteps({
        systemId,
        operation: "check_updates",
        pkgManager: manager,
        pkgManagerConfig: config,
      });
      for (const [index, step] of checkSteps.entries()) {
        exact.push({
          id: `check:${manager}:${index}`,
          category: "check",
          label: step.label || `Check ${managerLabel(manager)} updates`,
          purpose: getCheckPurpose(step.label || "", manager),
          pkgManager: manager,
          command: normalizeCommandTemplate(step.command),
        });
      }

      const repairIssueSteps = resolveRuntimeSteps({
        systemId,
        operation: "repair_issue",
        pkgManager: manager,
        pkgManagerConfig: config,
      });
      for (const [index, repairIssue] of repairIssueSteps.entries()) {
        exact.push({
          id: `repair-issue:${manager}:${index}`,
          category: "repair_issue",
          label: `Repair ${managerLabel(manager)} issue`,
          purpose: `Runs the package manager issue repair action for ${managerLabel(manager)}`,
          pkgManager: manager,
          command: normalizeCommandTemplate(repairIssue.command),
        });
      }

      const installedPackageSteps = resolveRuntimeSteps({
        systemId,
        operation: "list_installed_packages",
        pkgManager: manager,
        pkgManagerConfig: config,
      });
      for (const [index, step] of installedPackageSteps.entries()) {
        exact.push({
          id: `list-installed-packages:${manager}:${index}`,
          category: "list_installed_packages",
          label: step.label || `List installed ${managerLabel(manager)} packages`,
          purpose: `Lists installed ${managerLabel(manager)} packages and their current versions`,
          pkgManager: manager,
          command: normalizeCommandTemplate(step.command),
        });
      }
      pushPackageInfoEntries(exact, manager, resolveRuntimeSteps({
        systemId,
        operation: "package_info",
        pkgManager: manager,
        pkgManagerConfig: config,
        packages: [SINGLE_PACKAGE_PLACEHOLDER],
      }));

      const upgradeAll = resolveRuntimeSteps({
        systemId,
        operation: "upgrade_all",
        pkgManager: manager,
        pkgManagerConfig: config,
      })[0];
      if (upgradeAll) {
        exact.push({
          id: `upgrade-all:${manager}`,
          category: "upgrade_all",
          label: `Upgrade all ${managerLabel(manager)} packages`,
          purpose: `Installs all available ${managerLabel(manager)} updates for this system`,
          pkgManager: manager,
          command: normalizeCommandTemplate(upgradeAll.command),
        });
      }

      const autoremove = resolveRuntimeSteps({
        systemId,
        operation: "autoremove",
        pkgManager: manager,
        pkgManagerConfig: config,
      })[0];
      if (autoremove) {
        exact.push({
          id: `autoremove:${manager}`,
          category: "autoremove",
          label: `Autoremove unused ${managerLabel(manager)} packages`,
          purpose: `Removes ${managerLabel(manager)} packages or runtimes that are no longer needed`,
          pkgManager: manager,
          command: normalizeCommandTemplate(autoremove.command),
        });
      }

      const fullUpgrade = resolveRuntimeSteps({
        systemId,
        operation: "full_upgrade_all",
        pkgManager: manager,
        pkgManagerConfig: config,
      })[0];
      if (fullUpgrade) {
        exact.push({
          id: `full-upgrade:${manager}`,
          category: "full_upgrade_all",
          label: `Run ${managerLabel(manager)} full upgrade`,
          purpose: `Runs the fuller ${managerLabel(manager)} upgrade mode for this system`,
          pkgManager: manager,
          command: normalizeCommandTemplate(fullUpgrade.command),
        });
      }

      const upgradeOne = resolveRuntimeSteps({
        systemId,
        operation: "upgrade_selected",
        pkgManager: manager,
        pkgManagerConfig: config,
        packages: [SINGLE_PACKAGE_PLACEHOLDER],
      })[0];
      if (upgradeOne) {
        exact.push({
          id: `upgrade-selected-single:${manager}`,
          category: "upgrade_selected",
          label: `Upgrade one selected ${managerLabel(manager)} package`,
          purpose: `Upgrades a single selected package via ${managerLabel(manager)}`,
          pkgManager: manager,
          command: normalizeCommandTemplate(upgradeOne.command),
        });
      }

      const upgradeMultiple = resolveRuntimeSteps({
        systemId,
        operation: "upgrade_selected",
        pkgManager: manager,
        pkgManagerConfig: config,
        packages: [MULTI_PACKAGE_PLACEHOLDER_ONE, MULTI_PACKAGE_PLACEHOLDER_TWO],
      })[0];
      if (upgradeMultiple) {
        exact.push({
          id: `upgrade-selected-multiple:${manager}`,
          category: "upgrade_selected",
          label: `Upgrade multiple selected ${managerLabel(manager)} packages`,
          purpose: `Upgrades multiple selected packages via ${managerLabel(manager)}`,
          pkgManager: manager,
          command: normalizeCommandTemplate(upgradeMultiple.command),
        });
      }
      continue;
    }

    const checkSteps = getBuiltinSteps("check_updates", manager, { config });
    for (const [index, step] of checkSteps.entries()) {
      const label = step.label || `Check ${managerLabel(manager)} updates`;
      exact.push({
        id: `check:${manager}:${index}`,
        category: "check",
        label,
        purpose: getCheckPurpose(label, manager),
        pkgManager: manager,
        command: normalizeCommandTemplate(step.command),
      });
    }

    const repairIssueSteps = getBuiltinSteps("repair_issue", manager, { config });
    for (const [index, repairIssue] of repairIssueSteps.entries()) {
      exact.push({
        id: `repair-issue:${manager}:${index}`,
        category: "repair_issue",
        label: `Repair ${managerLabel(manager)} issue`,
        purpose: `Runs the package manager issue repair action for ${managerLabel(manager)}`,
        pkgManager: manager,
        command: normalizeCommandTemplate(repairIssue.command),
      });
    }

    const installedPackageSteps = getBuiltinSteps("list_installed_packages", manager, { config });
    for (const [index, step] of installedPackageSteps.entries()) {
      exact.push({
        id: `list-installed-packages:${manager}:${index}`,
        category: "list_installed_packages",
        label: step.label || `List installed ${managerLabel(manager)} packages`,
        purpose: `Lists installed ${managerLabel(manager)} packages and their current versions`,
        pkgManager: manager,
        command: normalizeCommandTemplate(step.command),
      });
    }
    pushPackageInfoEntries(exact, manager, getBuiltinSteps("package_info", manager, {
      config,
      packages: [SINGLE_PACKAGE_PLACEHOLDER],
    }));

    const upgradeAll = getBuiltinSteps("upgrade_all", manager, { config })[0];
    if (upgradeAll) {
    exact.push({
      id: `upgrade-all:${manager}`,
      category: "upgrade_all",
      label: `Upgrade all ${managerLabel(manager)} packages`,
      purpose: `Installs all available ${managerLabel(manager)} updates for this system`,
      pkgManager: manager,
      command: normalizeCommandTemplate(upgradeAll.command),
    });
    }

    const autoremove = getBuiltinSteps("autoremove", manager, { config })[0];
    if (autoremove) {
      exact.push({
        id: `autoremove:${manager}`,
        category: "autoremove",
        label: `Autoremove unused ${managerLabel(manager)} packages`,
        purpose: `Removes ${managerLabel(manager)} packages or runtimes that are no longer needed`,
        pkgManager: manager,
        command: normalizeCommandTemplate(autoremove.command),
      });
    }

    const fullUpgrade = getBuiltinSteps("full_upgrade_all", manager, { config })[0];
    if (fullUpgrade) {
      exact.push({
        id: `full-upgrade:${manager}`,
        category: "full_upgrade_all",
        label: `Run ${managerLabel(manager)} full upgrade`,
        purpose: `Runs the fuller ${managerLabel(manager)} upgrade mode for this system`,
        pkgManager: manager,
        command: normalizeCommandTemplate(fullUpgrade.command),
      });
    }

    const upgradeOne = getBuiltinSteps("upgrade_selected", manager, {
      config,
      packages: [SINGLE_PACKAGE_PLACEHOLDER],
    })[0];
    if (upgradeOne) {
    exact.push({
      id: `upgrade-selected-single:${manager}`,
      category: "upgrade_selected",
      label: `Upgrade one selected ${managerLabel(manager)} package`,
      purpose: `Upgrades a single selected package via ${managerLabel(manager)}`,
      pkgManager: manager,
      command: normalizeCommandTemplate(upgradeOne.command),
    });
    }

    const upgradeMultiple = getBuiltinSteps("upgrade_selected", manager, {
      config,
      packages: [MULTI_PACKAGE_PLACEHOLDER_ONE, MULTI_PACKAGE_PLACEHOLDER_TWO],
    })[0];
    if (upgradeMultiple) {
    exact.push({
      id: `upgrade-selected-multiple:${manager}`,
      category: "upgrade_selected",
      label: `Upgrade multiple selected ${managerLabel(manager)} packages`,
      purpose: `Upgrades multiple selected packages via ${managerLabel(manager)}`,
      pkgManager: manager,
      command: normalizeCommandTemplate(upgradeMultiple.command),
    });
    }
  }

  const rebootSteps = systemId > 0
    ? resolveRuntimeSteps({ systemId, operation: "reboot" })
    : getBuiltinSteps("reboot", null);
  for (const [index, reboot] of rebootSteps.entries()) {
    exact.push({
      id: index === rebootSteps.length - 1 ? "reboot" : `reboot:${index}`,
      category: "reboot",
      label: reboot.label,
      purpose: index === rebootSteps.length - 1
        ? "Reboots the remote system"
        : "Runs a pre-reboot safety check",
      pkgManager: null,
      command: reboot.command,
    });
  }

  const restartSteps = !serviceRestartEnabled
    ? []
    : systemId > 0
      ? resolveRuntimeSteps({ systemId, operation: "restart_services", service: SERVICE_PLACEHOLDER })
      : getBuiltinSteps("restart_services", null, { service: SERVICE_PLACEHOLDER });
  for (const [index, step] of restartSteps.entries()) {
    exact.push({
      id: index === 0 ? "restart-services" : `restart-services:${index}`,
      category: "restart_services",
      label: step.label,
      purpose: "Restarts one service that still runs replaced binaries or libraries",
      pkgManager: null,
      command: normalizeCommandTemplate(step.command),
    });
  }

  if (systemId > 0) {
    for (const [operation, purpose] of [
      ["pre_upgrade", "Runs before an upgrade"],
      ["post_upgrade", "Runs after an upgrade"],
    ] as const) {
      for (const [index, step] of resolveRuntimeSteps({ systemId, operation }).entries()) {
        exact.push({
          id: `${operation}:${index}`,
          category: operation,
          label: step.label,
          purpose,
          pkgManager: null,
          command: step.command,
        });
      }
    }

    // Group scripts run on the system the group names, which need not be a member,
    // or on each of the group's systems.
    const ownGroupId = systemService.getSystem(systemId)?.dashboardGroupId ?? null;
    for (const group of systemService.listDashboardGroups()) {
      // A system that left the group while it was still owed the post-upgrade script
      // is where running it from the warning restores service, so it keeps the rights.
      const owesRecovery = systemService.getDashboardGroupPostUpgradePendingSystems(group.id)
        .some((entry) => entry.systemId === systemId);
      for (const [operation, phase, when] of [
        ["pre_upgrade", "pre", "before"],
        ["post_upgrade", "post", "after"],
      ] as const) {
        const target = systemService.getDashboardGroupScript(group, phase);
        if (!target) continue;
        const runsHere = target.allSystems
          ? group.id === ownGroupId || (phase === "post" && owesRecovery)
          : target.systemId === systemId;
        if (!runsHere) continue;
        let steps: ReturnType<typeof resolveGroupUpgradeScript>["steps"];
        try {
          steps = resolveGroupUpgradeScript(target.scriptId, operation).steps;
        } catch {
          continue;
        }
        for (const [index, step] of steps.entries()) {
          exact.push({
            id: `group-${group.id}-${operation}:${index}`,
            category: operation,
            label: `Group ${group.name}: ${step.label}`,
            purpose: target.allSystems
              ? `Runs on each system of group ${group.name} ${when} a batch upgrades them`
              : `Runs once ${when} a batch upgrades the systems of group ${group.name}`,
            pkgManager: null,
            command: step.command,
          });
        }
      }
    }

    for (const action of listSystemCustomActions(systemId)) {
      let actionSteps: ReturnType<typeof resolveCustomActionSteps>;
      try {
        actionSteps = resolveCustomActionSteps(action);
      } catch {
        continue;
      }
      for (const [index, step] of actionSteps.entries()) {
        exact.push({
          id: `${action.id}:${index}`,
          category: "custom_action",
          label: `${action.name}: ${step.label}`,
          purpose: "Runs a custom action from the system page or a schedule",
          pkgManager: null,
          command: step.command,
        });
      }
    }
  }

  // Only grant the reboot branch that applies to this host. Leave custom
  // scripts alone, even if they happen to use one of the same executables.
  const rebootCommand = system.osId === "pfsense" ? "/etc/rc.reboot"
    : system.osId === "freebsd" || (!system.osId && activeManagers.includes("pkg")) ? "/sbin/shutdown -r now"
    : "reboot";
  const sudoersResults = exact.map((entry) => {
    const result = normalizeForSudoers(entry);
    if (entry.category === "reboot" && entry.command === getRebootCommand()) {
      result.entries = result.entries.filter((rule) => rule.command === rebootCommand);
    }
    if (entry.pkgManager === "pkg" && system.osId === "pfsense") {
      result.entries = result.entries.filter((rule) => !rule.command.startsWith("/usr/local/sbin/pkg upgrade "));
    }
    return result;
  });
  const sudoers = dedupeCommands(sudoersResults.flatMap((result) => result.entries));
  const warnings = sudoersResults.flatMap((result) => result.warnings);

  return {
    exact,
    sudoers,
    warnings,
    envKeep: listSudoEnvKeepEntries(activeManagers),
  };
}

export function normalizeCommandForSudoers(command: string): string | null {
  const normalized = extractSudoCommands(command)[0];
  return normalized ? normalizeCommandTemplate(normalized) : null;
}
