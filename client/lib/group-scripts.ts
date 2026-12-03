import type { DashboardGroup, DashboardGroupScriptAssignment } from "./systems";

/** The group's pre- or post-upgrade script, or null when it has none. */
export function getDashboardGroupScript(
  group: Pick<
    DashboardGroup,
    | "preUpgradeScriptId"
    | "preUpgradeSystemId"
    | "preUpgradeAllSystems"
    | "postUpgradeScriptId"
    | "postUpgradeSystemId"
    | "postUpgradeAllSystems"
  > | null | undefined,
  phase: "pre" | "post",
): DashboardGroupScriptAssignment | null {
  if (!group) return null;
  const scriptId = phase === "pre" ? group.preUpgradeScriptId : group.postUpgradeScriptId;
  const systemId = phase === "pre" ? group.preUpgradeSystemId : group.postUpgradeSystemId;
  const allSystems = (phase === "pre" ? group.preUpgradeAllSystems : group.postUpgradeAllSystems) === 1;
  if (!scriptId) return null;
  if (allSystems) return { scriptId, allSystems: true };
  return systemId ? { scriptId, systemId } : null;
}
