import { getScriptById } from "./script-service";
import * as systemService from "./system-service";
import { isGroupUpgradeActive } from "./upgrade-batch-service";

/**
 * A group script and where it runs: once on `systemId`, which need not belong to the
 * group, or with `allSystems` on each of the group's systems that a batch upgrades.
 */
export type DashboardGroupScriptAssignment = systemService.DashboardGroupScriptTarget;

export interface DashboardGroupScriptsInput {
  preUpgrade: DashboardGroupScriptAssignment | null;
  postUpgrade: DashboardGroupScriptAssignment | null;
}

function validateAssignment(
  assignment: DashboardGroupScriptAssignment,
  operation: "pre_upgrade" | "post_upgrade",
): void {
  const phase = operation === "pre_upgrade" ? "pre-upgrade" : "post-upgrade";
  const script = getScriptById(assignment.scriptId);
  if (!script || script.type !== "system" || script.operation !== operation) {
    throw new Error(`The group's ${phase} script must be a ${phase} script`);
  }
  // A batch only upgrades systems that are not read-only, so it never runs there.
  if (assignment.allSystems) return;
  const system = systemService.getSystem(assignment.systemId);
  if (!system) throw new Error(`The system for the group's ${phase} script was not found`);
  if (systemService.isSystemReadOnly(system as { readOnly?: number | null })) {
    throw new Error(`The group's ${phase} script cannot run on ${system.name}, because it is read-only`);
  }
}

function sameTarget(a: DashboardGroupScriptAssignment, b: DashboardGroupScriptAssignment): boolean {
  if (a.scriptId !== b.scriptId) return false;
  return a.allSystems ? !!b.allSystems : !b.allSystems && a.systemId === b.systemId;
}

/**
 * The post-upgrade script that is pending, or that a batch or the dashboard is about
 * to run, is the one that must restore the group. Switching it to another script or
 * system then would let an unrelated command succeed and clear the warning.
 * Removing it is allowed, which also clears the warning.
 */
function assertPostUpgradeReplaceable(groupId: number, next: DashboardGroupScriptAssignment | null): void {
  if (!next) return;
  const group = systemService.getDashboardGroup(groupId);
  const current = group ? systemService.getDashboardGroupScript(group, "post") : null;
  if (!group || !current || sameTarget(current, next)) return;
  if (group.postUpgradePendingAt) {
    throw new Error(
      "The group's post-upgrade script has not finished. Run it or dismiss the warning before choosing another script or where it runs",
    );
  }
  // A run from the dashboard is a batch too.
  if (isGroupUpgradeActive(groupId)) {
    throw new Error(
      "The group's post-upgrade script cannot be changed while an upgrade of the group is queued or running",
    );
  }
}

/** Sets the scripts a batch runs before and after the group's upgrades. */
export function setDashboardGroupScripts(groupId: number, input: DashboardGroupScriptsInput): void {
  if (input.preUpgrade) validateAssignment(input.preUpgrade, "pre_upgrade");
  if (input.postUpgrade) validateAssignment(input.postUpgrade, "post_upgrade");
  assertPostUpgradeReplaceable(groupId, input.postUpgrade);
  systemService.storeDashboardGroupScripts(groupId, input);
}
