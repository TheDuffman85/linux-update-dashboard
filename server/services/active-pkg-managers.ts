import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { customPackageManagers, systems } from "../db/schema";

/** The package managers that are turned off for all systems, on the Scripts page. */
export function listGloballyDisabledPkgManagers(): string[] {
  try {
    return getDb()
      .select({ name: customPackageManagers.name })
      .from(customPackageManagers)
      .where(eq(customPackageManagers.enabled, false))
      .all()
      .map((row) => row.name);
  } catch (error) {
    // Without a database the built-in managers are all on, as in listPackageManagerDefinitions.
    if (error instanceof Error && error.message === "Database not initialized") return [];
    throw error;
  }
}

function parseManagers(value: string | null | undefined): string[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : null;
  } catch {
    return null;
  }
}

/**
 * A system without the package managers that are turned off for all systems, as if they had
 * not been found on it. The stored list keeps them until the next detection.
 */
export function withoutGloballyDisabledPkgManagers<T extends {
  detectedPkgManagers?: string | null;
  pkgManager?: string | null;
}>(system: T): T {
  const disabled = listGloballyDisabledPkgManagers();
  if (disabled.length === 0) return system;
  const detected = parseManagers(system.detectedPkgManagers)?.filter((name) => !disabled.includes(name));
  return {
    ...system,
    ...(detected ? { detectedPkgManagers: JSON.stringify(detected) } : {}),
    ...(system.pkgManager && disabled.includes(system.pkgManager) ? { pkgManager: detected?.[0] ?? null } : {}),
  };
}

/** How often each package manager was turned off on a system, by name. */
export type TurnOffCounts = Record<string, number>;

function parseTurnOffCounts(value: string | null): TurnOffCounts {
  return value ? JSON.parse(value) as TurnOffCounts : {};
}

/** Counts that package managers were turned off, for one system or for all. */
export function recordPkgManagerTurnOffs(names: readonly string[], systemId?: number): void {
  if (names.length === 0) return;
  const rows = getDb().select({ id: systems.id, counts: systems.pkgManagerTurnOffs }).from(systems)
    .where(systemId === undefined ? undefined : eq(systems.id, systemId)).all();
  for (const row of rows) {
    const counts = parseTurnOffCounts(row.counts);
    for (const name of names) counts[name] = (counts[name] ?? 0) + 1;
    getDb().update(systems).set({ pkgManagerTurnOffs: JSON.stringify(counts) }).where(eq(systems.id, row.id)).run();
  }
}

export interface PkgManagerTurnOffWatch {
  /** The counts when the operation started, stored to go on after a dashboard restart. */
  counts: TurnOffCounts;
  /** Whether the manager is off, or was at any time since then. */
  wasTurnedOff(name: string): boolean;
}

/**
 * Tells an operation which package managers were turned off since it started. One that is on
 * again by now counts too: turning it off stopped its work and discarded its results.
 * Operations ask before each command, as that can change while they wait or run.
 */
export function watchPkgManagerTurnOffs(systemId: number, since?: TurnOffCounts): PkgManagerTurnOffWatch {
  const read = () => {
    const row = getDb().select({ counts: systems.pkgManagerTurnOffs }).from(systems).where(eq(systems.id, systemId)).get();
    return row && parseTurnOffCounts(row.counts);
  };
  const counts = since ?? read() ?? {};
  return {
    counts,
    wasTurnedOff(name) {
      if (isPkgManagerTurnedOff(systemId, name)) return true;
      const current = read();
      return !!current && (current[name] ?? 0) !== (counts[name] ?? 0);
    },
  };
}

/** Whether a package manager is turned off right now, for this system or for all systems. */
export function isPkgManagerTurnedOff(systemId: number, name: string): boolean {
  const system = getDb().select({ disabled: systems.disabledPkgManagers }).from(systems)
    .where(eq(systems.id, systemId)).get();
  return !!parseManagers(system?.disabled)?.includes(name) || listGloballyDisabledPkgManagers().includes(name);
}

/** The package managers found on a system that are not turned off, for it or for all systems. */
export function getActivePkgManagers(system: {
  detectedPkgManagers: string | null;
  disabledPkgManagers: string | null;
  pkgManager: string | null;
}): string[] {
  const { detectedPkgManagers, pkgManager } = withoutGloballyDisabledPkgManagers(system);
  const detected: string[] = detectedPkgManagers
    ? JSON.parse(detectedPkgManagers)
    : pkgManager
      ? [pkgManager]
      : [];
  const disabled: string[] = system.disabledPkgManagers
    ? JSON.parse(system.disabledPkgManagers)
    : [];
  return detected.filter((m) => !disabled.includes(m));
}
