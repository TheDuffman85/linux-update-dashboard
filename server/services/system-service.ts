import { containerConfig, isContainerEngine } from "../../shared/containers";
import { createHash } from "crypto";
import { and, asc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { getDb, isSystemConnectionUniqueConstraintError } from "../db";
import { dashboardGroups, settings, systems, upgradeBatchItems, upgradeBatches } from "../db/schema";
import { disabledOsLifecycle, resolveOsLifecycle } from "../distro-lifecycle";
import { getEncryptor } from "../security";
import { logger } from "../logger";
import { resolveSystemCredential } from "./credential-service";
import { forgetSystemSecrets, rememberSystemSecret } from "./secret-registry";
import { MIN_REDACTED_SECRET_LENGTH } from "../ssh/secret-input";
import { sanitizeAndMask } from "../utils/sanitize";
import { OperationCancelledError } from "./active-operation-store";
import { getActivePkgManagers, recordPkgManagerTurnOffs } from "./active-pkg-managers";
import { resolvePackageManagerIssuesForManager } from "./package-manager-issue-service";
import * as cacheService from "./cache-service";
import * as hiddenUpdateService from "./hidden-update-service";
import * as installedPackageService from "./installed-package-service";
import { getManagersClaimedFrom } from "./package-ownership";
import { copySystemCustomLinks } from "./custom-link-service";
import type { ApprovedHostKeyInput } from "./system-connection-validation";
import type { SSHConnectionManager } from "../ssh/connection";
import type { Client } from "ssh2";
import type { PackageManagerConfigs, PackageManagerSecretRefs } from "../package-manager-configs";
import {
  getAptAutoHideKeptBackUpdates,
  parsePackageManagerConfigs,
  parsePackageManagerSecretRefs,
  serializePackageManagerConfigs,
  serializePackageManagerSecretRefs,
} from "../package-manager-configs";
import {
  detectPackageManagersWithScripts,
  detectionState,
  currentDetectionRevision,
  listPackageManagerDefinitions,
  markPackageManagerDetectionStale,
  parseSystemInfoWithScript,
  removeSystemOverridesForPackageManagers,
  activityTimestamp,
  resolveRuntimeSteps,
  resolveScript,
  storePackageManagerEnabled,
  type CustomPackageManagerDefinition,
  type ReportedStep,
  type StepReporter,
} from "./script-service";
import { getDistroEolWarningDays, isDistroEolDetectionEnabled } from "./settings-service";
import {
  countServicesNeedingRestart,
  parseServiceRestartInfo,
  parseServiceRestartSkipPatterns,
  resolveServiceSkipPatterns,
  type ServiceRestartInfo,
  type ServiceRestartScanProblem,
} from "../../shared/service-restart";
import {
  type DashboardGroupColor,
  isDashboardGroupColor,
  normalizeDashboardGroupColor,
} from "../../shared/dashboard-group-colors";
import {
  NEEDRESTART_SCAN_LABEL,
  SERVICE_RESTART_SCAN_LABEL,
  type NeedrestartScan,
  mergeNeedrestartScan,
  parseNeedrestartScan,
  parseServiceRestartScan,
} from "../ssh/system-info";

export { getActivePkgManagers, parseServiceRestartInfo, parseServiceRestartSkipPatterns };

export const MAX_PROXY_JUMP_DEPTH = 10;
const DASHBOARD_UNGROUPED_SORT_ORDER_KEY = "dashboard_ungrouped_sort_order";
const DASHBOARD_UNGROUPED_UPDATE_PRIORITY_KEY = "dashboard_ungrouped_update_priority";
const DEFAULT_UNGROUPED_DASHBOARD_SORT_ORDER = 1_000_000;

export class DuplicateSystemConnectionError extends Error {
  constructor() {
    super(
      "A system with the same hostname, port, username, and ProxyJump host already exists. Change one of those fields before saving."
    );
    this.name = "DuplicateSystemConnectionError";
  }
}

export class InvalidProxyJumpConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidProxyJumpConfigurationError";
  }
}

/** The system is still needed by an upgrade or by a group's unfinished post-upgrade script. */
export class SystemInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemInUseError";
  }
}

export class ProxyJumpDependencyError extends Error {
  dependents: Array<{ id: number; name: string }>;

  constructor(dependents: Array<{ id: number; name: string }>) {
    const names = dependents.map((system) => system.name).join(", ");
    super(
      `This system is used as a ProxyJump host by: ${names}. Remove those references before deleting it.`
    );
    this.name = "ProxyJumpDependencyError";
    this.dependents = dependents;
  }
}

export class RebootDismissalSnapshotRequiredError extends Error {
  constructor() {
    super("Run a system check before dismissing this reboot warning.");
    this.name = "RebootDismissalSnapshotRequiredError";
  }
}

function clearRootUserBannerDismissal(values: Record<string, unknown>): void {
  values.rootUserBannerDismissed = 0;
  values.rootUserBannerDismissedHostKeyFingerprintSha256 = null;
}

function normalizeStringList(value: string[] | string | null | undefined): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string" && value.length > 0
      ? (() => {
          try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })()
      : [];

  return Array.from(new Set(raw.filter((entry): entry is string => typeof entry === "string"))).sort();
}

function normalizeStringListPreservingOrder(value: string[] | string | null | undefined): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string" && value.length > 0
      ? (() => {
          try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })()
      : [];

  return Array.from(new Set(raw.filter((entry): entry is string => typeof entry === "string")));
}

export function deriveHostKeyStatus(system: {
  hostKeyVerificationEnabled?: number | null;
  trustedHostKey?: string | null;
}): "verified" | "verification_disabled" | "needs_approval" {
  if (system.hostKeyVerificationEnabled === 0) {
    return "verification_disabled";
  }
  return system.trustedHostKey ? "verified" : "needs_approval";
}

export function deriveConnectionHostKeyStatus(system: {
  id?: number;
  hostKeyVerificationEnabled?: number | null;
  trustedHostKey?: string | null;
  proxyJumpSystemId?: number | null;
}): "verified" | "verification_disabled" | "needs_approval" {
  const ownStatus = deriveHostKeyStatus(system);
  if (ownStatus === "needs_approval") {
    return ownStatus;
  }

  let hasVerificationDisabled = ownStatus === "verification_disabled";
  const seen = new Set<number>();
  if (typeof system.id === "number") {
    seen.add(system.id);
  }

  let currentProxyJumpId = system.proxyJumpSystemId ?? null;
  let depth = 0;

  while (currentProxyJumpId) {
    if (seen.has(currentProxyJumpId) || depth >= MAX_PROXY_JUMP_DEPTH) {
      break;
    }
    seen.add(currentProxyJumpId);
    depth++;

    const hop = getSystem(currentProxyJumpId);
    if (!hop) break;

    const hopStatus = deriveHostKeyStatus(hop);
    if (hopStatus === "needs_approval") {
      return hopStatus;
    }
    if (hopStatus === "verification_disabled") {
      hasVerificationDisabled = true;
    }

    currentProxyJumpId = hop.proxyJumpSystemId ?? null;
  }

  return hasVerificationDisabled ? "verification_disabled" : "verified";
}

export function assertSystemConnectionIsUnique(data: {
  hostname: string;
  port: number;
  username: string;
  proxyJumpSystemId?: number | null;
  excludeSystemId?: number;
}): void {
  const db = getDb();
  const baseConditions = [
    eq(systems.hostname, data.hostname),
    eq(systems.port, data.port),
    eq(systems.username, data.username),
    sql`coalesce(${systems.proxyJumpSystemId}, 0) = ${data.proxyJumpSystemId ?? 0}`,
  ];
  const whereClause = data.excludeSystemId
    ? and(...baseConditions, ne(systems.id, data.excludeSystemId))
    : and(...baseConditions);
  const existing = db
    .select({ id: systems.id })
    .from(systems)
    .where(whereClause)
    .get();

  if (existing) {
    throw new DuplicateSystemConnectionError();
  }
}

/**
 * Sorts systems the way the dashboard shows them: by section (the groups and
 * the Ungrouped section in their display order), then by position in it.
 */
export function sortSystemsInDashboardOrder<
  T extends { id: number; name: string; dashboardGroupId: number | null; dashboardOrder: number },
>(items: T[]): T[] {
  const groups = listDashboardGroups();
  const ungroupedSortOrder = getUngroupedDashboardGroupSortOrder();
  // Ungrouped goes after the groups that share its sort order, as the dashboard draws it.
  const sectionRank = new Map<number | null, [number, number]>(
    groups.map((group, index) => [group.id, [group.sortOrder, index]]),
  );
  const rankOf = (system: T): [number, number] =>
    (system.dashboardGroupId !== null ? sectionRank.get(system.dashboardGroupId) : undefined) ??
    [ungroupedSortOrder, groups.length];
  return [...items].sort((a, b) => {
    const [orderA, indexA] = rankOf(a);
    const [orderB, indexB] = rankOf(b);
    return (
      orderA - orderB ||
      indexA - indexB ||
      a.dashboardOrder - b.dashboardOrder ||
      a.name.localeCompare(b.name) ||
      a.id - b.id
    );
  });
}

export function listSystems() {
  const db = getDb();
  return sortSystemsInDashboardOrder(db.select().from(systems).all());
}

export function listVisibleSystems() {
  const db = getDb();
  return sortSystemsInDashboardOrder(
    db.select().from(systems).where(eq(systems.hidden, 0)).all(),
  );
}

export function listDashboardGroups() {
  return getDb()
    .select()
    .from(dashboardGroups)
    .orderBy(asc(dashboardGroups.sortOrder), asc(dashboardGroups.name), asc(dashboardGroups.id))
    .all()
    .map((group) => ({
      ...group,
      postUpgradePendingSystems: group.postUpgradePendingAt
        ? parsePendingSystems(group.postUpgradePendingSystems).map((entry) => entry.name)
        : [],
      upgradeUnknownSystems: parseUpgradeUnknownSystems(group.upgradeUnknownSystems)
        .map((entry) => ({ ...entry, key: upgradeUnknownKey(entry) })),
    }));
}

export function createDashboardGroup(name: string): number {
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName.length > 100) {
    throw new Error("Group name is required (max 100 chars)");
  }
  const db = getDb();
  const inserted = db.transaction((tx) => {
    const groups = tx
      .select()
      .from(dashboardGroups)
      .orderBy(asc(dashboardGroups.sortOrder), asc(dashboardGroups.name), asc(dashboardGroups.id))
      .all();
    const storedUngroupedSortOrder = getStoredUngroupedDashboardGroupSortOrder();
    const ungroupedUpdatePriority = getUngroupedDashboardGroupUpdatePriority();
    const nextUpdatePriority = groups.length === 0
      ? 1
      : Math.min(99, Math.max(...groups.map((group) => group.updatePriority)) + 1);
    const ungroupedIndex = Math.max(
      0,
      Math.min(
        groups.length,
        storedUngroupedSortOrder === null
          ? groups.length
          : groups.filter((group) => group.sortOrder < storedUngroupedSortOrder).length,
      ),
    );
    const now = new Date().toISOString().replace("T", " ").slice(0, 19);
    groups.forEach((group, index) => {
      // Prepend the new group while preserving the existing relative order,
      // including the position of the implicit Ungrouped section.
      const sortOrder = index < ungroupedIndex ? index + 1 : index + 2;
      tx.update(dashboardGroups)
        .set({ sortOrder, updatedAt: now })
        .where(eq(dashboardGroups.id, group.id))
        .run();
    });
    tx.insert(settings)
      .values({
        key: DASHBOARD_UNGROUPED_SORT_ORDER_KEY,
        value: String(ungroupedIndex + 1),
        description: "Sort position of the implicit Ungrouped dashboard group",
      })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value: String(ungroupedIndex + 1), updatedAt: now },
      })
      .run();
    if (groups.length === 0 && ungroupedUpdatePriority <= nextUpdatePriority) {
      tx.insert(settings)
        .values({
          key: DASHBOARD_UNGROUPED_UPDATE_PRIORITY_KEY,
          value: String(nextUpdatePriority + 1),
          description: "Update priority of the implicit Ungrouped dashboard group",
        })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: String(nextUpdatePriority + 1), updatedAt: now },
        })
        .run();
    }
    return tx
      .insert(dashboardGroups)
      .values({ name: trimmedName, sortOrder: 0, updatePriority: nextUpdatePriority })
      .returning({ id: dashboardGroups.id })
      .get();
  });
  return inserted.id;
}

export class DashboardGroupInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DashboardGroupInUseError";
  }
}

/**
 * Renames a group and, when `color` is given, sets its color (null clears it).
 * Leaving `color` out keeps the current one.
 */
export function updateDashboardGroup(
  groupId: number,
  name: string,
  color?: DashboardGroupColor | null,
): void {
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName.length > 100) {
    throw new Error("Group name is required (max 100 chars)");
  }
  if (color !== undefined && color !== null && !isDashboardGroupColor(color)) {
    throw new Error("Unknown group color");
  }
  const db = getDb();
  const current = db
    .select({ name: dashboardGroups.name, postUpgradePendingAt: dashboardGroups.postUpgradePendingAt })
    .from(dashboardGroups)
    .where(eq(dashboardGroups.id, groupId))
    .get();
  if (!current) throw new Error("Dashboard group not found");
  if (current.name !== trimmedName) {
    // The group's scripts get its name, so the post-upgrade script and its retries
    // must see the one the pre-upgrade script took the group down under.
    const active = db
      .select({ id: upgradeBatchItems.id })
      .from(upgradeBatchItems)
      .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
      .where(
        and(
          eq(upgradeBatchItems.groupId, groupId),
          sql`${upgradeBatches.status} IN ('queued', 'running')`,
          sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
        ),
      )
      .get();
    if (active) {
      throw new DashboardGroupInUseError("The group cannot be renamed while an upgrade of it is queued or running");
    }
    if (current.postUpgradePendingAt) {
      throw new DashboardGroupInUseError(
        "The group cannot be renamed while its post-upgrade script has not finished. Run it or dismiss the warning first.",
      );
    }
  }
  const result = db
    .update(dashboardGroups)
    .set({
      name: trimmedName,
      ...(color !== undefined ? { color: color === null ? null : normalizeDashboardGroupColor(color) } : {}),
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(dashboardGroups.id, groupId))
    .run();
  if (result.changes === 0) throw new Error("Dashboard group not found");
}

/**
 * Where a group script runs: once on `systemId`, or with `allSystems` on each of the
 * group's systems that a batch upgrades.
 */
export type DashboardGroupScriptTarget =
  | { scriptId: string; systemId: number; allSystems?: false }
  | { scriptId: string; allSystems: true; systemId?: undefined };

type GroupScriptColumns = Pick<
  typeof dashboardGroups.$inferSelect,
  | "preUpgradeScriptId"
  | "preUpgradeSystemId"
  | "preUpgradeAllSystems"
  | "postUpgradeScriptId"
  | "postUpgradeSystemId"
  | "postUpgradeAllSystems"
>;

/**
 * The group's pre- or post-upgrade script, or null when it has none. A script whose
 * system was deleted has none either, since that clears `systemId`.
 */
export function getDashboardGroupScript(
  group: GroupScriptColumns,
  phase: "pre" | "post",
): DashboardGroupScriptTarget | null {
  const scriptId = phase === "pre" ? group.preUpgradeScriptId : group.postUpgradeScriptId;
  const systemId = phase === "pre" ? group.preUpgradeSystemId : group.postUpgradeSystemId;
  const allSystems = (phase === "pre" ? group.preUpgradeAllSystems : group.postUpgradeAllSystems) === 1;
  if (!scriptId) return null;
  if (allSystems) return { scriptId, allSystems: true };
  return systemId ? { scriptId, systemId } : null;
}

/** Stores a group's scripts. Callers validate them first, see group-script-service. */
export function storeDashboardGroupScripts(
  groupId: number,
  input: {
    preUpgrade: DashboardGroupScriptTarget | null;
    postUpgrade: DashboardGroupScriptTarget | null;
  },
): void {
  const result = getDb()
    .update(dashboardGroups)
    .set({
      preUpgradeScriptId: input.preUpgrade?.scriptId ?? null,
      preUpgradeSystemId: input.preUpgrade?.allSystems ? null : input.preUpgrade?.systemId ?? null,
      preUpgradeAllSystems: input.preUpgrade?.allSystems ? 1 : 0,
      postUpgradeScriptId: input.postUpgrade?.scriptId ?? null,
      postUpgradeSystemId: input.postUpgrade?.allSystems ? null : input.postUpgrade?.systemId ?? null,
      postUpgradeAllSystems: input.postUpgrade?.allSystems ? 1 : 0,
      // Without a post-upgrade script there is nothing left to run.
      ...(input.postUpgrade
        ? {}
        : { postUpgradePendingAt: null, postUpgradePendingSystems: null, upgradeUnknownSystems: null }),
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(dashboardGroups.id, groupId))
    .run();
  if (result.changes === 0) throw new Error("Dashboard group not found");
}

export function getDashboardGroup(groupId: number) {
  return getDb().select().from(dashboardGroups).where(eq(dashboardGroups.id, groupId)).get() ?? null;
}

/**
 * A system whose batch still needs the group's post-upgrade script. Systems can share
 * a name, so it is matched by ID; the name is what the script is given.
 */
export interface PostUpgradePendingSystem {
  systemId: number;
  name: string;
}

function parsePendingSystems(value: string | null | undefined): PostUpgradePendingSystem[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): PostUpgradePendingSystem[] => {
      const raw = entry as { systemId?: unknown; name?: unknown };
      if (typeof entry === "object" && entry !== null && typeof raw.systemId === "number") {
        return [{ systemId: raw.systemId, name: typeof raw.name === "string" ? raw.name : `#${raw.systemId}` }];
      }
      // An entry without an ID matches no system, so only a full clear removes it.
      return typeof entry === "string" ? [{ systemId: 0, name: entry }] : [];
    });
  } catch {
    return [];
  }
}

function pendingSystemKey(entry: PostUpgradePendingSystem): string {
  return `${entry.systemId}:${entry.name}`;
}

/** The systems whose batches still need the group's post-upgrade script. */
export function getDashboardGroupPostUpgradePendingSystems(groupId: number): PostUpgradePendingSystem[] {
  const row = getDb()
    .select({ systems: dashboardGroups.postUpgradePendingSystems })
    .from(dashboardGroups)
    .where(eq(dashboardGroups.id, groupId))
    .get();
  return parsePendingSystems(row?.systems);
}

/**
 * Work on a group's systems that the dashboard lost track of, so it may still be
 * running: a member's upgrade, or a group script on the system it runs on.
 */
export interface UpgradeUnknownSystem {
  systemId: number;
  name: string;
  kind: "upgrade" | "script";
  /**
   * The batch item whose run was lost. A retry that is lost on the same system is
   * a new entry, so a confirmation of the earlier one does not cover it.
   */
  itemId?: number;
}

/** Identifies an entry, so the operator can confirm exactly the entries they checked. */
export function upgradeUnknownKey(entry: UpgradeUnknownSystem): string {
  const base = entry.systemId > 0 ? `${entry.kind}:${entry.systemId}` : `${entry.kind}:name:${entry.name}`;
  return entry.itemId !== undefined ? `${base}:item:${entry.itemId}` : base;
}

function parseUpgradeUnknownSystems(value: string | null | undefined): UpgradeUnknownSystem[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    // An entry that cannot be read still holds the group, under a placeholder.
    return parsed.map((entry): UpgradeUnknownSystem => {
      const raw = entry as { systemId?: unknown; name?: unknown; kind?: unknown; itemId?: unknown };
      return typeof entry === "object" && entry !== null && typeof raw.systemId === "number"
        ? {
            systemId: raw.systemId,
            name: typeof raw.name === "string" ? raw.name : `#${raw.systemId}`,
            kind: raw.kind === "script" ? "script" : "upgrade",
            ...(typeof raw.itemId === "number" ? { itemId: raw.itemId } : {}),
          }
        : { systemId: 0, name: typeof entry === "string" ? entry : "unknown system", kind: "upgrade" };
    });
  } catch {
    return [];
  }
}

/**
 * Work on the group that may still be running. While there is any, batches that run
 * the group's scripts leave the group alone, and its post-upgrade script does not run.
 */
export function getDashboardGroupUpgradeUnknownSystems(groupId: number): UpgradeUnknownSystem[] {
  const row = getDb()
    .select({ systems: dashboardGroups.upgradeUnknownSystems })
    .from(dashboardGroups)
    .where(eq(dashboardGroups.id, groupId))
    .get();
  return parseUpgradeUnknownSystems(row?.systems);
}

/** Adds systems whose upgrade may still be running. Only a full clear of the pending warning removes them. */
export function addDashboardGroupUpgradeUnknownSystems(groupId: number, added: UpgradeUnknownSystem[]): void {
  const merged = new Map<string, UpgradeUnknownSystem>();
  for (const entry of [...getDashboardGroupUpgradeUnknownSystems(groupId), ...added]) {
    merged.set(upgradeUnknownKey(entry), entry);
  }
  getDb()
    .update(dashboardGroups)
    .set({ upgradeUnknownSystems: merged.size > 0 ? JSON.stringify(Array.from(merged.values())) : null })
    .where(eq(dashboardGroups.id, groupId))
    .run();
}

/**
 * Marks that the group's post-upgrade script still has to run for `pendingSystems`,
 * so it stays visible across restarts. Clearing with systems only removes those, by
 * ID, and keeps the warning while others remain. Clearing without systems, after the
 * script ran from the dashboard or the warning was dismissed, removes all of it,
 * including the systems whose upgrade may still be running.
 */
export function setDashboardGroupPostUpgradePending(
  groupId: number,
  pending: boolean,
  pendingSystems?: PostUpgradePendingSystem[],
): void {
  const db = getDb();
  const current = db
    .select({ at: dashboardGroups.postUpgradePendingAt, systems: dashboardGroups.postUpgradePendingSystems })
    .from(dashboardGroups)
    .where(eq(dashboardGroups.id, groupId))
    .get();
  if (!current) return;
  const stored = parsePendingSystems(current.systems);
  let remaining: PostUpgradePendingSystem[];
  if (pending) {
    // Keyed by ID and name: a system renamed between batches keeps both names,
    // since each pre-upgrade script took it out of service under the name it got.
    const merged = new Map<string, PostUpgradePendingSystem>();
    for (const entry of [...stored, ...(pendingSystems ?? [])]) {
      merged.set(pendingSystemKey(entry), entry);
    }
    remaining = Array.from(merged.values());
  } else if (pendingSystems && current.at) {
    // A script that passed brought back only the names it got.
    const covered = new Set(pendingSystems.map(pendingSystemKey));
    remaining = stored.filter((entry) => entry.systemId <= 0 || !covered.has(pendingSystemKey(entry)));
  } else {
    remaining = [];
  }
  const stillPending = pending || remaining.length > 0;
  db.update(dashboardGroups)
    .set({
      postUpgradePendingAt: stillPending
        ? (pending ? new Date().toISOString().replace("T", " ").slice(0, 19) : current.at)
        : null,
      postUpgradePendingSystems: stillPending && remaining.length > 0 ? JSON.stringify(remaining) : null,
      ...(!pending && !pendingSystems ? { upgradeUnknownSystems: null } : {}),
    })
    .where(eq(dashboardGroups.id, groupId))
    .run();
}

export function deleteDashboardGroup(groupId: number): void {
  const db = getDb();
  const existing = db
    .select({ id: dashboardGroups.id })
    .from(dashboardGroups)
    .where(eq(dashboardGroups.id, groupId))
    .get();
  if (!existing) throw new Error("Dashboard group not found");
  // Queued items would lose their group and be taken for Ungrouped systems, so
  // its scripts would reach systems that never belonged to it.
  const active = db
    .select({ id: upgradeBatchItems.id })
    .from(upgradeBatchItems)
    .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
    .where(
      and(
        eq(upgradeBatchItems.groupId, groupId),
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
        sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
      ),
    )
    .get();
  if (active) throw new Error("The group cannot be deleted while an upgrade of it is queued or running");

  const members = db
    .select({ id: systems.id })
    .from(systems)
    .where(eq(systems.dashboardGroupId, groupId))
    .orderBy(asc(systems.dashboardOrder), asc(systems.name), asc(systems.id))
    .all();
  const ungroupedMax = db
    .select({ value: sql<number>`coalesce(max(${systems.dashboardOrder}), 0)` })
    .from(systems)
    .where(sql`${systems.dashboardGroupId} IS NULL`)
    .get()?.value ?? -1;
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);

  db.transaction((tx) => {
    members.forEach((member, index) => {
      tx.update(systems)
        .set({ dashboardGroupId: null, dashboardOrder: ungroupedMax + index + 1, updatedAt: now })
        .where(eq(systems.id, member.id))
        .run();
    });
    tx.delete(dashboardGroups).where(eq(dashboardGroups.id, groupId)).run();
  });
}

function getStoredUngroupedDashboardGroupSortOrder(): number | null {
  const value = getDb()
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, DASHBOARD_UNGROUPED_SORT_ORDER_KEY))
    .get()?.value;
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) ? parsed : null;
}

export function getUngroupedDashboardGroupSortOrder(): number {
  return getStoredUngroupedDashboardGroupSortOrder() ?? DEFAULT_UNGROUPED_DASHBOARD_SORT_ORDER;
}

export function getUngroupedDashboardGroupUpdatePriority(): number {
  const value = getDb()
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, DASHBOARD_UNGROUPED_UPDATE_PRIORITY_KEY))
    .get()?.value;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 99
    ? parsed
    : Math.min(99, Math.max(1, getUngroupedDashboardGroupSortOrder() + 1));
}

export function updateDashboardGroupPriority(
  groupId: number | null,
  updatePriority: number,
): void {
  if (
    !Number.isSafeInteger(updatePriority) ||
    updatePriority < 0 ||
    updatePriority > 99
  ) {
    throw new Error("Upgrade priority must be an integer from 0 to 99");
  }
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const db = getDb();
  if (groupId === null) {
    db.insert(settings)
      .values({
        key: DASHBOARD_UNGROUPED_UPDATE_PRIORITY_KEY,
        value: String(updatePriority),
        description: "Update priority of the implicit Ungrouped dashboard group",
      })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value: String(updatePriority), updatedAt: now },
      })
      .run();
    return;
  }

  const result = db.update(dashboardGroups)
    .set({ updatePriority, updatedAt: now })
    .where(eq(dashboardGroups.id, groupId))
    .run();
  if (result.changes === 0) throw new Error("Dashboard group not found");
}

export function updateSystemPriority(
  systemId: number,
  updatePriority: number,
): void {
  if (
    !Number.isSafeInteger(updatePriority) ||
    updatePriority < 0 ||
    updatePriority > 99
  ) {
    throw new Error("Upgrade priority must be an integer from 0 to 99");
  }

  const result = getDb()
    .update(systems)
    .set({
      updatePriority,
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
  if (result.changes === 0) throw new Error("System not found");
}

export function reorderDashboardGroups(groupKeys: Array<number | "ungrouped">): void {
  const existingIds = listDashboardGroups().map((group) => group.id);
  const ungroupedCount = groupKeys.filter((key) => key === "ungrouped").length;
  const groupIds = groupKeys.filter((key): key is number => typeof key === "number");
  if (ungroupedCount !== 1) {
    throw new Error("Group order must include Ungrouped exactly once");
  }
  if (groupIds.length !== existingIds.length) {
    throw new Error("Group order must include every saved group exactly once");
  }
  if (new Set(groupIds).size !== groupIds.length) {
    throw new Error("Group order contains duplicate IDs");
  }
  if (!existingIds.every((id) => groupIds.includes(id))) {
    throw new Error("Group order contains unknown IDs");
  }
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const db = getDb();
  db.transaction((tx) => {
    for (const [sortOrder, key] of groupKeys.entries()) {
      if (key === "ungrouped") {
        tx.insert(settings)
          .values({
            key: DASHBOARD_UNGROUPED_SORT_ORDER_KEY,
            value: String(sortOrder),
            description: "Sort position of the implicit Ungrouped dashboard group",
          })
          .onConflictDoUpdate({
            target: settings.key,
            set: { value: String(sortOrder), updatedAt: now },
          })
          .run();
      } else {
        tx.update(dashboardGroups)
          .set({ sortOrder, updatedAt: now })
          .where(eq(dashboardGroups.id, key))
          .run();
      }
    }
  });
}

export function moveSystemsForDashboardGroups(
  items: Array<{ systemId: number; groupId: number | null; dashboardOrder: number }>,
): void {
  if (items.length === 0) throw new Error("At least one system is required");
  const systemIds = items.map((item) => item.systemId);
  if (new Set(systemIds).size !== systemIds.length) {
    throw new Error("System list contains duplicate IDs");
  }
  if (items.some((item) => !Number.isInteger(item.systemId) || item.systemId <= 0)) {
    throw new Error("System IDs must be positive integers");
  }
  if (items.some((item) => item.groupId !== null && (!Number.isInteger(item.groupId) || item.groupId <= 0))) {
    throw new Error("Group IDs must be positive integers or null");
  }
  if (items.some((item) => !Number.isInteger(item.dashboardOrder) || item.dashboardOrder <= 0)) {
    throw new Error("Dashboard order values must be positive integers");
  }

  const db = getDb();
  const existingSystemIds = new Set(
    db.select({ id: systems.id }).from(systems).where(inArray(systems.id, systemIds)).all().map((row) => row.id),
  );
  if (!systemIds.every((id) => existingSystemIds.has(id))) {
    throw new Error("System list contains unknown IDs");
  }
  const groupIds = Array.from(new Set(items.map((item) => item.groupId).filter((id): id is number => id !== null)));
  if (groupIds.length > 0) {
    const existingGroupIds = new Set(
      db.select({ id: dashboardGroups.id }).from(dashboardGroups).where(inArray(dashboardGroups.id, groupIds)).all().map((row) => row.id),
    );
    if (!groupIds.every((id) => existingGroupIds.has(id))) {
      throw new Error("System list contains unknown dashboard group IDs");
    }
  }
  const placementKeys = new Set<string>();
  for (const item of items) {
    const key = `${item.groupId ?? "ungrouped"}:${item.dashboardOrder}`;
    if (placementKeys.has(key)) throw new Error("Dashboard order contains duplicate positions");
    placementKeys.add(key);
  }

  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  db.transaction((tx) => {
    for (const item of items) {
      tx.update(systems)
        .set({ dashboardGroupId: item.groupId, dashboardOrder: item.dashboardOrder, updatedAt: now })
        .where(eq(systems.id, item.systemId))
        .run();
    }
  });
}

export function isSystemVisible(systemId: number): boolean {
  const row = getDb()
    .select({ hidden: systems.hidden })
    .from(systems)
    .where(eq(systems.id, systemId))
    .get();

  return !!row && row.hidden === 0;
}

export function filterVisibleSystemIds(systemIds: number[]): number[] {
  const uniqueIds = Array.from(
    new Set(systemIds.filter((systemId) => Number.isInteger(systemId) && systemId > 0)),
  );
  if (uniqueIds.length === 0) return [];

  return getDb()
    .select({ id: systems.id })
    .from(systems)
    .where(
      and(
        inArray(systems.id, uniqueIds),
        eq(systems.hidden, 0),
      ),
    )
    .all()
    .map((row) => row.id);
}

export function filterVisibleSystemItems<T extends { systemId: number }>(items: T[]): T[] {
  if (items.length === 0) return [];

  const visibleIds = new Set(filterVisibleSystemIds(items.map((item) => item.systemId)));
  return items.filter((item) => visibleIds.has(item.systemId));
}

export function getSystem(systemId: number) {
  const db = getDb();
  return db
    .select()
    .from(systems)
    .where(eq(systems.id, systemId))
    .get();
}

export const READ_ONLY_SYSTEM_MESSAGE =
  "This system is read-only: updates can be checked, but nothing that changes the system runs on it";

/** Thrown when an action that changes a system is requested for a read-only one. */
export class ReadOnlySystemError extends Error {
  constructor() {
    super(READ_ONLY_SYSTEM_MESSAGE);
    this.name = "ReadOnlySystemError";
  }
}

/** True when the system is read-only; false for a missing system, so callers report that separately. */
export function isSystemReadOnly(systemOrId: number | { readOnly?: number | null } | null | undefined): boolean {
  const system = typeof systemOrId === "number" ? getSystem(systemOrId) : systemOrId;
  return system?.readOnly === 1;
}

export function assertSystemWritable(systemOrId: number | { readOnly?: number | null } | null | undefined): void {
  if (isSystemReadOnly(systemOrId)) throw new ReadOnlySystemError();
}

export function createSystem(data: {
  name: string;
  hostname: string;
  port: number;
  credentialId: number;
  proxyJumpSystemId?: number | null;
  hostKeyVerificationEnabled?: boolean;
  sudoPassword?: string;
  disabledPkgManagers?: string[];
  detectedPkgManagers?: string[];
  /** The detection revision `detectedPkgManagers` was found under. */
  detectionRevision?: string;
  /** Marks the system so its next check detects again, whatever is sent with it. */
  redetectPkgManagers?: boolean;
  pkgManagerConfigs?: PackageManagerConfigs | null;
  pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
  autoHideKeptBackUpdates?: boolean;
  excludeFromUpgradeAll?: boolean;
  hidden?: boolean;
  repositorySourceEditingEnabled?: boolean;
  serviceRestartEnabled?: boolean;
  serviceRestartNeedrestart?: boolean;
  readOnly?: boolean;
  sourceSystemId?: number;
  /** The dashboard group the system goes to the end of; null for Ungrouped. */
  dashboardGroupId?: number | null;
  trustedHostKeyData?: ApprovedHostKeyInput;
}): number {
  const encryptor = getEncryptor();
  const db = getDb();
  data = withoutForeignDetection(data, data);
  const nextSortOrder = getNextSortOrder();
  const source = data.sourceSystemId ? getSystem(data.sourceSystemId) : undefined;
  // A duplicate sits right after its source, in the same dashboard group and with the
  // same upgrade priority there, unless it was given a group of its own.
  const neighbor = data.dashboardGroupId === undefined ? source : undefined;
  const credential = resolveSystemCredential(data.credentialId);
  if (!credential) {
    throw new Error("Selected credential is not valid for system SSH access");
  }
  validateProxyJumpConfiguration(data.proxyJumpSystemId ?? null);
  assertSystemConnectionIsUnique({
    hostname: data.hostname,
    port: data.port,
    username: credential.username,
    proxyJumpSystemId: data.proxyJumpSystemId ?? null,
  });

  const values: Record<string, unknown> = {
    sortOrder: nextSortOrder,
    // Without a neighbor, the system goes to the end of its group or of Ungrouped.
    dashboardGroupId: neighbor ? neighbor.dashboardGroupId : data.dashboardGroupId ?? null,
    dashboardOrder: neighbor ? neighbor.dashboardOrder + 1 : getNextDashboardOrder(),
    ...(neighbor ? { updatePriority: neighbor.updatePriority } : {}),
    name: data.name,
    hostname: data.hostname,
    port: data.port,
    credentialId: data.credentialId,
    proxyJumpSystemId: data.proxyJumpSystemId ?? null,
    authType: credential.authType,
    username: credential.username,
    hostKeyVerificationEnabled: data.hostKeyVerificationEnabled === false ? 0 : 1,
  }
  if (data.sudoPassword) {
    values.encryptedSudoPassword = encryptor.encrypt(data.sudoPassword);
  }

  // Copy sudo password from source system when duplicating unless explicitly overridden
  if (source?.encryptedSudoPassword && !data.sudoPassword) {
    values.encryptedSudoPassword = source.encryptedSudoPassword;
  }

  // Secret assignments are credential references, so duplicates can share them.
  if (source?.pkgManagerSecretRefs && data.pkgManagerSecretRefs === undefined) {
    values.pkgManagerSecretRefs = source.pkgManagerSecretRefs;
  }

  if (data.disabledPkgManagers) {
    values.disabledPkgManagers = JSON.stringify(data.disabledPkgManagers);
  }
  if (data.detectedPkgManagers !== undefined) {
    const detectedPkgManagers = normalizeStringListPreservingOrder(data.detectedPkgManagers);
    values.detectedPkgManagers = JSON.stringify(detectedPkgManagers);
    values.pkgManager = detectedPkgManagers[0] ?? null;
  }
  Object.assign(values, packageManagerDetectionSettings(undefined, data, data));
  if (data.pkgManagerSecretRefs !== undefined) {
    values.pkgManagerSecretRefs = serializePackageManagerSecretRefs(data.pkgManagerSecretRefs, listPackageManagerDefinitions());
  }
  if (data.autoHideKeptBackUpdates !== undefined) {
    values.autoHideKeptBackUpdates = data.autoHideKeptBackUpdates ? 1 : 0;
  }
  if (data.excludeFromUpgradeAll !== undefined) {
    values.excludeFromUpgradeAll = data.excludeFromUpgradeAll ? 1 : 0;
  }
  if (data.hidden !== undefined) {
    values.hidden = data.hidden ? 1 : 0;
  }
  if (data.repositorySourceEditingEnabled !== undefined) {
    values.repositorySourceEditingEnabled = data.repositorySourceEditingEnabled ? 1 : 0;
  }
  if (data.readOnly !== undefined) {
    values.readOnly = data.readOnly ? 1 : 0;
  }
  if (data.serviceRestartEnabled !== undefined) {
    values.serviceRestartEnabled = data.serviceRestartEnabled ? 1 : 0;
  }
  if (data.serviceRestartNeedrestart !== undefined) {
    values.serviceRestartNeedrestart = data.serviceRestartNeedrestart ? 1 : 0;
  }
  if (data.hostKeyVerificationEnabled !== false && data.trustedHostKeyData) {
    values.trustedHostKey = data.trustedHostKeyData.rawKey;
    values.trustedHostKeyAlgorithm = data.trustedHostKeyData.algorithm;
    values.trustedHostKeyFingerprintSha256 = data.trustedHostKeyData.fingerprintSha256;
    values.hostKeyTrustedAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  } else if (
    data.hostKeyVerificationEnabled !== false && source?.trustedHostKey
    && source.hostname === data.hostname && source.port === data.port
  ) {
    // A duplicate at the same address expects the same machine there.
    values.trustedHostKey = source.trustedHostKey;
    values.trustedHostKeyAlgorithm = source.trustedHostKeyAlgorithm;
    values.trustedHostKeyFingerprintSha256 = source.trustedHostKeyFingerprintSha256;
    values.hostKeyTrustedAt = source.hostKeyTrustedAt;
  }

  try {
    return db.transaction((tx) => {
      if (neighbor) {
        // Make room right after the source in its section.
        tx.update(systems)
          .set({
            dashboardOrder: sql`${systems.dashboardOrder} + 1`,
            updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
          })
          .where(
            and(
              neighbor.dashboardGroupId === null
                ? isNull(systems.dashboardGroupId)
                : eq(systems.dashboardGroupId, neighbor.dashboardGroupId),
              gt(systems.dashboardOrder, neighbor.dashboardOrder),
            ),
          )
          .run();
      }
      const id = tx
        .insert(systems)
        .values(values as typeof systems.$inferInsert)
        .returning({ id: systems.id })
        .get().id;
      if (source) copySystemCustomLinks(tx, source.id, id);
      return id;
    });
  } catch (error) {
    if (isSystemConnectionUniqueConstraintError(error)) {
      throw new DuplicateSystemConnectionError();
    }
    throw error;
  }
}

interface ConnectionTargetFields {
  hostname: string;
  port: number;
  username: string;
  proxyJumpSystemId?: number | null;
  trustedHostKeyFingerprintSha256?: string | null;
}

/**
 * Identifies the machine an SSH connection reaches; results from one target
 * never apply to another. The trusted host key is part of it, because a
 * rebuilt or replaced machine at the same address gets a new key.
 */
export function connectionTargetKey(system: ConnectionTargetFields): string {
  return JSON.stringify([
    system.hostname,
    system.port,
    system.username,
    system.proxyJumpSystemId ?? null,
    system.trustedHostKeyFingerprintSha256 ?? null,
  ]);
}

// A dismissed warning about a refused scan belongs to the discarded scan.
const SERVICE_RESTART_CLEARED = {
  serviceRestartInfo: null,
  serviceRestartCount: 0,
  serviceRestartWarningDismissed: null,
} as const;

/**
 * What is known about the old machine once a system points at another one: its
 * service-restart scan, and whether it needs a reboot, which would otherwise offer
 * to reboot the new machine. Only the next successful check finds that out again. It
 * compares with the boot and uptime from the check before, which must not be those of
 * the old machine: the new one would seem to have restarted and need no reboot.
 * needrestart is turned off too: it runs as root, and someone has to confirm that
 * the new host's package is patched before it runs there.
 * The package managers stay listed until the next check detects them again, but are
 * marked as found on the old machine.
 * `syncSystemCredentialUsernames` changes the same columns.
 */
function clearedMachineState() {
  return {
    ...SERVICE_RESTART_CLEARED,
    serviceRestartNeedrestart: 0,
    needsReboot: 0,
    bootId: null,
    uptime: null,
    uptimeSeconds: null,
    lastSeenAt: null,
    pkgManagerChecks: null,
    rebootDismissedBootId: null,
    rebootDismissedUptimeSeconds: null,
    rebootDismissedAt: null,
    pkgManagersFromOldTarget: 1,
    ...detectionState(true),
  };
}

/** Columns that discard the old machine's state when a write changes the SSH target. */
function machineStateResetFor(
  existing: ConnectionTargetFields,
  next: ConnectionTargetFields,
): Partial<ReturnType<typeof clearedMachineState>> {
  return connectionTargetKey(existing) === connectionTargetKey(next) ? {} : clearedMachineState();
}

/** Saves a system. Returns the package managers whose script overrides were dropped with it. */
export function updateSystem(
  systemId: number,
  data: {
    name: string;
    hostname: string;
    port: number;
    credentialId: number;
    proxyJumpSystemId?: number | null;
    hostKeyVerificationEnabled?: boolean;
    sudoPassword?: string;
    disabledPkgManagers?: string[];
    detectedPkgManagers?: string[];
    /** The detection revision `detectedPkgManagers` was found under. */
    detectionRevision?: string;
    /** Marks the system so its next check detects again, whatever is sent with it. */
    redetectPkgManagers?: boolean;
    pkgManagerConfigs?: PackageManagerConfigs | null;
    pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
    /** Managers whose settings, secret assignments, disabled mark and script overrides are dropped. */
    removedPkgManagers?: string[];
    /** Keeps the script overrides of the managers it turns off, for callers that may not change scripts. */
    keepScriptOverrides?: boolean;
    autoHideKeptBackUpdates?: boolean;
    excludeFromUpgradeAll?: boolean;
    hidden?: boolean;
    repositorySourceEditingEnabled?: boolean;
    serviceRestartEnabled?: boolean;
    serviceRestartNeedrestart?: boolean;
    readOnly?: boolean;
    trustedHostKeyData?: ApprovedHostKeyInput;
  }
): string[] {
  const encryptor = getEncryptor();
  const db = getDb();
  const existing = getSystem(systemId);
  if (!existing) throw new Error("System not found");
  data = withoutForeignDetection(data, data);
  const removed = normalizeStringList(data.removedPkgManagers ?? []).filter((manager) => manager !== "system");
  if (removed.length > 0) {
    data = withoutPackageManagers(existing, data, removed);
    if (data.pkgManagerConfigs !== undefined) {
      data.autoHideKeptBackUpdates = getAptAutoHideKeptBackUpdates(data.pkgManagerConfigs) === true;
    }
  }
  const credential = resolveSystemCredential(data.credentialId);
  if (!credential) {
    throw new Error("Selected credential is not valid for system SSH access");
  }
  validateProxyJumpConfiguration(data.proxyJumpSystemId ?? null, systemId);
  assertSystemConnectionIsUnique({
    hostname: data.hostname,
    port: data.port,
    username: credential.username,
    proxyJumpSystemId: data.proxyJumpSystemId ?? null,
    excludeSystemId: systemId,
  });
  const hostChanged =
    existing.hostname !== data.hostname || existing.port !== data.port;
  const disabledPkgManagersChanged =
    data.disabledPkgManagers !== undefined &&
    JSON.stringify(normalizeStringList(data.disabledPkgManagers)) !==
      JSON.stringify(normalizeStringList(existing.disabledPkgManagers));
  const detectedPkgManagersChanged =
    data.detectedPkgManagers !== undefined &&
    JSON.stringify(normalizeStringList(data.detectedPkgManagers)) !==
      JSON.stringify(normalizeStringList(existing.detectedPkgManagers));

  const values: Record<string, unknown> = {
    name: data.name,
    hostname: data.hostname,
    port: data.port,
    credentialId: data.credentialId,
    proxyJumpSystemId: data.proxyJumpSystemId ?? null,
    authType: credential.authType,
    username: credential.username,
    hostKeyVerificationEnabled: data.hostKeyVerificationEnabled === false ? 0 : 1,
    updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
  };
  if (data.sudoPassword) {
    values.encryptedSudoPassword = encryptor.encrypt(data.sudoPassword);
  }
  if (data.disabledPkgManagers !== undefined) {
    values.disabledPkgManagers = JSON.stringify(data.disabledPkgManagers);
  }
  if (data.detectedPkgManagers !== undefined) {
    const detectedPkgManagers = normalizeStringListPreservingOrder(data.detectedPkgManagers);
    values.detectedPkgManagers = JSON.stringify(detectedPkgManagers);
    values.pkgManager = detectedPkgManagers[0] ?? null;
  }
  const detectionSettings = packageManagerDetectionSettings(existing, data, data);
  Object.assign(values, detectionSettings);
  if (data.pkgManagerSecretRefs !== undefined) {
    values.pkgManagerSecretRefs = serializePackageManagerSecretRefs(data.pkgManagerSecretRefs, listPackageManagerDefinitions());
  }
  if (data.autoHideKeptBackUpdates !== undefined) {
    values.autoHideKeptBackUpdates = data.autoHideKeptBackUpdates ? 1 : 0;
  }
  if (data.excludeFromUpgradeAll !== undefined) {
    values.excludeFromUpgradeAll = data.excludeFromUpgradeAll ? 1 : 0;
  }
  if (data.hidden !== undefined) {
    values.hidden = data.hidden ? 1 : 0;
  }
  if (data.repositorySourceEditingEnabled !== undefined) {
    values.repositorySourceEditingEnabled = data.repositorySourceEditingEnabled ? 1 : 0;
  }
  if (data.readOnly !== undefined) {
    values.readOnly = data.readOnly ? 1 : 0;
  }
  if (data.serviceRestartEnabled !== undefined) {
    values.serviceRestartEnabled = data.serviceRestartEnabled ? 1 : 0;
    // A disabled scan is not refreshed, so its last result would go stale silently.
    if (!data.serviceRestartEnabled) Object.assign(values, SERVICE_RESTART_CLEARED);
    // Turning the scan off is a decision, so the notice offering it stays away.
    if (!data.serviceRestartEnabled && existing.serviceRestartEnabled === 1) {
      values.serviceRestartBannerDismissed = 1;
    }
  }
  if (data.serviceRestartNeedrestart !== undefined) {
    values.serviceRestartNeedrestart = data.serviceRestartNeedrestart ? 1 : 0;
  }
  if (hostChanged) {
    values.trustedHostKey = null;
    values.trustedHostKeyAlgorithm = null;
    values.trustedHostKeyFingerprintSha256 = null;
    values.hostKeyTrustedAt = null;
    clearRootUserBannerDismissal(values);
  }
  if (data.hostKeyVerificationEnabled === false) {
    values.trustedHostKey = null;
    values.trustedHostKeyAlgorithm = null;
    values.trustedHostKeyFingerprintSha256 = null;
    values.hostKeyTrustedAt = null;
    clearRootUserBannerDismissal(values);
  } else if (data.trustedHostKeyData) {
    values.trustedHostKey = data.trustedHostKeyData.rawKey;
    values.trustedHostKeyAlgorithm = data.trustedHostKeyData.algorithm;
    values.trustedHostKeyFingerprintSha256 = data.trustedHostKeyData.fingerprintSha256;
    values.hostKeyTrustedAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  }
  // This describes the old machine, so acting on it would restart the wrong services or host.
  Object.assign(values, machineStateResetFor(existing, { ...existing, ...values } as ConnectionTargetFields));
  // What needrestart reported must not stay restartable once it is turned off.
  if (data.serviceRestartNeedrestart === false && !("serviceRestartInfo" in values)) {
    Object.assign(values, needrestartOffValues(existing));
  }
  const targetChanged =
    connectionTargetKey(existing) !== connectionTargetKey({ ...existing, ...values } as ConnectionTargetFields);
  // A detection the form brings is of the new machine, so it decides whether the next
  // check detects again.
  if (data.detectedPkgManagers !== undefined) Object.assign(values, detectionSettings);

  try {
    db.update(systems)
      .set(values as Partial<typeof systems.$inferInsert>)
      .where(eq(systems.id, systemId))
      .run();
    const newlyDisabled = listNewlyDisabled(existing, data.disabledPkgManagers);
    recordPkgManagerTurnOffs(newlyDisabled, systemId);
    // They would come back unnoticed with the manager.
    // "system" is no manager, but what other scripts' overrides are stored under.
    const withoutOverrides = (data.keepScriptOverrides ? removed : [...newlyDisabled, ...removed])
      .filter((manager) => manager !== "system");
    if (withoutOverrides.length > 0) removeSystemOverridesForPackageManagers(systemId, withoutOverrides);
    if (targetChanged) discardResultsOfOldTarget(systemId);
    if (disabledPkgManagersChanged || detectedPkgManagersChanged) discardResultsOfInactiveManagers(systemId, getActivePkgManagers(existing));
    if (data.pkgManagerConfigs !== undefined) {
      clearDisabledWatchtowerUpdates(systemId, existing.pkgManagerConfigs, data.pkgManagerConfigs);
    }
    return withoutOverrides;
  } catch (error) {
    if (isSystemConnectionUniqueConstraintError(error)) {
      throw new DuplicateSystemConnectionError();
    }
    throw error;
  }
}

function clearDisabledWatchtowerUpdates(systemId: number, previous: string | null, next: PackageManagerConfigs | null) {
  const before = parsePackageManagerConfigs(previous);
  for (const engine of ["docker", "podman"] as const) {
    if (containerConfig(before?.[engine]).watchtowerEnabled && !containerConfig(next?.[engine]).watchtowerEnabled) {
      cacheService.invalidateCache(systemId, (name) => name !== engine);
    }
  }
}

/** The package managers that `disabled` turns off on a system where they were on. */
function listNewlyDisabled(existing: { disabledPkgManagers: string | null }, disabled: readonly string[] = []): string[] {
  const before = new Set(normalizeStringList(existing.disabledPkgManagers));
  return disabled.filter((manager) => !before.has(manager));
}

/**
 * Discards what was found with package managers that a system no longer uses. `activeBefore`
 * are those it used before its package managers changed. The results of the others still apply, except
 * where they left out packages that one of those owned.
 */
function discardResultsOfInactiveManagers(systemId: number, activeBefore: readonly string[]): void {
  const system = getSystem(systemId);
  if (!system) return;
  const active = getActivePkgManagers(system);
  const claimed = getManagersClaimedFrom(activeBefore.filter((name) => !active.includes(name)));
  cacheService.invalidateCache(systemId, (name) => active.includes(name) && !claimed.includes(name));
}

/**
 * Turns a package manager on or off for all systems. Off, what was found with it is
 * discarded, while its scripts and the systems' settings for it stay. On again, every
 * system looks for it at its next check, as detection left it out in the meantime.
 */
export function setPackageManagerEnabled(name: string, enabled: boolean): CustomPackageManagerDefinition {
  return getDb().transaction(() => {
    const activeBefore = getDb().select().from(systems).all()
      .map((system) => ({ systemId: system.id, active: getActivePkgManagers(system) }));
    const { manager, changed } = storePackageManagerEnabled(name, enabled);
    if (!changed) return manager;
    if (enabled) {
      markPackageManagerDetectionStale();
      return manager;
    }
    recordPkgManagerTurnOffs([manager.name]);
    for (const { systemId, active } of activeBefore) {
      // Also where it was off or no longer found already: a problem can be left from before,
      // and no check would find out that it is gone.
      resolvePackageManagerIssuesForManager(systemId, manager.name);
      if (active.includes(manager.name)) discardResultsOfInactiveManagers(systemId, active);
    }
    return manager;
  });
}

/**
 * Saves which package managers a system uses and their settings, without touching its
 * connection. A field left undefined keeps its value. Turning a manager off also drops
 * the system's script overrides for it, as they would come back unnoticed with it.
 * Returns the managers whose script overrides were dropped.
 */
export function updateSystemPackageManagers(
  systemId: number,
  data: {
    disabledPkgManagers?: string[];
    detectedPkgManagers?: string[];
    /** The detection revision `detectedPkgManagers` was found under. */
    detectionRevision?: string;
    /** Marks the system so its next check detects again, whatever is sent with it. */
    redetectPkgManagers?: boolean;
    pkgManagerConfigs?: PackageManagerConfigs | null;
    pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
    /** Managers whose settings, secret assignments, disabled mark and script overrides are dropped. */
    removedPkgManagers?: string[];
  },
): string[] {
  const existing = getSystem(systemId);
  if (!existing) throw new Error("System not found");
  data = withoutForeignDetection(data, existing);
  const removed = normalizeStringList(data.removedPkgManagers ?? []).filter((manager) => manager !== "system");
  if (removed.length > 0) data = withoutPackageManagers(existing, data, removed);
  const values: Record<string, unknown> = {
    updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
  };
  const disabledPkgManagersChanged =
    data.disabledPkgManagers !== undefined &&
    JSON.stringify(normalizeStringList(data.disabledPkgManagers)) !==
      JSON.stringify(normalizeStringList(existing.disabledPkgManagers));
  if (data.disabledPkgManagers !== undefined) {
    values.disabledPkgManagers = JSON.stringify(data.disabledPkgManagers);
  }
  let detectedPkgManagersChanged = false;
  if (data.detectedPkgManagers !== undefined) {
    // Only managers that still exist, in the order detection found them. An empty
    // list is kept as it is: detection ran and found none.
    const known = new Set(listPackageManagerDefinitions().map((definition) => definition.name));
    const detectedPkgManagers = normalizeStringListPreservingOrder(data.detectedPkgManagers)
      .filter((manager) => known.has(manager));
    values.detectedPkgManagers = JSON.stringify(detectedPkgManagers);
    values.pkgManager = detectedPkgManagers[0] ?? null;
    detectedPkgManagersChanged =
      JSON.stringify(detectedPkgManagers) !==
        JSON.stringify(normalizeStringListPreservingOrder(existing.detectedPkgManagers));
  }
  Object.assign(values, packageManagerDetectionSettings(existing, data, existing));
  if (data.pkgManagerConfigs !== undefined) {
    // The column older code reads, kept in step with APT's setting. It is also read
    // when APT's setting is missing, so a replacement without it turns it off.
    values.autoHideKeptBackUpdates = getAptAutoHideKeptBackUpdates(data.pkgManagerConfigs) === true ? 1 : 0;
  }
  if (data.pkgManagerSecretRefs !== undefined) {
    values.pkgManagerSecretRefs = serializePackageManagerSecretRefs(data.pkgManagerSecretRefs, listPackageManagerDefinitions());
  }
  getDb()
    .update(systems)
    .set(values as Partial<typeof systems.$inferInsert>)
    .where(eq(systems.id, systemId))
    .run();
  const newlyDisabled = listNewlyDisabled(existing, data.disabledPkgManagers);
  recordPkgManagerTurnOffs(newlyDisabled, systemId);
  // "system" is no manager, but what other scripts' overrides are stored under.
  const withoutOverrides = [...newlyDisabled, ...removed].filter((manager) => manager !== "system");
  if (withoutOverrides.length > 0) removeSystemOverridesForPackageManagers(systemId, withoutOverrides);
  if (disabledPkgManagersChanged || detectedPkgManagersChanged) discardResultsOfInactiveManagers(systemId, getActivePkgManagers(existing));
  if (data.pkgManagerConfigs !== undefined) {
    clearDisabledWatchtowerUpdates(systemId, existing.pkgManagerConfigs, data.pkgManagerConfigs);
  }
  return withoutOverrides;
}

/**
 * The package manager settings to save once `removed` are forgotten: taken from what
 * is sent, or else from what is stored, without the removed managers in them.
 */
function withoutPackageManagers<T extends {
  disabledPkgManagers?: string[];
  pkgManagerConfigs?: PackageManagerConfigs | null;
  pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
}>(existing: NonNullable<ReturnType<typeof getSystem>>, data: T, removed: readonly string[]): T {
  const removedSet = new Set(removed);
  const definitions = listPackageManagerDefinitions();
  const touches = (value: Record<string, unknown> | null | undefined) =>
    Object.keys(value ?? {}).some((manager) => removedSet.has(manager));
  const keep = <V>(value: Record<string, V> | null | undefined) =>
    Object.fromEntries(Object.entries(value ?? {}).filter(([manager]) => !removedSet.has(manager)));
  const next: T = { ...data };
  // A setting that was not sent is only rewritten when the removal changes it, so
  // what is stored, such as APT's setting in the older column, stays as it is.
  const disabled = data.disabledPkgManagers ?? normalizeStringList(existing.disabledPkgManagers);
  if (data.disabledPkgManagers !== undefined || disabled.some((manager) => removedSet.has(manager))) {
    next.disabledPkgManagers = disabled.filter((manager) => !removedSet.has(manager));
  }
  const configs = data.pkgManagerConfigs !== undefined
    ? data.pkgManagerConfigs
    : withLegacyAptAutoHide(
        parsePackageManagerConfigs(existing.pkgManagerConfigs, definitions),
        existing.autoHideKeptBackUpdates,
      );
  if (data.pkgManagerConfigs !== undefined || touches(configs)) {
    next.pkgManagerConfigs = keep(configs) as PackageManagerConfigs;
  }
  const secretRefs = data.pkgManagerSecretRefs !== undefined
    ? data.pkgManagerSecretRefs
    : parsePackageManagerSecretRefs(existing.pkgManagerSecretRefs, definitions);
  if (data.pkgManagerSecretRefs !== undefined || touches(secretRefs)) {
    next.pkgManagerSecretRefs = keep(secretRefs) as PackageManagerSecretRefs;
  }
  return next;
}

/** The settings with APT's auto-hide taken from the older column when they lack it. */
function withLegacyAptAutoHide(
  configs: PackageManagerConfigs | null,
  legacyValue: number | null | undefined,
): PackageManagerConfigs | null {
  if (legacyValue !== 1 || getAptAutoHideKeptBackUpdates(configs) !== undefined) return configs;
  return { ...configs, apt: { ...configs?.apt, autoHideKeptBackUpdates: true } };
}

/** The same value whatever order its object keys were written in. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left.localeCompare(right)))
      : entry);
}

export function deleteSystem(systemId: number): void {
  const db = getDb();
  const dependents = listSystemsUsingProxyJump(systemId);
  if (dependents.length > 0) {
    throw new ProxyJumpDependencyError(dependents);
  }
  // Deleting it would also delete its batch items, so a group's post-upgrade script
  // could vanish after its pre-upgrade script ran, without any warning left behind.
  const queued = db
    .select({ id: upgradeBatchItems.id })
    .from(upgradeBatchItems)
    .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
    .where(
      and(
        eq(upgradeBatchItems.systemId, systemId),
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
        sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
      ),
    )
    .get();
  if (queued) {
    throw new SystemInUseError("This system cannot be deleted while an upgrade or group script on it is queued or running");
  }
  // A finished upgrade still belongs to its group's recovery: the post-upgrade script
  // takes its systems from the batch, so deleting one would leave it out of the script.
  const awaitingRecovery = db
    .select({ batchId: upgradeBatchItems.batchId, groupId: upgradeBatchItems.groupId })
    .from(upgradeBatchItems)
    .innerJoin(upgradeBatches, eq(upgradeBatchItems.batchId, upgradeBatches.id))
    .where(
      and(
        eq(upgradeBatchItems.systemId, systemId),
        eq(upgradeBatchItems.kind, "upgrade"),
        sql`${upgradeBatchItems.groupId} IS NOT NULL`,
        sql`${upgradeBatches.status} IN ('queued', 'running')`,
      ),
    )
    .all()
    .find((row) =>
      db
        .select({ id: upgradeBatchItems.id })
        .from(upgradeBatchItems)
        .where(
          and(
            eq(upgradeBatchItems.batchId, row.batchId),
            eq(upgradeBatchItems.groupId, row.groupId!),
            eq(upgradeBatchItems.kind, "group_post"),
            sql`${upgradeBatchItems.status} IN ('queued', 'running')`,
          ),
        )
        .get(),
    );
  if (awaitingRecovery) {
    const groupName = db
      .select({ name: dashboardGroups.name })
      .from(dashboardGroups)
      .where(eq(dashboardGroups.id, awaitingRecovery.groupId!))
      .get()?.name;
    throw new SystemInUseError(
      `This system cannot be deleted until the post-upgrade script of group ${groupName ?? `#${awaitingRecovery.groupId}`} has run for its upgrade`,
    );
  }
  const pendingGroup = db
    .select({ name: dashboardGroups.name })
    .from(dashboardGroups)
    .where(and(eq(dashboardGroups.postUpgradeSystemId, systemId), sql`${dashboardGroups.postUpgradePendingAt} IS NOT NULL`))
    .get();
  if (pendingGroup) {
    throw new SystemInUseError(
      `This system runs the post-upgrade script of group ${pendingGroup.name}, which has not finished. Run it or dismiss the warning before deleting the system.`,
    );
  }
  // A post-upgrade script that runs on each system is owed to the system itself.
  const owedGroup = db
    .select({ name: dashboardGroups.name, systems: dashboardGroups.postUpgradePendingSystems })
    .from(dashboardGroups)
    .where(and(eq(dashboardGroups.postUpgradeAllSystems, 1), sql`${dashboardGroups.postUpgradePendingAt} IS NOT NULL`))
    .all()
    .find((group) => parsePendingSystems(group.systems).some((entry) => entry.systemId === systemId));
  if (owedGroup) {
    throw new SystemInUseError(
      `The post-upgrade script of group ${owedGroup.name} has not finished on this system. Run it or dismiss the warning before deleting the system.`,
    );
  }
  db.delete(systems).where(eq(systems.id, systemId)).run();
  // A system added later may get its id.
  forgetSystemSecrets(systemId);
}

/**
 * Marks the stored scan as out of date once restarts start from it, and drops
 * the services that restarted. Only a new scan clears the mark. Does nothing
 * when the system now points at another machine than `connectedSystem`.
 */
export function markServiceRestartScanStale(
  systemId: number,
  restartedUnits: string[],
  connectedSystem: ConnectionTargetFields,
): void {
  const current = getSystem(systemId);
  if (!current || connectionTargetKey(current) !== connectionTargetKey(connectedSystem)) return;
  const info = parseServiceRestartInfo(current.serviceRestartInfo);
  if (!info) return;
  const next = {
    ...info,
    stale: true,
    services: info.services.filter((service) => !restartedUnits.includes(service.unit)),
  };
  getDb().update(systems)
    .set({
      serviceRestartInfo: JSON.stringify(next),
      serviceRestartCount: countServicesNeedingRestart(
        next,
        resolveServiceSkipPatterns(parseServiceRestartSkipPatterns(current.serviceRestartSkipPatterns)),
      ),
    })
    .where(eq(systems.id, systemId))
    .run();
}

/** Columns that turn needrestart off and drop what it reported from the stored scan. */
function needrestartOffValues(
  system: { serviceRestartInfo?: string | null; serviceRestartSkipPatterns?: string | null },
): Record<string, unknown> {
  const values: Record<string, unknown> = { serviceRestartNeedrestart: 0 };
  const info = parseServiceRestartInfo(system.serviceRestartInfo);
  if (info && info.needrestart !== undefined) {
    const next = withoutNeedrestart(info);
    values.serviceRestartInfo = JSON.stringify(next);
    values.serviceRestartCount = countServicesNeedingRestart(
      next,
      resolveServiceSkipPatterns(parseServiceRestartSkipPatterns(system.serviceRestartSkipPatterns ?? null)),
    );
  }
  return values;
}

/** Discards the updates and installed packages of a machine that a system no longer points at. */
export function discardMachinePackages(systemId: number): void {
  cacheService.invalidateCache(systemId);
  installedPackageService.pruneInstalledPackagesForInactiveManagers(systemId, []);
}

/**
 * Discards what was found on the old machine after a system's SSH target changed. This
 * includes the machine state of every system that connects through it, directly or further
 * down the chain. Their own target fields name the jump host only by ID, so a new address
 * for it can lead them to another machine, which the state does not describe.
 * `syncSystemCredentialUsernames` does the same.
 */
function discardResultsOfOldTarget(systemId: number): void {
  discardMachinePackages(systemId);
  const seen = new Set<number>([systemId]);
  const queue = [systemId];
  while (queue.length > 0) {
    const jumpHostId = queue.shift()!;
    for (const dependent of listSystemsUsingProxyJump(jumpHostId)) {
      if (seen.has(dependent.id)) continue;
      seen.add(dependent.id);
      queue.push(dependent.id);
      getDb().update(systems)
        .set(clearedMachineState())
        .where(eq(systems.id, dependent.id))
        .run();
      discardMachinePackages(dependent.id);
    }
  }
}

/**
 * Identifies the jump hosts a system connects through, by each hop's own
 * target. A system's target key names its jump host only by ID, so this tells
 * whether a hop now points elsewhere.
 */
function proxyJumpChainKey(system: { proxyJumpSystemId?: number | null }): string {
  const hops: string[] = [];
  const seen = new Set<number>();
  let currentId = system.proxyJumpSystemId ?? null;
  while (currentId && !seen.has(currentId) && hops.length < MAX_PROXY_JUMP_DEPTH) {
    seen.add(currentId);
    const hop = getSystem(currentId);
    if (!hop) {
      hops.push(`missing:${currentId}`);
      break;
    }
    hops.push(connectionTargetKey(hop));
    currentId = hop.proxyJumpSystemId ?? null;
  }
  return JSON.stringify(hops);
}

/** Identifies the machine a system is now, with the jump hosts it is reached through. */
export function connectionRouteKey(system: ConnectionTargetFields): string {
  return JSON.stringify([connectionTargetKey(system), proxyJumpChainKey(system)]);
}

/** The `connectionRouteKey` in a short form that clients can send back to name the machine they mean. */
export function getConnectionKey(system: ConnectionTargetFields): string {
  return createHash("sha256").update(connectionRouteKey(system)).digest("base64url");
}

/** A scan without what needrestart added, for when needrestart is turned off. */
function withoutNeedrestart(info: ServiceRestartInfo): ServiceRestartInfo {
  const { needrestart: _needrestart, needrestartReboot: _needrestartReboot, ...rest } = info;
  return { ...rest, services: info.services.filter((service) => !service.needrestartOnly) };
}

/** Saves a system's skip list (null restores the defaults) and recounts its flagged services. */
export function setServiceRestartSkipPatterns(systemId: number, patterns: string[] | null): void {
  const existing = getSystem(systemId);
  if (!existing) throw new Error("System not found");
  const info = parseServiceRestartInfo(existing.serviceRestartInfo);
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  getDb().update(systems)
    .set({
      serviceRestartSkipPatterns: patterns ? JSON.stringify(patterns) : null,
      serviceRestartCount: countServicesNeedingRestart(info, resolveServiceSkipPatterns(patterns)),
      updatedAt: now,
    })
    .where(eq(systems.id, systemId))
    .run();
}

/**
 * Turns the service-restart scan on or off. Turning it off discards the last
 * scan, which would otherwise stay on the page without being refreshed, and
 * hides the notice that offers the scan.
 */
export function setServiceRestartEnabled(systemId: number, enabled: boolean): void {
  if (!getSystem(systemId)) throw new Error("System not found");
  getDb().update(systems)
    .set({
      serviceRestartEnabled: enabled ? 1 : 0,
      // Turning the scan off is a decision, so the notice offering it stays away.
      ...(enabled ? {} : { ...SERVICE_RESTART_CLEARED, serviceRestartBannerDismissed: 1 }),
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
}

/**
 * Hides the warning about one scan problem. A scan that reports anything else
 * clears it, so a different problem, or the same one after a successful scan,
 * warns again.
 */
export function dismissServiceRestartWarning(systemId: number, problem: ServiceRestartScanProblem): void {
  if (!getSystem(systemId)) throw new Error("System not found");
  getDb().update(systems)
    .set({
      serviceRestartWarningDismissed: problem,
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
}

/** Hides the notice that offers the service-restart scan on this system. */
export function dismissServiceRestartBanner(systemId: number): void {
  if (!getSystem(systemId)) throw new Error("System not found");
  getDb().update(systems)
    .set({
      serviceRestartBannerDismissed: 1,
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
}

export function dismissNeedsReboot(systemId: number): void {
  const db = getDb();
  const existing = getSystem(systemId);
  if (!existing) throw new Error("System not found");

  const bootId = existing.bootId?.trim() || "";
  const uptimeSeconds = existing.uptimeSeconds ?? null;
  if (!bootId && uptimeSeconds == null) {
    throw new RebootDismissalSnapshotRequiredError();
  }

  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  db.update(systems)
    .set({
      needsReboot: 0,
      rebootDismissedBootId: bootId || null,
      rebootDismissedUptimeSeconds: uptimeSeconds,
      rebootDismissedAt: now,
      updatedAt: now,
    })
    .where(eq(systems.id, systemId))
    .run();
}

export function getOsLifecycle(system: {
  osId?: string | null;
  osIdLike?: string | null;
  osName?: string | null;
  osVersion?: string | null;
  osVersionCodename?: string | null;
  osLifecycleDismissedKey?: string | null;
}) {
  if (!isDistroEolDetectionEnabled()) return disabledOsLifecycle();
  return resolveOsLifecycle(system, {
    warningDays: getDistroEolWarningDays(),
  });
}

export function dismissOsLifecycleWarning(systemId: number): void {
  const system = getSystem(systemId);
  if (!system) throw new Error("System not found");

  const lifecycle = getOsLifecycle(system);
  if (!lifecycle.osLifecycleDismissedKey) return;

  getDb().update(systems)
    .set({
      osLifecycleDismissedKey: lifecycle.osLifecycleDismissedKey,
      osLifecycleDismissedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
}

/** Tracks that a post-upgrade script still has to run; survives restarts. */
export function setPostUpgradePending(systemId: number, pending: boolean): void {
  getDb()
    .update(systems)
    .set({
      postUpgradePendingAt: pending
        ? new Date().toISOString().replace("T", " ").slice(0, 19)
        : null,
    })
    .where(eq(systems.id, systemId))
    .run();
}

export function dismissRootUserBanner(systemId: number): void {
  const db = getDb();
  const existing = getSystem(systemId);
  if (!existing) throw new Error("System not found");

  db.update(systems)
    .set({
      rootUserBannerDismissed: 1,
      rootUserBannerDismissedHostKeyFingerprintSha256:
        existing.trustedHostKeyFingerprintSha256 ?? null,
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
}

/**
 * Deprecated: stores the order `PUT /api/systems/reorder` sends, which no list
 * uses anymore. Systems are listed in dashboard order instead.
 */
export function reorderSystems(systemIds: number[]): void {
  const db = getDb();
  const existingSystems = db
    .select({ id: systems.id })
    .from(systems)
    .orderBy(asc(systems.sortOrder), asc(systems.name), asc(systems.id))
    .all();
  const existingIds = existingSystems.map((system) => system.id);

  if (systemIds.length !== existingIds.length) {
    throw new Error("System order must include every system exactly once");
  }
  if (new Set(systemIds).size !== systemIds.length) {
    throw new Error("System order contains duplicate IDs");
  }
  if (!existingIds.every((id) => systemIds.includes(id))) {
    throw new Error("System order contains unknown IDs");
  }

  for (const [sortOrder, id] of systemIds.entries()) {
    db.update(systems)
      .set({ sortOrder })
      .where(eq(systems.id, id))
      .run();
  }
}

export function updateSystemUpgradeMode(systemId: number, fullUpgrade: boolean): void {
  const db = getDb();
  const system = getSystem(systemId);
  if (!system) throw new Error("System not found");

  const activeManagers = getActivePkgManagers(system);
  const supportsUpgradeMode =
    activeManagers.includes("apt") || activeManagers.includes("dnf");
  if (!supportsUpgradeMode) {
    throw new Error("Upgrade mode is only supported for APT and DNF systems");
  }

  const configs = parsePackageManagerConfigs(
    system.pkgManagerConfigs,
    listPackageManagerDefinitions(),
  ) ?? {};

  if (activeManagers.includes("apt")) {
    configs.apt = {
      ...(configs.apt ?? {}),
      defaultUpgradeMode: fullUpgrade ? "full-upgrade" : "upgrade",
    };
  }
  if (activeManagers.includes("dnf")) {
    configs.dnf = {
      ...(configs.dnf ?? {}),
      defaultUpgradeMode: fullUpgrade ? "distro-sync" : "upgrade",
    };
  }

  db.update(systems)
    .set({
      ...packageManagerDetectionSettings(system, { pkgManagerConfigs: configs }, system),
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
}

export function updateSystemUpgradeAllExclusion(systemId: number, excluded: boolean): void {
  const system = getSystem(systemId);
  if (!system) throw new Error("System not found");

  getDb().update(systems)
    .set({
      excludeFromUpgradeAll: excluded ? 1 : 0,
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
}

/** A command that system info collection ran, for the caller's activity entry. */
export type SystemInfoStep = ReportedStep;
/** Reports the commands of system info collection that belong in activity history. */
export type SystemInfoStepReporter = StepReporter;

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

const SERVICE_RESTART_SCAN_PROBLEMS: Record<ServiceRestartScanProblem, string> = {
  filtered: "Some scan results matched a credential and were withheld. The service list may be incomplete.",
  partial: "Without root or sudo, only the SSH user's own processes were scanned.",
  denied: "sudo refused the scan. Check its rule in Sudoers setup.",
  unsupported: "The host lacks what the scan needs, such as /bin/grep or find.",
};

const NEEDRESTART_PROBLEMS: Record<Exclude<NeedrestartScan["status"], "ok">, string> = {
  filtered: "Some needrestart results matched a credential and were withheld. The list may be incomplete.",
  partial: "needrestart ran without root and saw only the SSH user's own processes.",
  not_started: "needrestart did not start: sudo refused it, or it failed while starting. Check its rule in Sudoers setup.",
  missing: "needrestart is not installed at /usr/sbin/needrestart.",
  failed: "needrestart returned no results.",
};

function describeServiceRestartScan(info: ServiceRestartInfo): string {
  const lines = [
    info.services.length === 0
      ? info.status === "ok" ? "No services need a restart." : "The incomplete scan listed no services."
      : `${plural(info.services.length, "service")} ${info.services.length === 1 ? "needs" : "need"} a restart: ${info.services.map((service) => service.unit).join(", ")}`,
  ];
  // Without a known init system, the affected daemons are the processes listed below.
  if (info.init === "other" && info.services.length === 0 && info.otherProcesses.length > 0) lines.length = 0;
  if (info.managerNeedsReexec) lines.push("The service manager (PID 1) still uses replaced files.");
  if (info.otherProcesses.length > 0) {
    lines.push(`${plural(info.otherProcesses.length, "process", "processes")} outside a service still use replaced files.`);
  }
  if (info.sessionProcessCount > 0) {
    lines.push(`${plural(info.sessionProcessCount, "process", "processes")} in user sessions still use replaced files.`);
  }
  return lines.join("\n");
}

const SYSTEM_INFO_LABEL = "Collect system information";

function describeSystemInfo(info: { osName: string; kernel: string; uptime: string }, needsReboot: boolean): string {
  const lines = [[info.osName, info.kernel && `kernel ${info.kernel}`, info.uptime].filter(Boolean).join(", ") || "Collected"];
  if (needsReboot) lines.push("A reboot is needed.");
  return lines.join("\n");
}

function describeNeedrestartScan(scan: NeedrestartScan): string {
  const lines = [
    scan.services.length === 0
      ? scan.status === "ok" ? "needrestart reported no services." : "The incomplete needrestart scan listed no services."
      : `needrestart reported ${plural(scan.services.length, "service")}: ${scan.services.join(", ")}`,
  ];
  if (scan.reboot?.kernel) lines.push("The running kernel is outdated; a reboot is needed.");
  if (scan.reboot?.microcode) lines.push("The loaded CPU microcode is outdated; a reboot is needed.");
  return lines.join("\n");
}

interface ScanScriptRun {
  /** The stdout of every step, read together by the scan's parser. */
  stdout: string;
  /** The system information parser reads both streams without redaction. */
  rawOutput: string;
  /** Cleaned stdout and stderr, shown when the parser found nothing. */
  output: string | null;
  /** Why the script did not finish: no steps, a step that could not run, or a setting turned off meanwhile. */
  error: string | null;
  /** What a step that could not run threw. */
  thrown?: unknown;
  /** The operation was cancelled, so the script stopped. */
  cancelled: boolean;
  /** Reports the last step with the result of the whole script. */
  finish(result: Pick<SystemInfoStep, "output" | "error" | "status">): void;
}

/**
 * Runs the steps of a script whose output is read as a whole, such as a
 * service restart scan or system info, in order. Every step but the
 * last is reported as it ends; the caller reports the last one once it has read
 * the output. Null when the system was pointed at another machine meanwhile.
 */
async function runScanScript(args: {
  sshManager: SSHConnectionManager;
  conn: Client;
  sudoPassword: string | undefined;
  /** The script's steps, or why they could not be resolved, such as an unknown placeholder. */
  steps: ResolvedScanSteps;
  fallbackLabel: string;
  missingScriptError: string;
  targetUnchanged: () => boolean;
  /**
   * Read before every step: a scan that runs as root must stop once its
   * setting is turned off, not only when it is off before the first step.
   */
  stillEnabled?: { check: () => boolean; error: string };
  /** The operation's cancellation: it stops the command that runs, and no further step starts. */
  signal?: AbortSignal | null;
  reporter?: SystemInfoStepReporter;
}): Promise<ScanScriptRun | null> {
  const { sshManager, conn, sudoPassword, reporter } = args;
  const clean = (text: string) => sanitizeAndMask(text, sudoPassword ? [sudoPassword] : []).trim();
  const steps = "error" in args.steps ? [] : args.steps;
  let stdout = "";
  let output = "";
  let error: string | null = "error" in args.steps
    ? args.steps.error
    : steps.length === 0 ? args.missingScriptError : null;
  let thrown: unknown;
  let cancelled = false;
  let started = false;
  let last: { label: string; command: string; startedAt: string } = {
    label: args.fallbackLabel,
    command: "",
    startedAt: activityTimestamp(),
  };
  for (const [index, step] of steps.entries()) {
    if (!args.targetUnchanged()) return null;
    const skipped = args.signal?.aborted
      ? "cancelled"
      : args.stillEnabled && !args.stillEnabled.check() ? "disabled" : null;
    last = { label: step.label || args.fallbackLabel, command: step.command, startedAt: activityTimestamp() };
    if (skipped) {
      // The outcome belongs to this step, which did not start; the one before
      // it was already reported as finished.
      started = false;
      if (skipped === "cancelled") cancelled = true;
      else error = args.stillEnabled!.error;
      break;
    }
    reporter?.started?.(last);
    started = true;
    try {
      const result = await sshManager.runCommand(conn, step.command, undefined, sudoPassword, undefined, args.signal);
      stdout += `${result.stdout}\n`;
      output += `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}\n`;
      if (args.signal?.aborted) {
        cancelled = true;
        break;
      }
      // -1 is not the script's own exit code: the command timed out or the
      // connection dropped. What earlier steps printed may still parse, so the
      // run must not count as finished.
      if (result.exitCode === -1) {
        error = `The step could not finish: ${clean(result.stderr) || "the SSH command failed"}.`;
        break;
      }
    } catch (caught) {
      error = `The step could not run: ${caught instanceof Error ? caught.message : String(caught)}`;
      thrown = caught;
      break;
    }
    if (index < steps.length - 1) {
      reporter?.finished({ ...last, output: null, error: null, status: "success", completedAt: activityTimestamp() });
    }
  }
  return {
    stdout,
    rawOutput: output,
    get output() { return clean(output) || null; },
    error,
    ...(thrown !== undefined ? { thrown } : {}),
    cancelled,
    finish: (result) => {
      // A script that ran no step, such as one that could not be prepared,
      // still shows its outcome live, not on the step before it.
      if (!started) reporter?.started?.(last);
      reporter?.finished({ ...last, ...result, completedAt: activityTimestamp() });
    },
  };
}

/**
 * True when `value` holds a password the scan was sent. A custom script that
 * echoes its stdin prints the password as a line of its own, which the parser
 * would take for a service name. A short password must equal the value, so it
 * does not hide every service whose name happens to contain it.
 */
function holdsSecret(value: string, secrets: string[]): boolean {
  if (!value) return false;
  return secrets.some((secret) => {
    const trimmed = secret.trim();
    return value === secret || value === trimmed ||
      (secret.length >= MIN_REDACTED_SECRET_LENGTH && value.includes(secret)) ||
      (trimmed.length >= MIN_REDACTED_SECRET_LENGTH && value.includes(trimmed));
  });
}

/** Drops what holds a password from a parsed scan, so it is neither stored nor returned by the API. */
function withoutSecretEntries(scan: ServiceRestartInfo, secrets: string[]): ServiceRestartInfo {
  if (secrets.length === 0) return scan;
  let filtered = false;
  const keep = (value: string) => {
    if (!holdsSecret(value, secrets)) return true;
    filtered = true;
    return false;
  };
  const processes = (list: ServiceRestartInfo["otherProcesses"]) => list.filter((process) => keep(process.comm));
  const services = scan.services.filter((service) => keep(service.unit)).map((service) => ({
    ...service,
    processes: processes(service.processes),
    files: service.files.filter(keep),
  }));
  const otherProcesses = processes(scan.otherProcesses);
  return {
    ...scan,
    services,
    otherProcesses,
    status: filtered && scan.status === "ok" ? "filtered" : scan.status,
  };
}

function needrestartWithoutSecrets(scan: NeedrestartScan | null, secrets: string[]): NeedrestartScan | null {
  if (!scan || secrets.length === 0) return scan;
  const services = scan.services.filter((service) => !holdsSecret(service, secrets));
  let filtered = services.length !== scan.services.length;
  // Keep the reboot requirement even when a version must be shown as unknown.
  const reboot = scan.reboot && { ...scan.reboot };
  if (reboot) {
    for (const kind of ["kernel", "microcode"] as const) {
      const item = reboot[kind];
      if (!item) continue;
      const current = holdsSecret(item.current, secrets) ? "" : item.current;
      const expected = holdsSecret(item.expected, secrets) ? "" : item.expected;
      if (current !== item.current || expected !== item.expected) filtered = true;
      reboot[kind] = { current, expected };
    }
  }
  return { ...scan, services, reboot, status: filtered && scan.status === "ok" ? "filtered" : scan.status };
}

/** Ends a script that the operation's cancellation stopped; nothing it read is stored. */
function reportCancelled(run: ScanScriptRun): undefined {
  run.finish({ output: run.output, error: "Operation cancelled", status: "cancelled" });
  return undefined;
}

type ResolvedScanSteps = Array<{ label: string; command: string }> | { error: string };

/**
 * Resolves a scan's steps. A template error, such as an unknown placeholder in
 * a custom script, fails only that scan, not the rest of system info.
 */
function resolveScanSteps(systemId: number, operation: "service_restart_scan" | "needrestart_scan"): ResolvedScanSteps {
  try {
    return resolveRuntimeSteps({ systemId, operation });
  } catch (error) {
    return { error: `The script could not be prepared: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function updateSystemInfo(
  systemId: number,
  sshManager: SSHConnectionManager,
  conn: Client,
  /** The system record `conn` was opened with; defaults to the current record. */
  connectedSystem?: ConnectionTargetFields & Record<string, unknown>,
  /** Receives the service restart scans, which the activity entry should show. */
  reporter?: SystemInfoStepReporter,
  /** The operation's cancellation. A cancelled run stops and stores nothing. */
  signal?: AbortSignal | null,
  /** Receives the boot ID if this run collected one. The stored ID may be an older one that was kept. */
  onBootId?: (bootId: string) => void,
): Promise<{ systemId: number; systemName: string; packages: string[] } | undefined> {
  const previous = getSystem(systemId);
  if (!previous) return undefined;
  const connectedTarget = connectedSystem ?? (previous as ConnectionTargetFields & Record<string, unknown>);
  const expectedTarget = connectionTargetKey(connectedTarget);
  // The entry may have been pointed at another machine since `conn` was opened.
  // Check before every command, so nothing, not even the sudo password, is sent
  // over a connection that no longer belongs to this entry.
  // A jump host that now points elsewhere also changes where `conn` leads; its
  // edit discarded this system's scan, which a late write must not bring back.
  const expectedChain = proxyJumpChainKey(connectedTarget);
  const targetUnchanged = () => {
    const current = getSystem(systemId);
    return !!current && connectionTargetKey(current) === expectedTarget &&
      proxyJumpChainKey(current) === expectedChain;
  };
  if (!targetUnchanged()) return undefined;
  const script = resolveScript(systemId, "system_info", null);
  const steps = resolveRuntimeSteps({ systemId, operation: "system_info" });
  // The password of the machine `conn` reaches, not of whatever the row says now.
  const sudoPassword = getSudoPassword(connectedTarget);
  // The scans are sent it on stdin, so none of what they report may hold it.
  const scanSecrets = sudoPassword ? [sudoPassword] : [];
  // Opt-in: on hosts without the sudoers rule, each refused scan is logged and
  // may be mailed to root. A scan section printed by a copied system-info
  // script is ignored, so the setting alone decides what the page shows.
  const scanEnabled = previous.serviceRestartEnabled === 1;
  let scanned: ServiceRestartInfo | null = null;
  if (scanEnabled) {
    const scan = await runScanScript({
      sshManager,
      conn,
      sudoPassword,
      steps: resolveScanSteps(systemId, "service_restart_scan"),
      fallbackLabel: SERVICE_RESTART_SCAN_LABEL,
      missingScriptError: "No service restart detection script is configured.",
      targetUnchanged,
      signal,
      stillEnabled: {
        check: () => getSystem(systemId)?.serviceRestartEnabled === 1,
        error: "Service restart detection was turned off during the scan, so its remaining steps were skipped.",
      },
      reporter,
    });
    if (!scan) return undefined;
    if (scan.cancelled) return reportCancelled(scan);
    // A failed scan must not cost the rest of system info; the list below is
    // kept and marked out of date, which blocks restarts until a scan succeeds.
    // Lines are checked before the parser cleans and shortens their fields, so
    // a password that only fits in part, such as a long one printed as a
    // process name, is still found.
    const parsedScan = scan.error === null
      ? parseServiceRestartScan(scan.stdout, { holdsSecret: (value) => holdsSecret(value, scanSecrets) })
      : null;
    scanned = parsedScan && withoutSecretEntries(parsedScan, scanSecrets);
    scan.finish(scanned
      ? {
          output: describeServiceRestartScan(scanned),
          error: scanned.status === "ok" ? null : SERVICE_RESTART_SCAN_PROBLEMS[scanned.status],
          status: scanned.status === "ok" ? "success" : "warning",
        }
      : {
          // The output shows what a custom script printed instead of the section.
          output: scan.output,
          error: `${scan.error ?? "The scan printed no ===RESTART_SERVICES=== section."} The previous list is kept and marked out of date.`,
          status: "failed",
        });
    // Marked now, not with system info below: system info can still fail, and
    // a list it would then leave unmarked could still be restarted.
    if (!scanned) markServiceRestartScanStale(systemId, [], connectedTarget);
    // needrestart adds what /proc cannot show, such as changed Python scripts.
    // Its failure only notes the gap: the scan above stands on its own.
    // Read the setting again: it may have been turned off during the scan, and
    // needrestart runs as root, so a stale setting must not launch it.
    const latest = scanned ? getSystem(systemId) : undefined;
    if (scanned && latest?.serviceRestartEnabled === 1 && latest.serviceRestartNeedrestart === 1) {
      const needrestartRun = await runScanScript({
        sshManager,
        conn,
        sudoPassword,
        steps: resolveScanSteps(systemId, "needrestart_scan"),
        fallbackLabel: NEEDRESTART_SCAN_LABEL,
        missingScriptError: "No needrestart detection script is configured.",
        targetUnchanged,
        signal,
        stillEnabled: {
          check: () => {
            const current = getSystem(systemId);
            return current?.serviceRestartEnabled === 1 && current.serviceRestartNeedrestart === 1;
          },
          error: "needrestart detection was turned off during the scan, so its remaining steps were skipped.",
        },
        reporter,
      });
      if (!needrestartRun) return undefined;
      if (needrestartRun.cancelled) return reportCancelled(needrestartRun);
      const needrestart = needrestartWithoutSecrets(
        needrestartRun.error === null ? parseNeedrestartScan(needrestartRun.stdout) : null,
        scanSecrets,
      );
      scanned = mergeNeedrestartScan(scanned, needrestart);
      // Its problems only note a gap in the list, so none fails the step.
      const found = needrestart && (needrestart.status === "ok" || needrestart.status === "partial" || needrestart.status === "filtered");
      needrestartRun.finish({
        output: found ? describeNeedrestartScan(needrestart) : needrestartRun.output,
        error: needrestart
          ? needrestart.status === "ok" ? null : NEEDRESTART_PROBLEMS[needrestart.status]
          : needrestartRun.error ?? `The script printed no ===NEEDRESTART=== section. ${NEEDRESTART_PROBLEMS.failed}`,
        status: needrestart?.status === "ok" ? "success" : "warning",
      });
    }
  }
  const systemInfoRun = await runScanScript({
    sshManager,
    conn,
    sudoPassword,
    steps,
    fallbackLabel: SYSTEM_INFO_LABEL,
    missingScriptError: "No system info script is configured.",
    targetUnchanged,
    signal,
    reporter,
  });
  if (!systemInfoRun) return undefined;
  if (systemInfoRun.cancelled) return reportCancelled(systemInfoRun);
  // The parser reads stderr too, as it always has.
  const stdout = systemInfoRun.rawOutput;
  // Re-read now: the system may have been edited during the scan. No await
  // follows before the write below, so another edit cannot slip in between.
  const current = getSystem(systemId);
  // The entry now points at another machine; this output describes the old one.
  if (!current || connectionTargetKey(current) !== expectedTarget || proxyJumpChainKey(current) !== expectedChain) {
    systemInfoRun.finish({
      output: null,
      error: "The system now points at another host, so this output was discarded.",
      status: "warning",
    });
    return undefined;
  }
  const skipPatterns = resolveServiceSkipPatterns(
    parseServiceRestartSkipPatterns(current.serviceRestartSkipPatterns ?? null),
  );
  // Read the setting again: it may have been turned off during the scan.
  let serviceRestart: ServiceRestartInfo | null = null;
  let warningDismissed = current.serviceRestartWarningDismissed;
  if (current.serviceRestartEnabled !== 1) {
    warningDismissed = null;
  } else if (scanned) {
    serviceRestart = current.serviceRestartNeedrestart === 1 || scanned.needrestart === undefined
      ? scanned
      : withoutNeedrestart(scanned);
    // Only the dismissed problem stays hidden; anything else warns again later.
    if (scanned.status !== warningDismissed) warningDismissed = null;
  } else if (scanEnabled) {
    const kept = parseServiceRestartInfo(current.serviceRestartInfo);
    // What needrestart said about the kernel and microcode may predate a reboot,
    // so a kept list does not carry it.
    if (kept) delete kept.needrestartReboot;
    serviceRestart = kept ? { ...kept, stale: true } : null;
  }

  // Don't bail on non-zero exit: individual sections may fail on minimal
  // containers (e.g. missing hostname) while the rest still provides data.
  // Only a needrestart run from this refresh counts, and only while the
  // settings still ask for it: what is stored below is what counts.
  const needrestartReboot = !!scanned && !!serviceRestart?.needrestartReboot;
  const restartFields = {
    serviceRestartInfo: serviceRestart ? JSON.stringify(serviceRestart) : null,
    serviceRestartCount: countServicesNeedingRestart(serviceRestart, skipPatterns),
    serviceRestartWarningDismissed: warningDismissed,
  };
  let failure = systemInfoRun.thrown;
  let parsed = null;
  if (failure === undefined) {
    try {
      parsed = parseSystemInfoWithScript(stdout, script, previous, needrestartReboot);
    } catch (error) {
      failure = error;
    }
  }
  if (!parsed) {
    // A completed scan supersedes the old list even when the separate
    // system-info command failed. Leave the host and reboot details alone.
    if (scanned && serviceRestart) {
      getDb().update(systems).set(restartFields).where(eq(systems.id, systemId)).run();
    }
    systemInfoRun.finish({
      output: systemInfoRun.output,
      error: systemInfoRun.error ?? (failure !== undefined
        ? String(failure)
        : "The output held no system details, such as an ===OS=== section, so they were not updated."),
      status: "failed",
    });
    if (failure !== undefined) throw failure;
    return undefined;
  }
  // A step that timed out or lost the connection may still leave enough to
  // parse, as before; the step shows that the details may be incomplete.
  systemInfoRun.finish({
    output: describeSystemInfo(parsed.info, parsed.needsReboot),
    error: systemInfoRun.error,
    status: systemInfoRun.error ? "warning" : "success",
  });

  const { info } = parsed;
  if (info.bootId) onBootId?.(info.bootId);
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const db = getDb();
  db.update(systems)
    .set({
      osName: info.osName,
      osId: info.osId || null,
      osIdLike: info.osIdLike || null,
      osVersion: info.osVersion,
      osVersionCodename: info.osVersionCodename || null,
      kernel: info.kernel,
      hostnameRemote: info.hostname,
      uptime: info.uptime,
      uptimeSeconds: info.uptimeSeconds,
      arch: info.arch,
      cpuCores: info.cpuCores,
      memory: info.memory,
      disk: info.disk,
      bootId: info.bootId || previous?.bootId || null,
      needsReboot: parsed.needsReboot ? 1 : 0,
      ...restartFields,
      rebootDismissedBootId: parsed.dismissalExpired
        ? null
        : previous?.rebootDismissedBootId ?? null,
      rebootDismissedUptimeSeconds: parsed.dismissalExpired
        ? null
        : previous?.rebootDismissedUptimeSeconds ?? null,
      rebootDismissedAt: parsed.dismissalExpired
        ? null
        : previous?.rebootDismissedAt ?? null,
      systemInfoUpdatedAt: now,
      isReachable: 1,
      lastSeenAt: now,
    })
    .where(eq(systems.id, systemId))
    .run();

  return parsed.needsReboot && previous?.needsReboot !== 1
    ? {
        systemId,
        systemName: previous?.name || `System #${systemId}`,
        packages: info.rebootRequiredFilePresent ? info.rebootRequiredPackages : [],
      }
    : undefined;
}

/**
 * The managers a new detection may keep when it gets no clear answer. A container
 * engine found on another machine does not count: a failed probe there would keep it
 * for good.
 */
export function previouslyDetectedManagers(system: {
  detectedPkgManagers: string | null;
  pkgManager?: string | null;
  pkgManagersFromOldTarget?: number | null;
} | null | undefined): string[] {
  const detected = normalizeStringListPreservingOrder(system?.detectedPkgManagers);
  // Older systems only have the single manager column; it counts as found, so a
  // detection that cannot finish does not take it away.
  const previous = detected.length === 0 && system?.pkgManager ? [system.pkgManager] : detected;
  return system?.pkgManagersFromOldTarget === 1 ? previous.filter((name) => !isContainerEngine(name)) : previous;
}

/**
 * Detects the system's package managers and stores what was found, also when that is
 * fewer than before or none. A manager whose detection could not finish keeps its
 * earlier answer, and the system is marked so its next check tries again: a manager
 * added since could otherwise go unnoticed for good. Nothing is stored if the system was
 * pointed at another machine meanwhile, as `conn` still leads to the old one.
 */
export async function detectAndStorePkgManager(
  systemId: number,
  sshManager: SSHConnectionManager,
  conn: Client,
  /** Receives each manager's detection, which the activity entry should show. */
  reporter?: StepReporter,
  signal?: AbortSignal | null,
): Promise<string[]> {
  const db = getDb();
  const system = getSystem(systemId);
  const route = system && connectionRouteKey(system);
  const detectedBefore = normalizeStringList(system?.detectedPkgManagers);
  const listedBefore = detectedBefore.length === 0 && system?.pkgManager ? [system.pkgManager] : detectedBefore;
  // Taken before detection runs, so a detection script changed meanwhile keeps the mark.
  const revision = currentDetectionRevision(system);
  const { detected, unanswered } = await detectPackageManagersWithScripts(
    systemId, sshManager, conn, previouslyDetectedManagers(system), system?.pkgManagerConfigs, reporter, signal,
  );
  if (signal?.aborted) throw new OperationCancelledError();
  const current = getSystem(systemId);
  if (system && current && connectionRouteKey(current) !== route) return [];

  db.update(systems)
    .set({
      pkgManager: detected[0] ?? null,
      detectedPkgManagers: JSON.stringify(detected),
      ...detectionState(unanswered.length > 0 || revision !== currentDetectionRevision(current)),
    })
    .where(eq(systems.id, systemId))
    .run();
  if (unanswered.length > 0) {
    logger.warn("Package manager detection did not finish; retrying at the next check", {
      systemId,
      unanswered,
    });
  }
  if (JSON.stringify(normalizeStringList(detected)) !== JSON.stringify(normalizeStringList(listedBefore))) {
    if (system) discardResultsOfInactiveManagers(systemId, getActivePkgManagers(system));
  }

  return detected;
}

/** The connection package managers are detected over. */
interface DetectionConnection {
  hostname: string;
  port: number;
  credentialId?: number | null;
  proxyJumpSystemId?: number | null;
  hostKeyVerificationEnabled?: boolean | number | null;
}

/** Tells machines apart as far as known. Without verifying its host key, another one can answer. */
function detectionConnectionKey(connection: DetectionConnection): string {
  const { hostname, port, credentialId, proxyJumpSystemId, hostKeyVerificationEnabled } = connection;
  return createHash("sha256").update(JSON.stringify([
    hostname, port, credentialId ?? null, proxyJumpSystemId ?? null,
    hostKeyVerificationEnabled !== false && hostKeyVerificationEnabled !== 0,
    proxyJumpChainKey({ proxyJumpSystemId }),
  ])).digest("hex");
}

/** Names a detection with these settings over this connection, to tell later whether it still applies. */
export function getDetectionRevision(
  system: Parameters<typeof currentDetectionRevision>[0],
  configs: string | null,
  connection: DetectionConnection,
): string {
  return `${currentDetectionRevision(system, configs)}:${detectionConnectionKey(connection)}`;
}

/**
 * Leaves out a detected list that was found over another connection than `target`, such as
 * when the system was pointed elsewhere while a form was open. The next check detects instead.
 */
function withoutForeignDetection<T extends {
  detectedPkgManagers?: string[];
  detectionRevision?: string;
  redetectPkgManagers?: boolean;
}>(data: T, target: DetectionConnection): T {
  const connection = data.detectionRevision?.split(":")[4];
  if (data.detectedPkgManagers === undefined || !connection || connection === detectionConnectionKey(target)) return data;
  return { ...data, detectedPkgManagers: undefined, detectionRevision: undefined, redetectPkgManagers: true };
}

/** A preview only settles detection if it used the settings and connection being saved. */
function packageManagerDetectionSettings(
  existing: ReturnType<typeof getSystem>,
  data: {
    pkgManagerConfigs?: PackageManagerConfigs | null;
    detectedPkgManagers?: string[];
    detectionRevision?: string;
    redetectPkgManagers?: boolean;
  },
  target: DetectionConnection,
) {
  const pkgManagerConfigs = data.pkgManagerConfigs === undefined
    ? existing?.pkgManagerConfigs ?? null
    : serializePackageManagerConfigs(data.pkgManagerConfigs, listPackageManagerDefinitions());
  const settings = data.pkgManagerConfigs === undefined ? {} : { pkgManagerConfigs };
  if (data.redetectPkgManagers) return { ...settings, ...detectionState(true) };
  if (data.detectedPkgManagers !== undefined) {
    const current = getDetectionRevision(existing, pkgManagerConfigs, target);
    return { ...settings, ...detectionState(data.detectionRevision !== current) };
  }
  if (existing && pkgManagerConfigs !== existing.pkgManagerConfigs && !sameDetectionConfigs(existing, pkgManagerConfigs)) {
    return { ...settings, ...detectionState(true) };
  }
  return settings;
}

/**
 * Whether the settings to save are the ones stored, once both are read the same way:
 * keys in any order, and APT's setting from the older column where it is missing.
 */
function sameDetectionConfigs(
  existing: NonNullable<ReturnType<typeof getSystem>>,
  pkgManagerConfigs: string | null,
): boolean {
  const definitions = listPackageManagerDefinitions();
  const stored = withLegacyAptAutoHide(
    parsePackageManagerConfigs(existing.pkgManagerConfigs, definitions),
    existing.autoHideKeptBackUpdates,
  );
  return stableStringify(stored ?? {}) === stableStringify(parsePackageManagerConfigs(pkgManagerConfigs, definitions) ?? {});
}

/** Whether the next check has to detect the system's package managers. */
export function needsPkgManagerDetection(system: {
  detectedPkgManagers: string | null;
  pkgManagersDetectionStale?: number | null;
}): boolean {
  return system.pkgManagersDetectionStale === 1 || !hasDetectedPkgManagers(system);
}

/** Whether a detection found at least one package manager for the system. */
export function hasDetectedPkgManagers(system: { detectedPkgManagers: string | null }): boolean {
  return normalizeStringList(system.detectedPkgManagers).length > 0;
}

/**
 * Resolve the sudo password for a system.
 * Uses the dedicated sudo password if set, otherwise falls back to the SSH password.
 */
export function getSudoPassword(system: Record<string, unknown>): string | undefined {
  const password = readSudoPassword(system);
  // Output is masked with every password read to be sent, so a command keeps
  // its password masked even if the credentials change while it runs.
  if (password && typeof system.id === "number") rememberSystemSecret(system.id, password);
  return password;
}

function readSudoPassword(system: Record<string, unknown>): string | undefined {
  const encryptor = getEncryptor();
  if (system.encryptedSudoPassword) {
    return encryptor.decrypt(system.encryptedSudoPassword as string);
  }
  if (typeof system.credentialId === "number") {
    const credential = resolveSystemCredential(system.credentialId);
    return credential?.authType === "password" && credential.encryptedPassword
      ? encryptor.decrypt(credential.encryptedPassword)
      : undefined;
  }
  if (system.authType === "password" && system.encryptedPassword) {
    return encryptor.decrypt(system.encryptedPassword as string);
  }
  return undefined;
}

export function markUnreachable(systemId: number): void {
  const db = getDb();
  db.update(systems)
    .set({ isReachable: -1 })
    .where(eq(systems.id, systemId))
    .run();
}

export function markReachabilityUnknown(systemId: number): void {
  getDb().update(systems).set({ isReachable: 0 }).where(eq(systems.id, systemId)).run();
}

export function getSystemWithUpdateCount(systemId: number) {
  const system = getSystem(systemId);
  if (!system) return null;

  const result = hiddenUpdateService.getVisibleUpdateSummary(systemId);

  return {
    ...system,
    updateCount: result.updateCount,
    securityCount: result.securityCount,
    keptBackCount: result.keptBackCount,
  };
}

export function listSystemsWithUpdateCounts() {
  const allSystems = listSystems();
  const summaries = hiddenUpdateService.getVisibleUpdateSummaries(
    allSystems.map((system) => system.id),
  );

  return allSystems.map((s) => {
    const result = summaries.get(s.id) ?? {
      updateCount: 0,
      securityCount: 0,
      keptBackCount: 0,
      updateCountsByManager: {},
    };
    return {
      ...s,
      updateCount: result.updateCount,
      securityCount: result.securityCount,
      keptBackCount: result.keptBackCount,
      updateCountsByManager: result.updateCountsByManager,
    };
  });
}

export function listVisibleSystemsWithUpdateCounts() {
  const allSystems = listVisibleSystems();
  const summaries = hiddenUpdateService.getVisibleUpdateSummaries(
    allSystems.map((system) => system.id),
  );

  return allSystems.map((s) => {
    const result = summaries.get(s.id) ?? {
      updateCount: 0,
      securityCount: 0,
      keptBackCount: 0,
      updateCountsByManager: {},
    };
    return {
      ...s,
      updateCount: result.updateCount,
      securityCount: result.securityCount,
      keptBackCount: result.keptBackCount,
      updateCountsByManager: result.updateCountsByManager,
    };
  });
}

function getNextSortOrder(): number {
  const db = getDb();
  const result = db
    .select({
      maxSortOrder: sql<number>`coalesce(max(${systems.sortOrder}), -1)`,
    })
    .from(systems)
    .get();

  return (result?.maxSortOrder ?? -1) + 1;
}

function getNextDashboardOrder(): number {
  const db = getDb();
  const result = db
    .select({
      maxDashboardOrder: sql<number>`coalesce(max(${systems.dashboardOrder}), 0)`,
    })
    .from(systems)
    .get();

  return (result?.maxDashboardOrder ?? -1) + 1;
}

export function listSystemsUsingProxyJump(systemId: number): Array<{ id: number; name: string }> {
  return getDb()
    .select({ id: systems.id, name: systems.name })
    .from(systems)
    .where(eq(systems.proxyJumpSystemId, systemId))
    .all();
}

/**
 * The systems reached through this one, directly or over further hops, that do not verify
 * host keys. Whoever controls this system's connection could answer in their place.
 */
export function listUnverifiedSystemsBehind(systemId: number) {
  const rows = getDb().select().from(systems).all();
  const behind = new Set([systemId]);
  for (const id of behind) {
    for (const row of rows) if (row.proxyJumpSystemId === id) behind.add(row.id);
  }
  behind.delete(systemId);
  return rows.filter((row) => behind.has(row.id) && row.hostKeyVerificationEnabled === 0);
}

export function validateProxyJumpConfiguration(
  proxyJumpSystemId: number | null,
  systemId?: number
): void {
  if (!proxyJumpSystemId) return;

  const seen = new Set<number>();
  if (systemId) seen.add(systemId);
  let currentId: number | null = proxyJumpSystemId;
  let depth = 0;

  while (currentId) {
    if (seen.has(currentId)) {
      throw new InvalidProxyJumpConfigurationError(
        "ProxyJump configuration contains a cycle."
      );
    }
    seen.add(currentId);
    depth++;
    if (depth > MAX_PROXY_JUMP_DEPTH) {
      throw new InvalidProxyJumpConfigurationError(
        `ProxyJump chain exceeds the maximum depth of ${MAX_PROXY_JUMP_DEPTH}.`
      );
    }

    const hop = getSystem(currentId);
    if (!hop) {
      throw new InvalidProxyJumpConfigurationError(
        "Selected ProxyJump system does not exist."
      );
    }

    currentId = hop.proxyJumpSystemId ?? null;
  }
}

export function getProxyJumpChain(
  system: { proxyJumpSystemId?: number | null } | null
): Array<{ id: number; name: string }> {
  if (!system?.proxyJumpSystemId) return [];

  const chain: Array<{ id: number; name: string }> = [];
  const seen = new Set<number>();
  let currentId: number | null = system.proxyJumpSystemId;
  let depth = 0;

  while (currentId) {
    if (seen.has(currentId) || depth >= MAX_PROXY_JUMP_DEPTH) break;
    seen.add(currentId);
    const hop = getSystem(currentId);
    if (!hop) break;
    chain.push({ id: hop.id, name: hop.name });
    currentId = hop.proxyJumpSystemId ?? null;
    depth++;
  }

  return chain;
}

export function persistTrustedHostKey(
  systemId: number,
  approvedHostKey: ApprovedHostKeyInput
): void {
  const existing = getSystem(systemId);
  getDb()
    .update(systems)
    .set({
      ...(existing
        ? machineStateResetFor(existing, { ...existing, trustedHostKeyFingerprintSha256: approvedHostKey.fingerprintSha256 })
        : {}),
      trustedHostKey: approvedHostKey.rawKey,
      trustedHostKeyAlgorithm: approvedHostKey.algorithm,
      trustedHostKeyFingerprintSha256: approvedHostKey.fingerprintSha256,
      hostKeyTrustedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    })
    .where(eq(systems.id, systemId))
    .run();
  if (existing && existing.trustedHostKeyFingerprintSha256 !== approvedHostKey.fingerprintSha256) {
    discardResultsOfOldTarget(systemId);
  }
}

export function clearTrustedHostKey(systemId: number): void {
  const existing = getSystem(systemId);
  getDb()
    .update(systems)
    .set({
      ...(existing ? machineStateResetFor(existing, { ...existing, trustedHostKeyFingerprintSha256: null }) : {}),
      trustedHostKey: null,
      trustedHostKeyAlgorithm: null,
      trustedHostKeyFingerprintSha256: null,
      hostKeyTrustedAt: null,
      rootUserBannerDismissed: 0,
      rootUserBannerDismissedHostKeyFingerprintSha256: null,
    })
    .where(eq(systems.id, systemId))
    .run();
  if (existing?.trustedHostKeyFingerprintSha256) discardResultsOfOldTarget(systemId);
}
