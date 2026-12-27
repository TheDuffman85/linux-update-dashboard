import { useState } from "react";
import {
  buildOperationKey,
  withCustomActionEnabled,
  type ScriptDefinition,
  type ScriptOperation,
} from "../lib/scripts";

/**
 * The overrides that turn `before` into `after`: each changed key, with null for one
 * that was removed. Untouched overrides are left out, so one whose script is gone
 * cannot keep the others from being saved.
 */
export function getScriptOverrideChanges(
  before: Record<string, string>,
  after: Record<string, string>,
): Record<string, string | null> {
  const changes: Record<string, string | null> = {};
  for (const key of Object.keys(before)) {
    if (!(key in after)) changes[key] = null;
  }
  for (const [key, value] of Object.entries(after)) {
    if (before[key] !== value) changes[key] = value;
  }
  return changes;
}

const managerOf = (key: string) => key.split("/")[0];

/** The scripts a system runs instead of the standard ones while they are chosen. Nothing is saved from here. */
export function useScriptOverridesDraft(saved: Record<string, string> | null | undefined) {
  // Kept as they were when the editing began, to tell what was changed since.
  const [initial] = useState(() => saved ?? {});
  const [overrides, setOverrides] = useState(initial);
  // Managers not detected whose script choices were all set back to Standard here.
  const [clearedManagers, setClearedManagers] = useState<Set<string>>(() => new Set());

  return {
    overrides,
    changes: getScriptOverrideChanges(initial, overrides),
    /** The saved overrides still shown, so a choice set back to Standard keeps its field. */
    shown: Object.fromEntries(Object.entries(initial).filter(([key]) => !clearedManagers.has(managerOf(key)))),

    setOverride: (operation: ScriptOperation, pkgManager: string | null, scriptId: string) => {
      const key = buildOperationKey(operation, pkgManager);
      setOverrides((prev) => {
        const next = { ...prev };
        if (scriptId) next[key] = scriptId;
        else delete next[key];
        return next;
      });
    },

    setCustomActionEnabled: (script: ScriptDefinition, enabled: boolean) => {
      setOverrides((prev) => withCustomActionEnabled(prev, script, enabled));
    },

    /** Sets every script choice of a manager that is not detected back to Standard. */
    clearManager: (manager: string) => {
      setClearedManagers((prev) => new Set(prev).add(manager));
      setOverrides((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => managerOf(key) !== manager)));
    },
  };
}

export type ScriptOverridesDraft = ReturnType<typeof useScriptOverridesDraft>;
