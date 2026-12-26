import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../db";
import { updateCache, settings, systems } from "../db/schema";
import { getActivePkgManagers } from "./active-pkg-managers";
import { resolveScript } from "./script-service";

function getSetting(key: string): string | undefined {
  const db = getDb();
  const row = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key))
    .get();
  return row?.value;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value || "", 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function getCacheDurationHours(): number {
  return parseNonNegativeInt(getSetting("cache_duration_hours"), 12);
}

export function getCheckIntervalMinutes(): number {
  return parseNonNegativeInt(getSetting("check_interval_minutes"), 15);
}

export function getCachedUpdates(systemId: number) {
  const db = getDb();
  return db
    .select()
    .from(updateCache)
    .where(eq(updateCache.systemId, systemId))
    .orderBy(updateCache.packageName)
    .all();
}

/** The last check of one package manager on a system. */
export interface PkgManagerCheck {
  /** When it finished, also when it failed. */
  checkedAt: string;
  /** What failed or warned, if anything did. */
  error?: string;
}

export type PkgManagerChecks = Record<string, PkgManagerCheck>;

/** A package manager without an entry was not checked. */
function parsePkgManagerChecks(value: string | null | undefined): PkgManagerChecks {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as PkgManagerChecks)
      .filter(([, check]) => typeof check?.checkedAt === "string"));
  } catch {
    return {};
  }
}

/** The last check of each package manager, by system. */
export function getPkgManagerChecksBySystem(systemIds: number[]): Map<number, PkgManagerChecks> {
  const rows = getDb()
    .select({ id: systems.id, checks: systems.pkgManagerChecks })
    .from(systems)
    .where(inArray(systems.id, systemIds))
    .all();
  return new Map(rows.map((row) => [row.id, parsePkgManagerChecks(row.checks)]));
}

export function getPkgManagerChecks(systemId: number): PkgManagerChecks {
  return getPkgManagerChecksBySystem([systemId]).get(systemId) ?? {};
}

function setPkgManagerChecks(systemId: number, checks: PkgManagerChecks): void {
  getDb()
    .update(systems)
    .set({ pkgManagerChecks: Object.keys(checks).length > 0 ? JSON.stringify(checks) : null })
    .where(eq(systems.id, systemId))
    .run();
}

/**
 * Makes room for the results of a check and records it. What a check limited to some package
 * managers leaves out stays: `kept` has those managers and the IDs of their cached updates.
 */
export function startCheckResults(
  systemId: number,
  checks: PkgManagerChecks,
  kept: { pkgManagers: string[]; updateIds: number[] },
): void {
  getDb()
    .delete(updateCache)
    .where(and(
      eq(updateCache.systemId, systemId),
      sql`${updateCache.id} NOT IN (SELECT value FROM json_each(${JSON.stringify(kept.updateIds)}))`,
    ))
    .run();
  const before = Object.entries(getPkgManagerChecks(systemId))
    .filter(([pkgManager]) => kept.pkgManagers.includes(pkgManager));
  setPkgManagerChecks(systemId, { ...Object.fromEntries(before), ...checks });
}

/** When the active package managers were last checked, with null for those that were not. */
function getActiveChecks(systemId: number): { lastSeenAt: string | null; checkedAt: Map<string, string | null> } {
  const system = getDb().select().from(systems).where(eq(systems.id, systemId)).get();
  if (!system) return { lastSeenAt: null, checkedAt: new Map() };
  const checks = parsePkgManagerChecks(system.pkgManagerChecks);
  return {
    lastSeenAt: system.lastSeenAt,
    checkedAt: new Map(getActivePkgManagers(system).map((name) => [name, checks[name]?.checkedAt ?? null])),
  };
}

/** When each active package manager was last checked, for the clients. Null for those that never were. */
export function getPkgManagerCheckedAt(systemId: number): Record<string, string | null> {
  const { checkedAt } = getActiveChecks(systemId);
  return Object.fromEntries(Array.from(checkedAt, ([name, value]) => [name, value?.slice(0, 19) ?? null]));
}

/** The age of the cached updates: when the package manager that waits the longest was checked. */
export function getCacheTimestamp(systemId: number): string | null {
  const { lastSeenAt, checkedAt } = getActiveChecks(systemId);
  if (checkedAt.size === 0) return lastSeenAt;
  const known = Array.from(checkedAt.values()).filter((value) => value !== null).toSorted();
  return known[0]?.slice(0, 19) ?? null;
}

/**
 * Whether a system is due for a check, for the dashboard and for schedules. One package manager
 * whose results are too old or missing is enough. With `pkgManagers`, only those count.
 */
export function areResultsStale(systemId: number, cacheHours: number, pkgManagers?: string[]): boolean {
  if (cacheHours === 0) return true;
  const threshold = Date.now() - cacheHours * 60 * 60 * 1000;
  const isStale = (value: string | null) => !value || !(new Date(`${value}Z`).getTime() >= threshold);
  const { lastSeenAt, checkedAt } = getActiveChecks(systemId);
  const covered = Array.from(checkedAt)
    .filter(([name]) => !pkgManagers || pkgManagers.includes(name))
    // One without an update check stays unchecked however often the system is checked.
    .filter(([name, value]) => value !== null || !!resolveScript(systemId, "check_updates", name)?.steps.length);
  // Nothing to check updates with, so only the connection to it counts.
  if (covered.length === 0) return isStale(lastSeenAt);
  return covered.some(([, value]) => isStale(value));
}

export function isCacheStale(systemId: number): boolean {
  return areResultsStale(systemId, getCacheDurationHours());
}

export function getCacheAge(systemId: number): string | null {
  const lastCached = getCacheTimestamp(systemId);
  if (!lastCached) return null;

  try {
    const cachedDate = new Date(lastCached + "Z");
    const diffMs = Date.now() - cachedDate.getTime();
    const minutes = Math.floor(diffMs / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  } catch {
    return null;
  }
}

/** Discards the cached updates of a system for which `isKept` is not true. The rest stay checked. */
export function invalidateCache(systemId: number, isKept: (pkgManager: string) => boolean = () => false): void {
  const updates = getCachedUpdates(systemId).filter((update) => isKept(update.pkgManager));
  startCheckResults(systemId, {}, {
    pkgManagers: Object.keys(getPkgManagerChecks(systemId)).filter(isKept),
    updateIds: updates.map((update) => update.id),
  });
}

export function getAllSystemIds(): number[] {
  const db = getDb();
  return db
    .select({ id: systems.id })
    .from(systems)
    .all()
    .map((r) => r.id);
}

export function getStaleSystemIds(): number[] {
  return getAllSystemIds().filter(isCacheStale);
}
