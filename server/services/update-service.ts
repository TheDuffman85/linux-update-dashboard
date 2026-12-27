import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { getDb } from "../db";
import { updateCache, updateHistory } from "../db/schema";
import {
  ConnectionSettingsChangedError,
  getSSHManager,
  isHostKeyAutoApproveEnabled,
  isSSHAuthenticationError,
  EXIT_MONITORING_LOST,
  EXIT_FILES_GONE,
  EXIT_CANCELLED,
  type PersistentCommandInfo,
  type PersistentCommandResult,
} from "../ssh/connection";
import { isContainerEngine } from "../../shared/containers";
import { watchtowerCleanup, watchtowerEnabled } from "../ssh/parsers/containers";
import { getParser, type ParsedUpdate } from "../ssh/parsers";
import type { CheckCommandResult } from "../ssh/parsers/types";
import { isValidPackageName, sudo, validatePackageName } from "../ssh/parsers/types";
import { MAX_SERVICES_PER_RESTART, isValidServiceName } from "../../shared/service-restart";
import { getDnfLikeEulaPromptMessage, hasDnfLikeEulaPrompt } from "../ssh/parsers/dnf";
import {
  isPkgManagerTurnedOff, watchPkgManagerTurnOffs, type PkgManagerTurnOffWatch, type TurnOffCounts,
} from "./active-pkg-managers";
import * as cacheService from "./cache-service";
import * as hiddenUpdateService from "./hidden-update-service";
import { reconcileKnownPins } from "./known-pin-service";
import * as installedPackageService from "./installed-package-service";
import { invalidatePackageInfoCache } from "./package-info-service";
import * as packageIssueService from "./package-manager-issue-service";
import * as systemService from "./system-service";
import * as outputStream from "./output-stream";
import { cleanSystemOutput, systemOutputCleaner } from "./output-masking";
import { logger } from "../logger";
import { sanitizeOutput, sanitizeCommand } from "../utils/sanitize";
import { clipOutput } from "../utils/clip-output";
import { resolveSecretInput, withSecretEnvNote } from "./package-manager-secret-service";
import { applyPackageOwnershipClaims } from "./package-ownership";
import type { SecretInput } from "../ssh/secret-input";
import {
  getManagerConfig,
  parsePackageManagerConfigs,
  type PackageManagerConfigs,
} from "../package-manager-configs";
import { getActivityHistoryLimit } from "./settings-service";
import { isPinnedUpdate, isSkippedByUpgradeAll } from "../../shared/pinned-updates";
import {
  clearActiveOperation as clearStoredActiveOperation,
  cancelActiveOperation as requestActiveOperationCancellation,
  getActiveOperation as getStoredActiveOperation,
  getAllActiveOperations as getStoredActiveOperations,
  getActiveOperationSignal,
  getReservation,
  isOperationCancelledError,
  setActiveOperation,
  throwIfActiveOperationCancelled,
  OperationCancelledError,
  renewActiveOperationSignal,
  type ActiveOperation,
} from "./active-operation-store";
import { requestNotificationRuntimeSystemSync } from "./notification-runtime-events";
import { processRebootRequiredResult, syncSystemNotificationHash } from "./notification-service";
import {
  buildMaintenanceCommand,
  getCustomCheckErrorMessage,
  getSystemCustomAction,
  resolveCustomActionSteps,
  isCustomPackageManager,
  listPackageManagerDefinitions,
  parseUpdatesWithScript,
  parseInstalledPackagesWithScript,
  resolveGroupUpgradeScript,
  requiresWatchtower,
  resolveRuntimeSteps,
  resolveScript,
  takesOnePackage,
  hasCustomRestartScript,
  type RuntimeScriptStep,
} from "./script-service";
import type { OutputRuleMatch } from "../../shared/output-rules";
import { OUTPUT_RULE_REGEX_TIMEOUT_MS, evaluateOutputRulesBounded } from "./output-rule-regex";

type VisibleCachedUpdate = ReturnType<typeof hiddenUpdateService.getVisibleCachedUpdates>[number];
export type DefaultUpgradeModeOverride = "standard" | "aggressive";
type OperationResult = {
  success: boolean;
  output: string;
  warning?: boolean;
  cancelled?: boolean;
  /** A pre- or post-upgrade script failed, so later systems in a rolling upgrade should wait. */
  hookFailed?: boolean;
  /** The dashboard lost track of the upgrade before it ended, so it may still be running on the host. */
  stateUnknown?: boolean;
};
type RebootResult = { success: boolean; message: string; blocked?: boolean; busy?: boolean; cancelled?: boolean };

export interface UpgradeAllCommandSnapshot {
  systemId: number;
  pkgManagers: string[];
  command: string | null;
  pkgManager: string;
  commands: Array<{ pkgManager: string; command: string }>;
}

interface QueuedUpgradeResumeState {
  historyId: number;
  pkgManager: string;
  command: string;
  persistentInfo: PersistentCommandInfo;
  preUpgradeUpdateCount: number;
  progress?: UpgradeProgress;
}

/** How an upgrade of everything went before the command that runs now, for a resumed one. */
export interface UpgradeProgress {
  failed: boolean;
  warning: boolean;
  outputs: string[];
  /** For a script that runs once for each package: the current one and those after it. */
  packages?: string[];
  /** How the current manager's commands before this one went. */
  finishedRuns?: FinishedRuns;
  /** The managers after the current one. A check after a reconnection can change what the update cache lists. */
  remainingManagers?: string[];
  /** Tells whether a manager was turned off since the upgrade started. */
  turnOffCounts?: TurnOffCounts;
}

/**
 * Kept apart from the activity steps, which also show what a check after a reconnection
 * ran, such as the scan for services to restart. Those say nothing about the upgrade.
 */
interface FinishedRuns {
  failed: boolean;
  warning: boolean;
  errors: string[];
  outputs: string[];
  stdouts: string[];
  /** How many upgrades the update cache does not reflect yet. */
  upgradedSinceCheck: number;
}

/** An available update that an upgrade of everything leaves out. */
export interface ExcludedPackage {
  pkgManager: string;
  packageName: string;
}

interface UpgradeAllExecutionOptions {
  defaultUpgradeModeOverride?: DefaultUpgradeModeOverride;
  excludedPackages?: ExcludedPackage[];
  /** Upgrades only the packages of these managers. An empty list upgrades nothing. */
  onlyPkgManagers?: string[];
  /** The managers an upgrade was queued for. Once it runs, it upgrades no others. */
  queuedPkgManagers?: string[];
  queuedHistoryId?: number;
  resume?: QueuedUpgradeResumeState;
  onStepStarted?: (input: {
    historyId: number;
    pkgManager: string;
    command: string;
    preUpgradeUpdateCount: number;
    progress: UpgradeProgress;
  }) => void;
  onPersistentInfo?: (input: {
    historyId: number;
    pkgManager: string;
    command: string;
    info: PersistentCommandInfo;
  }) => void;
  /** Continues a pre- or post-upgrade script that a dashboard restart interrupted. */
  resumeHook?: UpgradeHookProgress;
  /**
   * Warnings of a pre-upgrade script that finished before a restart interrupted the
   * upgrade itself, so the resumed upgrade still reports them.
   */
  preUpgradeWarnings?: string[];
  onHookProgress?: (progress: UpgradeHookProgress) => void;
}

/**
 * Enough to pick a script up again after a dashboard restart. The steps are a
 * snapshot, so editing the script in between cannot shift the step position.
 */
interface UpgradeHookProgressBase {
  steps: RuntimeScriptStep[];
  /** The step in progress, or `steps.length` once every step has finished. */
  stepIndex: number;
  /** Set once the step has started on the host. It keeps running under nohup. */
  persistentInfo: PersistentCommandInfo | null;
  /** Warnings of the steps that already finished, so a resumed script still reports them. */
  warnings?: string[];
}

export type UpgradeHookProgress =
  | (UpgradeHookProgressBase & {
      phase: "pre_upgrade";
      wasPostPending: boolean;
      /** As in UpgradeProgress. */
      turnOffCounts?: TurnOffCounts;
    })
  | (UpgradeHookProgressBase & {
      phase: "post_upgrade";
      upgradeResult: OperationResult;
      completion?: { recheck: boolean };
      /** The upgrade's last activity entry, which a resumed recheck adds its steps to. */
      historyId?: number;
    });

function withDefaultUpgradeModeOverride(
  configs: PackageManagerConfigs | null,
  override?: DefaultUpgradeModeOverride,
): PackageManagerConfigs | null {
  if (!override) return configs;
  return {
    ...(configs ?? {}),
    apt: {
      ...((configs?.apt ?? {}) as object),
      defaultUpgradeMode: override === "aggressive" ? "full-upgrade" : "upgrade",
    },
    dnf: {
      ...((configs?.dnf ?? {}) as object),
      defaultUpgradeMode: override === "aggressive" ? "distro-sync" : "upgrade",
    },
  };
}

/**
 * Ends a system's active operation. Cached package details are dropped first, so a
 * browser that sees the operation end also gets a new details version and reads the
 * host again instead of showing versions the operation may have replaced.
 */
function clearActiveOperation(systemId: number): void {
  invalidatePackageInfoCache(systemId);
  clearStoredActiveOperation(systemId);
}

export function getActiveOperation(systemId: number): ActiveOperation | null {
  return getStoredActiveOperation(systemId);
}

export function getAllActiveOperations(): ReadonlyMap<number, ActiveOperation> {
  return getStoredActiveOperations();
}

export function cancelActiveOperation(systemId: number): boolean {
  return requestActiveOperationCancellation(systemId);
}

export { isOperationCancelledError };

export interface LastCheckSummary {
  status: "success" | "warning" | "failed";
  error: string | null;
  startedAt: string;
  completedAt: string | null;
}

export function getLatestCompletedChecks(systemIds: number[]): Map<number, LastCheckSummary> {
  const uniqueIds = Array.from(
    new Set(systemIds.filter((systemId) => Number.isInteger(systemId) && systemId > 0)),
  );
  if (uniqueIds.length === 0) return new Map();

  const rows = getDb()
    .select({
      systemId: updateHistory.systemId,
      status: updateHistory.status,
      error: updateHistory.error,
      startedAt: updateHistory.startedAt,
      completedAt: updateHistory.completedAt,
      id: updateHistory.id,
    })
    .from(updateHistory)
    .where(
      and(
        inArray(updateHistory.systemId, uniqueIds),
        eq(updateHistory.action, "check"),
        ne(updateHistory.status, "started"),
      ),
    )
    .orderBy(desc(updateHistory.startedAt), desc(updateHistory.id))
    .all();

  const latestChecks = new Map<number, LastCheckSummary>();
  for (const row of rows) {
    if (latestChecks.has(row.systemId)) continue;
    if (row.status !== "success" && row.status !== "warning" && row.status !== "failed") continue;
    latestChecks.set(row.systemId, {
      status: row.status,
      error: row.error,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
    });
  }

  // What went wrong in the last check of a package manager also counts when the entry above does
  // not cover it: a check limited to others says nothing about it, and the check that follows an
  // upgrade or autoremove has no entry of its own.
  for (const [systemId, checks] of cacheService.getPkgManagerChecksBySystem(uniqueIds)) {
    const latest = latestChecks.get(systemId);
    if (latest?.status === "failed") continue;
    const others = Object.values(checks).filter(({ error, checkedAt }) =>
      error && !(latest && checkedAt >= latest.startedAt && checkedAt <= (latest.completedAt ?? checkedAt))
      && !latest?.error?.includes(error));
    if (others.length === 0) continue;
    const { checkedAt } = others[0];
    latestChecks.set(systemId, {
      ...(latest ?? { startedAt: checkedAt, completedAt: checkedAt }),
      status: "warning",
      error: [latest?.error, ...others.map((check) => check.error)].filter(Boolean).join("\n\n"),
    });
  }

  return latestChecks;
}

export function getLatestCompletedCheck(systemId: number): LastCheckSummary | null {
  return getLatestCompletedChecks([systemId]).get(systemId) ?? null;
}

export function pruneHistoryForSystem(systemId: number, limit = getActivityHistoryLimit()): void {
  if (!Number.isInteger(systemId) || systemId <= 0 || !Number.isInteger(limit) || limit < 1) {
    return;
  }

  const latestCompletedCheckId = getDb()
    .select({ id: updateHistory.id })
    .from(updateHistory)
    .where(
      and(
        eq(updateHistory.systemId, systemId),
        eq(updateHistory.action, "check"),
        ne(updateHistory.status, "started"),
      ),
    )
    .orderBy(desc(updateHistory.startedAt), desc(updateHistory.id))
    .get()?.id ?? null;

  getDb().run(sql`
    DELETE FROM update_history
    WHERE system_id = ${systemId}
      ${latestCompletedCheckId !== null
        ? sql`AND id != ${latestCompletedCheckId}`
        : sql``}
      AND id NOT IN (
        SELECT id
        FROM update_history
        WHERE system_id = ${systemId}
        ORDER BY started_at DESC, id DESC
        LIMIT ${limit}
      )
  `);
}

export function pruneHistoryToConfiguredLimit(): void {
  const rows = getDb()
    .select({ systemId: updateHistory.systemId })
    .from(updateHistory)
    .groupBy(updateHistory.systemId)
    .all();

  const limit = getActivityHistoryLimit();
  for (const row of rows) {
    pruneHistoryForSystem(row.systemId, limit);
  }
}

// Per-system locks using a simple promise-based mutex
const systemLocks = new Map<number, Promise<void>>();

async function withLock<T>(
  systemId: number,
  fn: () => Promise<T>
): Promise<T> {
  // Wait for any existing lock
  while (systemLocks.has(systemId)) {
    await systemLocks.get(systemId);
  }

  let resolve: () => void;
  const lock = new Promise<void>((r) => {
    resolve = r;
  });
  systemLocks.set(systemId, lock);

  try {
    return await fn();
  } finally {
    // Checks, upgrades, repairs, and other operations can all change packages, and
    // not every manager has an inventory script whose refresh would clear the details.
    invalidatePackageInfoCache(systemId);
    systemLocks.delete(systemId);
    resolve!();
  }
}

export const SYSTEM_BUSY_MESSAGE = "An operation is already queued or running on this system";

/**
 * The result an action that changes a system gives on a read-only one. Checked
 * under the lock, so a system made read-only while the action waited stays untouched.
 */
function readOnlyResult(systemId: number): OperationResult | null {
  if (!systemService.isSystemReadOnly(systemId)) return null;
  return { success: false, output: systemService.READ_ONLY_SYSTEM_MESSAGE };
}

// Reconnection settings for when SSH drops during an upgrade
const RECONNECT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const RECONNECT_INTERVAL_MS = 15 * 1000;     // retry every 15 seconds
// Stops following a remote command that never finishes across repeated drops.
const RECONNECT_MONITORING_LIMIT_MS = 6 * 60 * 60 * 1000;

function isExpectedRebootDisconnect(message: string): boolean {
  return /ECONNRESET|connection reset|SSH connection (?:closed|ended)|connection (?:closed|ended)|\bclosed\b|\bended\b/i.test(message);
}

interface ReconnectionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  serverRebooted: boolean;
  /** Monitoring ended without confirming that the remote command stopped. */
  timedOut?: boolean;
  persistentInfo?: PersistentCommandInfo;
  /** What the check that inferred the result after a reboot ran to prepare, such as system info. */
  recheckSteps?: ActivityStep[];
  /** That check succeeded, so the update cache reflects the upgrade. */
  rechecked?: boolean;
}

export type ActivityStepStatus = "success" | "warning" | "failed" | "started" | "cancelled";

export interface ActivityStep {
  label: string | null;
  pkgManager: string;
  command: string;
  output: string | null;
  error: string | null;
  status: ActivityStepStatus;
  startedAt?: string | null;
  completedAt?: string | null;
}

const STEP_OUTPUT_LIMIT = 5000;
const STEP_ERROR_LIMIT = 2000;

function getCurrentTimestamp(): string {
  return new Date().toISOString().replace("T", " ").replace("Z", "");
}

function getCancellationSignal(systemId: number): AbortSignal | null {
  return getActiveOperationSignal(systemId);
}

function isCancelledResult(exitCode: number): boolean {
  return exitCode === EXIT_CANCELLED;
}

function createCancelledError(): OperationCancelledError {
  return new OperationCancelledError("Operation cancelled");
}

function setActiveOperationPhase(systemId: number, phase: ActiveOperation["phase"]): void {
  const current = getStoredActiveOperation(systemId);
  if (!current || !phase) return;
  setActiveOperation(systemId, { ...current, phase });
}

function setActiveOperationPersistentInfo(
  systemId: number,
  info: PersistentCommandInfo,
): void {
  const current = getStoredActiveOperation(systemId);
  if (!current) return;
  setActiveOperation(systemId, {
    ...current,
    remotePid: info.pid,
    remoteLogFile: info.logFile,
    remoteExitFile: info.exitFile,
  });
}

/**
 * Prepares text for an activity entry: `clean` sanitizes it and masks the sudo
 * password (see sanitizeAndMask), then it is clipped. Masking before clipping
 * keeps a cut from leaving part of the password.
 */
function storedText(text: string, clean: (text: string) => string, limit: number): string {
  return clipOutput(clean(text), limit);
}

/** Output for an activity entry of the system, shortened to the stored length. */
function clipForHistory(systemId: number, text: string, limit: number): string {
  return storedText(text, systemOutputCleaner(systemId), limit);
}

/** Shortens an error to the stored length, keeping its end. */
function clipErrorForHistory(systemId: number, value: string | null | undefined): string | undefined {
  return value == null ? undefined : clipForHistory(systemId, value, STEP_ERROR_LIMIT);
}

function trimSanitizedOutput(
  value: string | null | undefined,
  limit: number,
  mask: (text: string) => string,
): string | null {
  if (!value) return null;
  return storedText(value, mask, limit) || null;
}

function serializeActivitySteps(
  steps: ActivityStep[] | undefined,
  /** Sanitizes the text and masks the sudo password. */
  mask: (text: string) => string,
): string | null {
  if (!steps?.length) return null;
  return JSON.stringify(
    steps.map((step) => ({
      label: step.label ?? null,
      pkgManager: step.pkgManager,
      command: sanitizeCommand(step.command),
      output: trimSanitizedOutput(step.output, STEP_OUTPUT_LIMIT, mask),
      error: trimSanitizedOutput(step.error, STEP_ERROR_LIMIT, mask),
      status: step.status,
      startedAt: step.startedAt ?? null,
      completedAt: step.completedAt ?? null,
    }))
  );
}

function createActivityStep(step: ActivityStep): ActivityStep {
  return {
    label: step.label ?? null,
    pkgManager: step.pkgManager,
    command: step.command,
    output: step.output ?? null,
    error: step.error ?? null,
    status: step.status,
    startedAt: step.startedAt ?? null,
    completedAt: step.completedAt ?? null,
  };
}

function createSingleStepHistory(step: ActivityStep): ActivityStep[] {
  return [createActivityStep(step)];
}

type PublishMessage = (message: outputStream.WsMessage) => void;

/** Keep arrival order for output rules. A credential can span two chunks of
 * one stream with a chunk of the other stream in between. Clean each stream
 * independently before showing or storing such output. */
function captureCommandOutput(
  systemId: number,
  publish: PublishMessage = (message) => outputStream.publish(systemId, message),
) {
  const streams = { stdout: "", stderr: "" };
  let raw = "";
  return {
    onData(chunk: string, stream: "stdout" | "stderr") {
      raw += chunk;
      streams[stream] += chunk;
      publish({ type: "output", data: chunk, stream });
    },
    get raw() { return raw; },
    forDisplay(fallback: string) {
      if (!raw) return fallback;
      if (!streams.stdout || !streams.stderr) return raw;
      const clean = systemOutputCleaner(systemId);
      const stdout = clean(streams.stdout);
      const stderr = clean(streams.stderr);
      // Retain original ordering when neither stream needed redaction.
      return stdout === streams.stdout && stderr === streams.stderr ? raw : stdout + stderr;
    },
  };
}

/** Adds the commands that prepare a check, such as system info, the service restart scans, and detection, to an activity entry. */
function systemInfoStepRecorder(
  steps: ActivityStep[],
  publish: PublishMessage,
  /** Also receives the steps, for an operation whose own entry should show them. */
  extra?: ActivityStep[],
): systemService.SystemInfoStepReporter {
  return {
    started: (step) => {
      publish({ type: "started", command: step.command, pkgManager: step.pkgManager ?? "system", startedAt: step.startedAt });
      publish({ type: "phase", phase: step.label });
    },
    finished: (step) => {
      // The live view counts a step as a success once the next one starts, so
      // a problem must be published for it to match the stored entry.
      if (step.status === "failed" && step.error) publish({ type: "error", message: step.error });
      else if (step.status === "warning" && step.error) publish({ type: "warning", message: step.error });
      // The operation publishes cancellation once when it ends.
      const activityStep = createActivityStep({ ...step, pkgManager: step.pkgManager ?? "system" });
      steps.push(activityStep);
      extra?.push(activityStep);
    },
  };
}

/**
 * Runs the silent check that follows an operation and adds what it ran to
 * prepare to the operation's entry, also when the check is cancelled: what ran
 * before the cancellation still ran.
 */
async function recheckIntoEntry(systemId: number, historyId: number | null | undefined): Promise<void> {
  const recheckSteps: ActivityStep[] = [];
  try {
    await checkUpdatesUnlocked(systemId, true, { recheckSteps });
  } finally {
    appendActivitySteps(historyId, recheckSteps);
  }
}

/** Adds steps to a finished activity entry, such as those of the check that followed it. */
function appendActivitySteps(historyId: number | null | undefined, steps: ActivityStep[]): void {
  if (historyId == null || steps.length === 0) return;
  const db = getDb();
  const row = db.select({ steps: updateHistory.steps, systemId: updateHistory.systemId }).from(updateHistory)
    .where(eq(updateHistory.id, historyId)).get();
  // Pruned meanwhile.
  if (!row) return;
  const existing = parseJsonArray(row.steps);
  const added = JSON.parse(serializeActivitySteps(steps, systemOutputCleaner(row.systemId)) ?? "[]") as unknown[];
  db.update(updateHistory)
    .set({ steps: JSON.stringify([...existing, ...added]), completedAt: getCurrentTimestamp() })
    .where(eq(updateHistory.id, historyId))
    .run();
}

function parseJsonArray(value: string | null): unknown[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Reports a rule whose pattern ran out of time, live and in the server log. */
function slowRuleReporter(systemId: number, publish: PublishMessage): (ruleNumber: number) => void {
  return (ruleNumber) => {
    const message = `Output rule ${ruleNumber} took longer than ${OUTPUT_RULE_REGEX_TIMEOUT_MS} ms to match and was skipped. Simplify its patterns.`;
    logger.warn("Output rule timed out", { systemId, ruleNumber });
    publish({ type: "warning", message });
  };
}

/**
 * Applies the output rules of a step that ran as its own command. Results that are
 * not a real exit status, such as an unknown result after a reboot, are never matched.
 */
function matchStepOutputRules(
  step: RuntimeScriptStep | undefined,
  index: number,
  exitCode: number,
  output: string,
  onSlowRule: (ruleNumber: number) => void,
): OutputRuleMatch | null {
  if (!step?.outputRules?.length || exitCode < 0) return null;
  return evaluateOutputRulesBounded(step.outputRules, {
    exitCode,
    output,
    step: { index, label: step.label },
  }, onSlowRule);
}

function outputRuleFailureMessage(match: OutputRuleMatch, exitCode: number, fallback: string): string {
  if (match.message) return match.message;
  return exitCode === 0 ? `Output rule ${match.ruleNumber} marked the result as failed.` : fallback;
}

function outputRuleWarningMessage(match: OutputRuleMatch, exitCode: number, fallback?: string | null): string {
  if (match.message) return match.message;
  if (fallback) return fallback;
  return exitCode === 0
    ? `Output rule ${match.ruleNumber} marked the result as a warning.`
    : `Command exited with code ${exitCode}. Output rule ${match.ruleNumber} marked the result as a warning.`;
}

interface CommandOutcome {
  status: "success" | "warning" | "failed";
  /** The error for failures and the warning text for warnings. */
  message: string | null;
}

/**
 * Classifies a maintenance command whose steps ran as one command. Its rules apply
 * to the combined output and the final exit code. Without a matching rule, exit code
 * 0 succeeds and anything else fails with the default error.
 */
function resolveCommandOutcome(
  steps: RuntimeScriptStep[],
  result: { exitCode: number; inferred: boolean; output: string },
  defaultError: () => string,
  onSlowRule: (ruleNumber: number) => void,
): CommandOutcome {
  const match = result.inferred || result.exitCode < 0
    ? null
    : evaluateOutputRulesBounded(
        steps[0]?.outputRules,
        { exitCode: result.exitCode, output: result.output },
        onSlowRule,
      );
  if (!match) {
    return result.exitCode === 0
      ? { status: "success", message: null }
      : { status: "failed", message: defaultError() };
  }
  if (match.outcome === "failed") {
    return { status: "failed", message: outputRuleFailureMessage(match, result.exitCode, defaultError()) };
  }
  if (match.outcome === "warning") {
    return { status: "warning", message: outputRuleWarningMessage(match, result.exitCode) };
  }
  return { status: "success", message: null };
}

function appendLine(text: string, line: string | null): string {
  if (!line) return text;
  if (!text) return line;
  return `${text}${text.endsWith("\n") ? "" : "\n"}${line}`;
}

interface UpgradeCommandOutcome {
  success: boolean;
  /** Status of the command's activity row. */
  status: "success" | "warning" | "failed";
  /** The error, or the warning text, shown on the activity step. */
  stepError: string | null;
  /** This manager's part of the operation output. */
  output: string;
}

/** Classifies an upgrade or autoremove command and records a package-manager issue when it failed. */
function classifyMaintenanceCommand(args: {
  systemId: number;
  pmName: string;
  steps: RuntimeScriptStep[];
  stdout: string;
  stderr: string;
  exitCode: number;
  combinedOutput: string;
  ruleOutput: string;
  /** The result was guessed from the update count after a reboot, so there is no real exit status. */
  inferred: boolean;
  reconnectionUsed: boolean;
}): UpgradeCommandOutcome {
  const { systemId, pmName, stdout, stderr, combinedOutput } = args;
  // Output rules cannot confirm a stop when the process group is still active.
  if (args.exitCode === EXIT_MONITORING_LOST) {
    return { success: false, status: "failed", stepError: stderr, output: `[${pmName}] ${stderr}` };
  }
  const outcome = resolveCommandOutcome(
    args.steps,
    { exitCode: args.exitCode, inferred: args.inferred, output: args.ruleOutput },
    () => formatUpgradeFailureOutput(pmName, stdout, stderr, combinedOutput),
    slowRuleReporter(systemId, (message) => outputStream.publish(systemId, message)),
  );
  if (outcome.status === "failed") {
    recordPackageManagerIssueFromFailure(
      systemId,
      pmName,
      `${stdout}\n${stderr}\n${combinedOutput}\n${outcome.message ?? ""}`,
    );
    return { success: false, status: "failed", stepError: outcome.message, output: `[${pmName}] ${outcome.message}` };
  }
  const skips = isContainerEngine(pmName) ? stdout.match(/^Watchtower skipped .+$/gm)?.join("\n") : null;
  const ruleWarning = outcome.status === "warning" ? outcome.message : null;
  const warning = ruleWarning || skips || null;
  if (warning) outputStream.publish(systemId, { type: "warning", message: warning });
  return {
    success: true,
    status: warning || args.reconnectionUsed ? "warning" : "success",
    stepError: warning,
    output: `[${pmName}] ${appendLine(stdout, ruleWarning)}`,
  };
}

/** The value of LUDASH_UPGRADE_RESULT for a finished upgrade. */
function upgradeResultEnv(result: OperationResult): string {
  if (result.cancelled) return "cancelled";
  if (!result.success) return "failed";
  return result.warning ? "warning" : "success";
}

function formatUpgradeFailureOutput(
  pkgManager: string,
  stdout: string,
  stderr: string,
  combinedOutput: string,
): string {
  const rawError = stderr || stdout || combinedOutput || "Upgrade failed";
  if ((pkgManager === "dnf" || pkgManager === "yum") && hasDnfLikeEulaPrompt(combinedOutput)) {
    return `${rawError}\n\n${getDnfLikeEulaPromptMessage(pkgManager)}`;
  }
  return rawError;
}

function recordPackageManagerIssueFromFailure(
  systemId: number,
  pkgManager: string,
  output: string,
): void {
  const detectedIssue = detectPackageManagerIssue(systemId, pkgManager, output);
  if (!detectedIssue) return;
  packageIssueService.upsertPackageManagerIssue(systemId, detectedIssue);
}

function detectPackageManagerIssue(
  systemId: number,
  pkgManager: string,
  output: string,
): packageIssueService.PackageManagerIssueInput | null {
  const builtinIssue = packageIssueService.detectPackageManagerIssue(pkgManager, output);
  if (builtinIssue) return builtinIssue;

  const manager = listPackageManagerDefinitions().find((entry) => entry.name === pkgManager);
  if (!manager || manager.builtin) return null;
  const repairScript = resolveScript(systemId, "repair_issue", pkgManager);
  return packageIssueService.detectCustomPackageManagerIssue(
    pkgManager,
    manager.label,
    repairScript?.parserConfig,
    output,
  );
}

function getSystemPackageManagerConfigs(system: {
  pkgManagerConfigs?: string | null;
}): PackageManagerConfigs | null {
  return parsePackageManagerConfigs(system.pkgManagerConfigs ?? null, listPackageManagerDefinitions());
}

export type UpgradeAllOperation = "upgrade_all" | "full_upgrade_all";

/**
 * The managers with known updates, or else the first active one. An upgrade that was queued
 * keeps to `queuedPkgManagers` and has none if their updates are gone: another manager must
 * not run in place of one that was turned off meanwhile.
 */
function getUpgradeAllPkgManagers(
  systemId: number,
  system: Parameters<typeof systemService.getActivePkgManagers>[0],
  onlyPkgManagers?: string[],
  queuedPkgManagers?: string[],
): string[] {
  const db = getDb();
  const cachedManagers = db
    .selectDistinct({ pkgManager: updateCache.pkgManager })
    .from(updateCache)
    .where(eq(updateCache.systemId, systemId))
    .all()
    .map((r) => r.pkgManager);

  const managers = queuedPkgManagers
    ? cachedManagers.filter((manager) => queuedPkgManagers.includes(manager))
    : cachedManagers.length > 0
      ? cachedManagers
      : systemService.getActivePkgManagers(system).slice(0, 1);
  return onlyPkgManagers ? managers.filter((manager) => onlyPkgManagers.includes(manager)) : managers;
}

function isAptFullUpgrade(operation: UpgradeAllOperation, configs: PackageManagerConfigs | null): boolean {
  return operation === "full_upgrade_all" || configs?.apt?.defaultUpgradeMode === "full-upgrade";
}

/**
 * The packages left to upgrade for each manager that has excluded ones. Those managers
 * upgrade by name, so what upgrading everything skips anyway is left out here as well.
 * Managers without excluded packages are not listed and upgrade everything as usual.
 */
function getRemainingPackages(
  systemId: number,
  operation: UpgradeAllOperation,
  configs: PackageManagerConfigs | null,
  excludedPackages: ExcludedPackage[] = [],
): Map<string, VisibleCachedUpdate[]> {
  const remaining = new Map<string, VisibleCachedUpdate[]>();
  if (excludedPackages.length === 0) return remaining;
  const excludedNames = new Map<string, Set<string>>();
  for (const { pkgManager, packageName } of excludedPackages) {
    remaining.set(pkgManager, []);
    excludedNames.set(pkgManager, (excludedNames.get(pkgManager) ?? new Set()).add(packageName));
  }
  const fullUpgrade = isAptFullUpgrade(operation, configs);
  for (const update of hiddenUpdateService.getVisibleCachedUpdates(systemId)) {
    if (excludedNames.get(update.pkgManager)?.has(update.packageName)) continue;
    if (isSkippedByUpgradeAll(update, fullUpgrade)) continue;
    remaining.get(update.pkgManager)?.push(update);
  }
  return remaining;
}

function uniquePackageNames(updates: VisibleCachedUpdate[]): string[] {
  return Array.from(new Set(updates.map((update) => update.packageName)));
}

type UpgradeAllSelection =
  Pick<UpgradeAllExecutionOptions, "defaultUpgradeModeOverride" | "excludedPackages" | "onlyPkgManagers"> & { operation?: UpgradeAllOperation };

export function getUpgradeAllCommandSnapshot(
  systemId: number,
  options?: UpgradeAllSelection,
): UpgradeAllCommandSnapshot {
  const system = systemService.getSystem(systemId);
  if (!system) {
    return { systemId, pkgManagers: [], command: null, pkgManager: "system", commands: [] };
  }
  const pkgManagerConfigs = withDefaultUpgradeModeOverride(
    getSystemPackageManagerConfigs(system),
    options?.defaultUpgradeModeOverride,
  );
  const operation = options?.operation ?? "upgrade_all";
  const remaining = getRemainingPackages(systemId, operation, pkgManagerConfigs, options?.excludedPackages);
  const pkgManagers = getUpgradeAllPkgManagers(systemId, system, options?.onlyPkgManagers)
    .filter((pmName) => remaining.get(pmName)?.length !== 0);
  const commands = pkgManagers.flatMap((pmName) => {
    const updates = remaining.get(pmName);
    const command = describeUpgradeRuns(resolveUpgradeAllRuns(
      systemId,
      operation,
      pmName,
      getManagerConfig(pkgManagerConfigs, pmName),
      updates && uniquePackageNames(updates),
    ));
    return command ? [{ pkgManager: pmName, command }] : [];
  });
  return {
    systemId,
    pkgManagers,
    command: commands.map((entry) => entry.command).join(" && ") || null,
    pkgManager: commands.map((entry) => entry.pkgManager).join(",") || pkgManagers.join(",") || "system",
    commands,
  };
}

/** Refuses excluded packages that leave a system nothing to upgrade, or that a manager cannot leave out. */
export function validateExcludedPackages(
  systemId: number,
  options: UpgradeAllSelection,
): void {
  if (!options.excludedPackages?.length) return;
  const name = systemService.getSystem(systemId)?.name ?? `System ${systemId}`;
  const { pkgManagers, commands } = getUpgradeAllCommandSnapshot(systemId, options);
  if (pkgManagers.length === 0) {
    throw new Error(`${name}: no updates are left to upgrade`);
  }
  // A package name that cannot be used only fails that manager's upgrade once it runs.
  const hasInvalidName = (pmName: string) =>
    !!resolveScript(systemId, "upgrade_selected", pmName) &&
    getVisiblePackageNames(systemId, pmName).some((name) => !isValidPackageName(name) &&
      !options.excludedPackages!.some((entry) => entry.pkgManager === pmName && entry.packageName === name));
  const unsupported = pkgManagers.find((pmName) =>
    options.excludedPackages!.some((entry) => entry.pkgManager === pmName) &&
    !commands.some((entry) => entry.pkgManager === pmName) &&
    !hasInvalidName(pmName));
  if (unsupported) {
    throw new Error(`${name}: ${unsupported} cannot leave out single updates, as it has no command to upgrade selected packages`);
  }
}

interface SelectedPackageUpgradeResolution {
  packageNames: string[];
  updates: VisibleCachedUpdate[];
}

function normalizeRequestedPackageNames(packageNames: string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const raw of packageNames) {
    const safeName = validatePackageName(raw);
    if (seen.has(safeName)) continue;
    seen.add(safeName);
    normalized.push(safeName);
  }

  return normalized;
}

function resolveSelectedPackageUpgrades(
  systemId: number,
  packageNames: string[],
  onlyPkgManager?: string,
): SelectedPackageUpgradeResolution {
  const normalizedNames = normalizeRequestedPackageNames(packageNames);
  if (normalizedNames.length === 0) {
    throw new Error("At least one package name is required");
  }

  const visibleUpdates = hiddenUpdateService.getVisibleCachedUpdates(systemId)
    .filter((update) => !onlyPkgManager || update.pkgManager === onlyPkgManager);
  const requestedNameSet = new Set(normalizedNames);
  const selectedUpdates = visibleUpdates.filter((update) => requestedNameSet.has(update.packageName));
  const availableNameSet = new Set(selectedUpdates.map((update) => update.packageName));
  const missingNames = normalizedNames.filter((packageName) => !availableNameSet.has(packageName));

  if (missingNames.length > 0) {
    throw new Error(
      `Selected package updates are no longer available: ${missingNames.join(", ")}`,
    );
  }

  // The selection API identifies packages by name alone. An engine and an OS
  // manager can both have an update called e.g. "nginx".
  const containerUpdates = selectedUpdates.filter(update => isContainerEngine(update.pkgManager));
  if (containerUpdates.length) {
    const system = systemService.getSystem(systemId);
    const configs = system && getSystemPackageManagerConfigs(system);
    const active = system ? systemService.getActivePkgManagers(system) : [];
    for (const pkgManager of new Set(containerUpdates.map(update => update.pkgManager))) {
      if (!active.includes(pkgManager) || (!watchtowerEnabled(configs?.[pkgManager])
        && requiresWatchtower(resolveScript(systemId, "upgrade_selected", pkgManager)))) {
        throw new Error(`Watchtower is disabled for ${pkgManager}. Check for updates again.`);
      }
    }
    for (const { packageName, pkgManager } of containerUpdates) {
      if (selectedUpdates.some(other => other.packageName === packageName && other.pkgManager !== pkgManager)) {
        throw new Error(`Multiple managers have an update named ${packageName}. The container cannot be selected unambiguously.`);
      }
    }
  }

  const pinnedNames = Array.from(new Set(
    selectedUpdates.filter(isPinnedUpdate).map((update) => update.packageName),
  ));
  if (pinnedNames.length > 0) {
    throw new Error(
      `Selected packages are pinned or held on this system and cannot be upgraded individually: ${pinnedNames.join(", ")}`,
    );
  }

  return {
    packageNames: normalizedNames,
    updates: selectedUpdates,
  };
}

export function validateSelectedPackageUpgradeRequest(
  systemId: number,
  packageNames: string[],
  onlyPkgManager?: string,
): { packageNames: string[] } {
  const resolved = resolveSelectedPackageUpgrades(systemId, packageNames, onlyPkgManager);
  return { packageNames: resolved.packageNames };
}

/**
 * When SSH monitoring is lost during an upgrade (e.g. server rebooted),
 * attempt to reconnect and determine the actual result.
 */
function resolveSecretInputForRedaction(
  system: Parameters<typeof resolveSecretInput>[0],
  pkgManager: string,
  usesWatchtower: boolean,
): SecretInput | null {
  try {
    return resolveSecretInput(system, pkgManager, usesWatchtower);
  } catch {
    return null;
  }
}

/**
 * Why an upgrade left no result. `currentBootId` must come from the check that
 * followed it: a check that collects no boot ID keeps the stored one, which
 * would hide a reboot.
 */
function describeMissingResult(previousBootId: string | undefined, currentBootId: string | undefined): string {
  if (!previousBootId || !currentBootId) {
    return "The upgrade left no result. The server may have rebooted.";
  }
  return previousBootId === currentBootId
    ? "The upgrade left no result, although the server did not reboot."
    : "Server rebooted during upgrade.";
}

async function attemptReconnection(
  systemId: number,
  persistentInfo: PersistentCommandInfo,
  preUpgradeUpdateCount: number,
  onData: (chunk: string, stream: "stdout" | "stderr") => void,
  secretInput: SecretInput | null = null,
  /** The manager being upgraded, to infer a missing result from the updates that are left. */
  pkgManager: string | null = null,
): Promise<ReconnectionResult> {
  const system = systemService.getSystem(systemId);
  if (!system) {
    return { exitCode: -1, stdout: "", stderr: "System not found during reconnection", serverRebooted: false };
  }

  const sshManager = getSSHManager();
  const signal = getCancellationSignal(systemId);
  const stopUnconfirmed = (exitCode = EXIT_CANCELLED): ReconnectionResult => {
    const message = "Could not confirm cancellation. The remote command may still be running. Check the host before starting another upgrade.";
    outputStream.publish(systemId, { type: "warning", message });
    return { exitCode, stdout: "", stderr: message, serverRebooted: false, timedOut: true };
  };

  const settingsChanged = (): ReconnectionResult => {
    const message = "The connection settings of the system changed, so the command running on it can no longer be followed. It may still be running on the remote system.";
    outputStream.publish(systemId, { type: "warning", message });
    return { exitCode: -1, stdout: "", stderr: message, serverRebooted: false, timedOut: true };
  };
  const route = systemService.connectionRouteKey(system);

  outputStream.publish(systemId, {
    type: "warning",
    message: signal?.aborted ? "Checking whether the remote command stopped..." : "SSH connection lost. Attempting to reconnect...",
  });
  outputStream.publish(systemId, { type: "phase", phase: "reconnecting" });

  const monitoringStartTime = Date.now();
  let startTime = monitoringStartTime;
  let attempt = 0;
  const maxAttempts = Math.ceil(RECONNECT_TIMEOUT_MS / RECONNECT_INTERVAL_MS);

  while (Date.now() - startTime < RECONNECT_TIMEOUT_MS) {
    attempt++;
    await waitForRetry(RECONNECT_INTERVAL_MS, signal);
    // Cancelling gets one immediate try to stop the command, not a wait for the host.
    const finalAttempt = !!signal?.aborted;

    const elapsed = Math.round((Date.now() - startTime) / 1000);
    outputStream.publish(systemId, {
      type: "output",
      data: `Reconnection attempt ${attempt}/${maxAttempts}... (${elapsed}s elapsed)\n`,
      stream: "stderr",
    });

    let conn;
    try {
      conn = await sshManager.connect(system as Record<string, unknown>, {
        systemId,
      });
    } catch (error) {
      if (finalAttempt) return stopUnconfirmed();
      // Every further attempt would fail the same way.
      if (error instanceof ConnectionSettingsChangedError) return settingsChanged();
      // Connection failed — server still down, keep retrying
      continue;
    }

    try {
      const result = await sshManager.resumePersistentCommand(
        conn,
        persistentInfo,
        3600,
        onData,
        { secretInput, signal },
      );

      if (result.exitCode === EXIT_MONITORING_LOST) {
        // The command is still running, so this is not a result. Reaching the
        // host again earns a new reconnect window.
        sshManager.disconnect(conn);
        conn = null;
        // A reachable host may still have a sudo child we cannot stop.
        // Keep the lost-monitor result instead of recording a confirmed cancel.
        if (finalAttempt) return stopUnconfirmed(EXIT_MONITORING_LOST);
        if (Date.now() - monitoringStartTime < RECONNECT_MONITORING_LIMIT_MS) {
          startTime = Date.now();
          attempt = 0;
        }
        outputStream.publish(systemId, {
          type: "warning",
          message: "SSH connection lost again. Attempting to reconnect...",
        });
        continue;
      }

      if (result.exitCode === EXIT_FILES_GONE && signal?.aborted) {
        // Nothing is left to stop, and the user has stopped waiting for a result.
        sshManager.disconnect(conn);
        conn = null;
        return { exitCode: EXIT_CANCELLED, stdout: "", stderr: "Operation cancelled", serverRebooted: false };
      }

      if (result.exitCode === EXIT_FILES_GONE && pkgManager === null) {
        sshManager.disconnect(conn);
        conn = null;
        return {
          exitCode: -1,
          stdout: "",
          stderr: "The result is unknown because the remote temp files no longer exist (server likely rebooted).",
          serverRebooted: true,
        };
      }

      if (result.exitCode === EXIT_FILES_GONE && pkgManager !== null) {
        // The command left no result, usually because a reboot ended it or cleared
        // /tmp. Infer the result from the update count.
        outputStream.publish(systemId, {
          type: "warning",
          message: "The upgrade left no result on the server, which may have rebooted. Checking upgrade result...",
        });
        const previousBootId = systemService.getSystem(systemId)?.bootId?.trim();
        let currentBootId: string | undefined;

        sshManager.disconnect(conn);
        conn = null;

        // Run a fresh update check to see what's still pending.
        // The server may not be fully ready yet (SSH accepts connections
        // before all services are up), so retry a few times.
        const CHECK_RETRIES = 3;
        const CHECK_RETRY_DELAY_MS = 10_000;
        let checkSucceeded = false;
        let recheckSteps: ActivityStep[] = [];
        const countsBefore = getCachedUpdateCounts(systemId);
        let checkedManagers: string[] = [];
        let checkedRoute: string | undefined;

        // The check reads the settings anew, so it may have asked another machine,
        // also if the system has its old address back by now.
        const routeChanged = (): boolean => {
          if (checkedRoute !== undefined && checkedRoute !== route) return true;
          const current = systemService.getSystem(systemId);
          return !current || systemService.connectionRouteKey(current) !== route;
        };

        // Cancelling the check is no lost connection to retry: the upgrade's
        // entry keeps what the check ran until then.
        const cancelledRecheck = (): ReconnectionResult => routeChanged()
          ? { ...settingsChanged(), exitCode: EXIT_CANCELLED, recheckSteps }
          : {
            exitCode: EXIT_CANCELLED,
            stdout: "",
            stderr: "Operation cancelled",
            serverRebooted: true,
            recheckSteps,
          };

        for (let i = 0; i < CHECK_RETRIES; i++) {
          if (i > 0) {
            outputStream.publish(systemId, {
              type: "output",
              data: `Update check failed, retrying in ${CHECK_RETRY_DELAY_MS / 1000}s...\n`,
              stream: "stderr",
            });
            await waitForRetry(CHECK_RETRY_DELAY_MS, signal);
          }
          if (signal?.aborted) return cancelledRecheck();
          recheckSteps = [];
          currentBootId = undefined;
          checkedManagers = [];
          checkedRoute = undefined;
          try {
            await checkUpdatesUnlocked(systemId, true, {
              recheckSteps,
              onBootId: (bootId) => { currentBootId = bootId; },
              onRoute: (connectedRoute) => { checkedRoute = connectedRoute; },
              onChecked: (pkgManagers) => { checkedManagers = pkgManagers; },
            });
          } catch (error) {
            if (isOperationCancelledError(error)) return cancelledRecheck();
            throw error;
          }
          if (signal?.aborted) return cancelledRecheck();
          if (routeChanged()) return settingsChanged();
          // A host that answers may still fail to list the updates, which leaves none in the cache.
          if (checkedManagers.includes(pkgManager)) {
            checkSucceeded = true;
            break;
          }
        }

        if (!checkSucceeded) {
          outputStream.publish(systemId, {
            type: "warning",
            message: "Could not verify upgrade result — update check failed after reconnection.",
          });
          return {
            exitCode: -1,
            stdout: "",
            stderr: "Could not verify upgrade result after reconnection",
            serverRebooted: true,
            // The last attempt's steps show why it failed.
            recheckSteps,
          };
        }

        // Updates of another manager that could not be checked are not gone.
        let newCount = getCachedUpdateCount(systemId);
        for (const [name, count] of countsBefore) {
          if (!checkedManagers.includes(name)) newCount += count;
        }

        const success = newCount < preUpgradeUpdateCount;
        const message = `${describeMissingResult(previousBootId, currentBootId)} ` +
          `Update check: ${preUpgradeUpdateCount} updates before, ${newCount} after. ` +
          (success ? "Upgrade appears successful." : "Upgrade may not have completed.");

        outputStream.publish(systemId, {
          type: "warning",
          message,
        });

        return {
          exitCode: success ? 0 : -1,
          stdout: message,
          stderr: success ? "" : message,
          serverRebooted: true,
          recheckSteps,
          rechecked: true,
        };
      }

      // Files existed — we got an actual result
      sshManager.disconnect(conn);
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        serverRebooted: false,
      };
    } catch (e) {
      if (conn) {
        try { sshManager.disconnect(conn); } catch {}
      }
      if (finalAttempt) return stopUnconfirmed();
      if (e instanceof ConnectionSettingsChangedError) return settingsChanged();
      // Reconnected but something failed — keep retrying
      continue;
    }
  }

  if (signal?.aborted) return stopUnconfirmed();

  // Timeout — could not reconnect
  outputStream.publish(systemId, {
    type: "warning",
    message: `Reconnection timed out after ${Math.round(RECONNECT_TIMEOUT_MS / 1000)}s. The upgrade process may still be running on the remote system.`,
  });

  return {
    exitCode: -1,
    stdout: "",
    stderr: `Reconnection timed out after ${Math.round(RECONNECT_TIMEOUT_MS / 1000)}s`,
    serverRebooted: false,
    timedOut: true,
  };
}

function storeUpdates(systemId: number, updates: ParsedUpdate[]): void {
  if (!updates.length) return;
  const db = getDb();
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);

  for (const u of updates) {
    db.insert(updateCache)
      .values({
        systemId,
        pkgManager: u.pkgManager,
        packageName: u.packageName,
        currentVersion: u.currentVersion,
        newVersion: u.newVersion ?? "",
        currentVersionLabel: u.currentVersionLabel ?? null,
        newVersionLabel: u.newVersionLabel ?? null,
        architecture: u.architecture,
        repository: u.repository,
        isSecurity: u.isSecurity ? 1 : 0,
        isKeptBack: u.isKeptBack ? 1 : 0,
        cachedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          updateCache.systemId,
          updateCache.pkgManager,
          updateCache.packageName,
        ],
        set: {
          currentVersion: u.currentVersion,
          newVersion: u.newVersion ?? "",
          currentVersionLabel: u.currentVersionLabel ?? null,
          newVersionLabel: u.newVersionLabel ?? null,
          architecture: u.architecture,
          repository: u.repository,
          isSecurity: u.isSecurity ? 1 : 0,
          isKeptBack: u.isKeptBack ? 1 : 0,
          cachedAt: now,
        },
      })
      .run();
  }
}

function logHistory(
  systemId: number,
  action: string,
  pkgManager: string,
  status: string,
  opts?: {
    packageCount?: number;
    packages?: string;
    command?: string;
    steps?: ActivityStep[];
    output?: string;
    error?: string;
    startedAt?: string;
    completedAt?: string;
  }
): number {
  const db = getDb();
  const now = getCurrentTimestamp();
  const inferredStartedAt =
    opts?.startedAt ??
    opts?.steps?.find((step) => !!step.startedAt)?.startedAt ??
    getStoredActiveOperation(systemId)?.startedAt ??
    now;
  const completedAt =
    opts?.completedAt ??
    (status === "success" || status === "failed" || status === "warning" || status === "cancelled" ? now : null);
  const mask = systemOutputCleaner(systemId);

  const id = db.insert(updateHistory)
    .values({
      systemId,
      action,
      pkgManager,
      status,
      packageCount: opts?.packageCount ?? null,
      packages: opts?.packages ?? null,
      command: opts?.command ? sanitizeCommand(opts.command) : null,
      steps: serializeActivitySteps(opts?.steps, mask),
      output: opts?.output ? mask(opts.output) : null,
      error: opts?.error ? mask(opts.error) : null,
      startedAt: inferredStartedAt,
      completedAt,
    })
    .returning({ id: updateHistory.id })
    .get().id;

  pruneHistoryForSystem(systemId);
  return id;
}

/** Record a repository source edit; the unified diff is kept as its output. */
export function recordRepositorySourceEdit(
  systemId: number,
  pkgManager: string,
  status: "success" | "failed",
  opts: { path: string; command: string; diff?: string; error?: string; startedAt: string },
): void {
  logHistory(systemId, "repository_source_edit", pkgManager, status, {
    packages: JSON.stringify([opts.path]),
    command: opts.command,
    output: opts.diff || undefined,
    error: opts.error,
    startedAt: opts.startedAt,
  });
}

/** Insert a "started" history row and return its ID. */
function insertStartedEntry(
  systemId: number,
  action: string,
  pkgManager: string,
  command: string,
  startedAt = getCurrentTimestamp(),
  packages?: string,
): number {
  const db = getDb();
  const result = db
    .insert(updateHistory)
    .values({
      systemId,
      action,
      pkgManager,
      packages: packages ?? null,
      status: "started",
      command: sanitizeCommand(command),
      startedAt,
      completedAt: null,
    })
    .returning({ id: updateHistory.id })
    .get();
  pruneHistoryForSystem(systemId);
  return result.id;
}

function markEntryStarted(
  id: number,
  pkgManager: string,
  command: string,
  startedAt = getCurrentTimestamp(),
): void {
  getDb().update(updateHistory)
    .set({
      pkgManager,
      status: "started",
      command: sanitizeCommand(command),
      startedAt,
      completedAt: null,
      output: null,
      error: null,
    })
    .where(eq(updateHistory.id, id))
    .run();
}

/** Update an existing history row to its final status. */
function finishEntry(
  id: number,
  status: "success" | "failed" | "warning" | "cancelled",
  opts?: {
    packageCount?: number;
    packages?: string;
    steps?: ActivityStep[];
    output?: string;
    error?: string;
  }
): void {
  const db = getDb();
  const now = getCurrentTimestamp();
  const row = db.select({ systemId: updateHistory.systemId }).from(updateHistory)
    .where(eq(updateHistory.id, id)).get();
  const mask = row ? systemOutputCleaner(row.systemId) : sanitizeOutput;
  db.update(updateHistory)
    .set({
      status,
      packageCount: opts?.packageCount ?? null,
      packages: opts?.packages ?? null,
      // Without steps, the ones stored while the entry was running stay.
      ...(opts?.steps ? { steps: serializeActivitySteps(opts.steps, mask) } : {}),
      output: opts?.output ? mask(opts.output) : null,
      error: opts?.error ? mask(opts.error) : null,
      completedAt: now,
    })
    .where(eq(updateHistory.id, id))
    .run();
}

/** Finalize a queue entry even if setup failed before a command was started. */
export function finishPendingHistoryEntry(id: number, status: "failed" | "cancelled", error: string): void {
  const row = getDb().select({ status: updateHistory.status }).from(updateHistory)
    .where(eq(updateHistory.id, id)).get();
  if (row?.status === "queued" || row?.status === "started") {
    finishEntry(id, status, { error });
  }
}

async function checkUpdatesUnlocked(
  systemId: number,
  silent = false,
  options?: {
    /** Receives system info, the service restart scans, and detection, for a silent check whose caller records them. */
    recheckSteps?: ActivityStep[];
    /** Receives the host's boot ID if this check collected one. */
    onBootId?: (bootId: string) => void;
    /** Receives the `connectionRouteKey` this check connects over, once it gets its turn. */
    onRoute?: (route: string) => void;
    /** Receives the managers whose updates are known now. A failed one leaves no updates in the cache either. */
    onChecked?: (pkgManagers: string[]) => void;
    /** Checks only these package managers. What is known about the others stays. */
    onlyPkgManagers?: string[];
  },
): Promise<ParsedUpdate[]> {
  const pub = silent
    ? (_msg: outputStream.WsMessage) => {}
    : (msg: outputStream.WsMessage) => outputStream.publish(systemId, msg);

  const stopForDeletedSystem = (message = "The system was deleted while it was being checked"): ParsedUpdate[] => {
    // The check after another operation leaves it to that operation to report.
    if (silent) return [];
    throw new Error(message);
  };
  const system = systemService.getSystem(systemId);
  if (!system) return stopForDeletedSystem("The system was deleted before it could be checked");
  const pkgManagerConfigs = getSystemPackageManagerConfigs(system);

  const sshManager = getSSHManager();
  const signal = getCancellationSignal(systemId);
  let allUpdates: ParsedUpdate[] = [];
  const allCommands: string[] = [];
  const allSteps: ActivityStep[] = [];
  let checkErrors: { pkgManager: string; message: string }[] = [];
  let checkOutput = "";
  let successfulPkgManagers: string[] = [];

  let conn;
  let route = systemService.connectionRouteKey(system);
  let activeManagers: string[] = [];
  let turnOffs = watchPkgManagerTurnOffs(systemId);
  // Those of them that this check covers.
  let pkgManagers: string[] = [];
  // Those of them that have no update check to run.
  const withoutCheck: string[] = [];
  // Whether system info, a service restart scan, or detection failed or warned.
  let preparationProblem = false;
  // Whether the system was pointed at another host since the check connected.
  const hasMoved = () => {
    const current = systemService.getSystem(systemId);
    return !!current && systemService.connectionRouteKey(current) !== route;
  };
  const discardForMovedSystem = (): ParsedUpdate[] => {
    // The change discarded what was known, but this check may have stored packages since.
    systemService.discardMachinePackages(systemId);
    const message = "The system now points at another host, so the results were discarded.";
    pub({ type: "error", message });
    pub({ type: "done", success: false, completedAt: getCurrentTimestamp() });
    if (!silent) {
      logHistory(systemId, "check", pkgManagers.join(",") || system.pkgManager || "unknown", "failed", { steps: allSteps, error: message });
    }
    return [];
  };
  try {
    throwIfActiveOperationCancelled(systemId);
    publishSshConnectionStep(
      pub,
      getStoredActiveOperation(systemId)?.startedAt ?? getCurrentTimestamp(),
    );
    conn = await sshManager.connect(system as Record<string, unknown>, {
      systemId,
      beforeConnect: () => {
        // The jump hosts may have changed while the check waited for its turn.
        route = systemService.connectionRouteKey(system);
        options?.onRoute?.(route);
      },
    });
    // In that test mode, connecting may have stored the host key that is part of the route.
    if (isHostKeyAutoApproveEnabled()) {
      route = systemService.connectionRouteKey(systemService.getSystem(systemId) ?? system);
    }
    throwIfActiveOperationCancelled(systemId);

    // Update system info
    const rebootRequired = await systemService.updateSystemInfo(
      systemId,
      sshManager,
      conn,
      system,
      systemInfoStepRecorder(allSteps, pub, options?.recheckSteps),
      signal,
      options?.onBootId,
    );
    if (rebootRequired) {
      await processRebootRequiredResult(rebootRequired).catch((error) =>
        logger.error("Reboot notification processing error", { systemId, error: String(error) }),
      );
    }
    throwIfActiveOperationCancelled(systemId);

    // Detect package managers while none are on record, or after a detection script
    // changed. An empty list counts too: a detection that failed or found nothing must
    // not leave the system without any for good.
    if (hasMoved()) return discardForMovedSystem();
    if (systemService.needsPkgManagerDetection(system)) {
      await systemService.detectAndStorePkgManager(
        systemId,
        sshManager,
        conn,
        systemInfoStepRecorder(allSteps, pub, options?.recheckSteps),
        signal,
      );
      throwIfActiveOperationCancelled(systemId);
      if (hasMoved()) return discardForMovedSystem();
    }
    // Read again: detection may have changed them, or someone turned one off since.
    const prepared = systemService.getSystem(systemId);
    if (prepared) activeManagers = systemService.getActivePkgManagers(prepared);
    const { onlyPkgManagers } = options ?? {};
    pkgManagers = onlyPkgManagers ? activeManagers.filter((name) => onlyPkgManagers.includes(name)) : activeManagers;
    turnOffs = watchPkgManagerTurnOffs(systemId);

    preparationProblem = allSteps.some((step) => step.status === "failed" || step.status === "warning");

    if (!pkgManagers.length) {
      installedPackageService.pruneInstalledPackagesForInactiveManagers(systemId, activeManagers);
      // System info and the scans still ran, so the entry keeps them.
      if (!silent) {
        logHistory(systemId, "check", system.pkgManager || "unknown", preparationProblem ? "warning" : "success", {
          steps: allSteps,
          output: activeManagers.length > 0
            ? `None of the selected package managers (${onlyPkgManagers!.join(", ")}) is active, so no updates were checked.`
            : "No package manager is active, so no updates were checked.",
        });
      }
      pub({ type: "done", success: true, warning: preparationProblem, completedAt: getCurrentTimestamp() });
      return [];
    }

    const sudoPassword = systemService.getSudoPassword(system as Record<string, unknown>);

    // Asked before and after each command: a manager that is turned off runs no further
    // ones, and what its commands reported so far is not used.
    const stopIfTurnedOff = (pmName: string): boolean => {
      if (!turnOffs.wasTurnedOff(pmName)) return false;
      const message = `The check of ${pmName} stopped, as it was turned off`;
      checkOutput += `${message}.\n`;
      pub({ type: "warning", message });
      return true;
    };

    // Run check for each package manager

    managers: for (const pmName of pkgManagers) {
      throwIfActiveOperationCancelled(systemId);
      if (stopIfTurnedOff(pmName)) continue;
      const managerConfig = getManagerConfig(pkgManagerConfigs, pmName);
      const inventoryOnly = isContainerEngine(pmName) && !watchtowerEnabled(managerConfig)
        && requiresWatchtower(resolveScript(systemId, "check_updates", pmName));
      if (!inventoryOnly) try {
        const parser = getParser(pmName);
        const steps = resolveRuntimeSteps({
          systemId,
          operation: "check_updates",
          pkgManager: pmName,
          pkgManagerConfig: managerConfig,
        });
        if (!steps.length || (!parser && !isCustomPackageManager(pmName))) {
          withoutCheck.push(pmName);
          checkOutput += `No update check is set up for ${pmName}, so its updates are not known.\n`;
          continue;
        }
        const inputs = steps.map(step => resolveSecretInput(system, pmName, step.usesWatchtower));
        const commands = steps.map((step, i) => withSecretEnvNote(step.command, inputs[i]));
        allCommands.push(...commands);
        let lastStdout = "";
        let lastStderr = "";
        let lastExitCode = 0;
        const commandResults: CheckCommandResult[] = [];
        const detectedIssues = new Map<string, packageIssueService.PackageManagerIssueInput>();

        for (let i = 0; i < commands.length; i++) {
          if (stopIfTurnedOff(pmName)) {
            // The entry lists only the commands that ran.
            allCommands.length -= commands.length - i;
            continue managers;
          }
          const secretInput = inputs[i];
          const usesWatchtower = secretInput !== null && steps[i].usesWatchtower;
          const label = steps[i]?.label ?? `Step ${i + 1}`;
          const capture = captureCommandOutput(systemId, pub);
          const stepStartedAt = getCurrentTimestamp();
          pub({ type: "started", command: commands[i], pkgManager: pmName, startedAt: stepStartedAt });
          pub({ type: "phase", phase: label });
          const cleanup = watchtowerCleanup(pmName, commands[i]);
          const result = await sshManager.runCommand(
            conn,
            commands[i],
            cleanup ? 3600 : undefined,
            sudoPassword,
            capture.onData,
            signal,
            { secretInput, ...(usesWatchtower ? { keepRawOutput: true } : {}) }
          );
          // A registry password can match a container or repository name. Parse the report
          // and image details as they were sent, and mask messages built from them.
          const parsedStdout = result.rawStdout ?? result.stdout;
          const parsedStderr = result.rawStderr ?? result.stderr;
          if (cleanup && result.exitCode < 0 && !await stopWatchtower(systemId, conn, cleanup)) {
            const message = "Could not confirm that the Watchtower check stopped. Check the engine.";
            pub({ type: "warning", message });
            if (isCancelledResult(result.exitCode)) throw new OperationCancelledError(message);
            throw new Error(message);
          }
          const stepCompletedAt = getCurrentTimestamp();
          const combinedOutput = capture.forDisplay(result.stdout + result.stderr);
          checkOutput += combinedOutput;
          if (isCancelledResult(result.exitCode)) {
            allSteps.push(
              createActivityStep({
                label,
                pkgManager: pmName,
                command: commands[i],
                output: combinedOutput,
                error: "Operation cancelled",
                status: "cancelled",
                startedAt: stepStartedAt,
                completedAt: stepCompletedAt,
              })
            );
            throw createCancelledError();
          }
          if (stopIfTurnedOff(pmName)) {
            allCommands.length -= commands.length - i - 1;
            allSteps.push(createActivityStep({
              label,
              pkgManager: pmName,
              command: commands[i],
              output: combinedOutput,
              error: turnedOffDuringStep(pmName),
              status: "warning",
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            }));
            continue managers;
          }
          const customScript = parser ? null : resolveScript(systemId, "check_updates", pmName);
          const parserReportedError =
            parser?.getCheckErrorMessage?.(parsedStdout, result.stderr, result.exitCode)
            ?? getCustomCheckErrorMessage(customScript?.parserConfig, result.stdout, result.stderr, result.exitCode);
          const getParserWarning = () => {
            const warning = parser?.getCheckWarningMessage?.({
              command: commands[i],
              stdout: parsedStdout,
              stderr: result.stderr,
              exitCode: result.exitCode,
            }, { commandResults }) ?? null;
            return warning && secretInput ? secretInput.redact(warning) : warning;
          };
          // A matching output rule replaces the exit-code and parser judgement of this
          // step. The parser still reads the output as usual.
          const ruleMatch = matchStepOutputRules(steps[i], i, result.exitCode, capture.raw || combinedOutput, slowRuleReporter(systemId, pub));
          let checkErrorMessage: string | null;
          let checkWarningMessage: string | null;
          if (ruleMatch?.outcome === "failed") {
            checkErrorMessage = outputRuleFailureMessage(
              ruleMatch,
              result.exitCode,
              parserReportedError ?? `Command exited with code ${result.exitCode}`,
            );
            checkWarningMessage = null;
          } else if (ruleMatch) {
            checkErrorMessage = null;
            checkWarningMessage = ruleMatch.outcome === "warning"
              ? outputRuleWarningMessage(ruleMatch, result.exitCode, getParserWarning())
              : null;
          } else {
            checkErrorMessage = parserReportedError;
            checkWarningMessage = checkErrorMessage === null ? getParserWarning() : null;
          }
          const commandFailed = checkErrorMessage !== null;
          if (checkWarningMessage) {
            checkErrors.push({ pkgManager: pmName, message: `[${pmName}] ${checkWarningMessage}` });
            pub({ type: "warning", message: checkWarningMessage });
          }
          const detectedIssue = detectPackageManagerIssue(
            systemId,
            pmName,
            `${result.stdout}\n${result.stderr}\n${combinedOutput}\n${checkErrorMessage ?? ""}`,
          );
          if (detectedIssue) {
            detectedIssues.set(detectedIssue.issueKey, detectedIssue);
            packageIssueService.upsertPackageManagerIssue(systemId, detectedIssue);
            if (commandFailed && !ruleMatch?.message) {
              checkErrorMessage = detectedIssue.message;
            }
          }
          lastStdout = parsedStdout;
          lastStderr = parsedStderr;
          lastExitCode = result.exitCode;
          commandResults.push({
            command: commands[i],
            stdout: parsedStdout,
            stderr: parsedStderr,
            exitCode: result.exitCode,
          });
          allSteps.push(
            createActivityStep({
              label,
              pkgManager: pmName,
              command: commands[i],
              output: combinedOutput,
              error: checkErrorMessage ?? checkWarningMessage,
              status: commandFailed ? "failed" : checkWarningMessage ? "warning" : "success",
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            })
          );

          if (commandFailed) {
            throw new Error(
              checkErrorMessage
              || `Command exited with code ${result.exitCode}`
            );
          }
        }

        const customScript = parser ? null : resolveScript(systemId, "check_updates", pmName);
        let updates = parser
          ? parser.parseCheckOutput(lastStdout, lastStderr, lastExitCode, {
              commandResults,
            })
          : parseUpdatesWithScript(pmName, customScript, commandResults);
        if (parser?.isPinDetectionIncomplete) {
          updates = reconcileKnownPins(
            systemId,
            pmName,
            updates,
            parser.isPinDetectionIncomplete(commandResults),
          );
        }
        allUpdates.push(...updates);
        successfulPkgManagers.push(pmName);
        if (detectedIssues.size === 0) {
          packageIssueService.resolvePackageManagerIssuesForManager(systemId, pmName);
        } else {
          for (const issue of detectedIssues.values()) {
            checkErrors.push({ pkgManager: pmName, message: `[${pmName}] ${issue.message}` });
          }
        }
      } catch (e) {
        if (isOperationCancelledError(e)) {
          throw e;
        }
        const errorText = e instanceof Error ? e.message : String(e);
        checkErrors.push({ pkgManager: pmName, message: `[${pmName}] ${errorText}` });
        logger.warn("System update check failed", {
          systemId,
          pkgManager: pmName,
          error: cleanSystemOutput(systemId, errorText),
        });
        pub({ type: "error", message: errorText });
      }

      throwIfActiveOperationCancelled(systemId);
      const installedPackageScript = resolveScript(systemId, "list_installed_packages", pmName);
      const installedPackageSteps = resolveRuntimeSteps({
        systemId,
        operation: "list_installed_packages",
        pkgManager: pmName,
        pkgManagerConfig: getManagerConfig(pkgManagerConfigs, pmName),
      });
      if (!installedPackageScript || installedPackageSteps.length === 0) continue;

      let lastInventoryStepIndex: number | null = null;
      try {
        const secretInput = isContainerEngine(pmName) ? null : resolveSecretInput(system, pmName);
        const commandResults: CheckCommandResult[] = [];
        const activityStepIndexes: number[] = [];
        for (const [stepIndex, step] of installedPackageSteps.entries()) {
          throwIfActiveOperationCancelled(systemId);
          if (stopIfTurnedOff(pmName)) continue managers;
          const command = withSecretEnvNote(step.command, secretInput);
          const label = step.label || `Listing installed ${pmName} packages`;
          const stepStartedAt = getCurrentTimestamp();
          allCommands.push(command);
          pub({ type: "started", command, pkgManager: pmName, startedAt: stepStartedAt });
          pub({ type: "phase", phase: label });
          const result = await sshManager.runCommand(
            conn,
            command,
            undefined,
            sudoPassword,
            undefined,
            signal,
            { secretInput },
          );
          const stepCompletedAt = getCurrentTimestamp();
          if (isCancelledResult(result.exitCode)) {
            allSteps.push(createActivityStep({
              label,
              pkgManager: pmName,
              command,
              output: null,
              error: "Operation cancelled",
              status: "cancelled",
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            }));
            throw createCancelledError();
          }
          if (stopIfTurnedOff(pmName)) {
            allSteps.push(createActivityStep({
              label,
              pkgManager: pmName,
              command,
              output: null,
              error: turnedOffDuringStep(pmName),
              status: "warning",
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            }));
            continue managers;
          }
          const defaultErrorMessage = result.exitCode === 0
            ? null
            : getCustomCheckErrorMessage(
                installedPackageScript.parserConfig,
                result.stdout,
                result.stderr,
                result.exitCode,
              );
          const ruleMatch = matchStepOutputRules(
            step,
            stepIndex,
            result.exitCode,
            `${result.stdout}${result.stderr}`,
            slowRuleReporter(systemId, pub),
          );
          const errorMessage = ruleMatch
            ? ruleMatch.outcome === "failed"
              ? outputRuleFailureMessage(ruleMatch, result.exitCode, defaultErrorMessage ?? `Command exited with code ${result.exitCode}`)
              : null
            : defaultErrorMessage;
          const warningMessage = ruleMatch?.outcome === "warning"
            ? outputRuleWarningMessage(ruleMatch, result.exitCode)
            : null;
          if (warningMessage) {
            checkErrors.push({ pkgManager: pmName, message: `[${pmName} installed packages] ${warningMessage}` });
            pub({ type: "warning", message: `Installed package inventory: ${warningMessage}` });
          }
          commandResults.push({
            command,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
          });
          activityStepIndexes.push(allSteps.length);
          lastInventoryStepIndex = allSteps.length;
          allSteps.push(createActivityStep({
            label,
            pkgManager: pmName,
            command,
            output: null,
            error: errorMessage ?? warningMessage,
            status: errorMessage ? "failed" : warningMessage ? "warning" : "success",
            startedAt: stepStartedAt,
            completedAt: stepCompletedAt,
          }));
          if (errorMessage) throw new Error(errorMessage);
        }

        const installedPackages = parseInstalledPackagesWithScript(
          pmName,
          installedPackageScript,
          commandResults,
        );
        installedPackageService.replaceInstalledPackagesForManager(
          systemId,
          pmName,
          installedPackages,
        );
        if (inventoryOnly) {
          successfulPkgManagers.push(pmName);
        }
        // Versions may have changed, so the next details lookup should read the host again.
        invalidatePackageInfoCache(systemId);
        const lastActivityStepIndex = activityStepIndexes.at(-1);
        if (lastActivityStepIndex !== undefined) {
          allSteps[lastActivityStepIndex].output =
            `Collected ${installedPackages.length} installed package${installedPackages.length === 1 ? "" : "s"}`;
        }
      } catch (e) {
        if (isOperationCancelledError(e)) throw e;
        const errorText = e instanceof Error ? e.message : String(e);
        if (lastInventoryStepIndex !== null && allSteps[lastInventoryStepIndex].status === "success") {
          allSteps[lastInventoryStepIndex].status = "warning";
          allSteps[lastInventoryStepIndex].error = errorText;
        }
        checkErrors.push({ pkgManager: pmName, message: `[${pmName} installed packages] ${errorText}` });
        logger.warn("Installed package collection failed", {
          systemId,
          pkgManager: pmName,
          error: cleanSystemOutput(systemId, errorText),
        });
        pub({ type: "warning", message: `Installed package inventory: ${errorText}` });
      }
    }
  } catch (e) {
    if (isOperationCancelledError(e)) {
      const message = e.message || "Operation cancelled";
      pub({ type: "warning", message });
      pub({ type: "done", success: false, stepStatus: "cancelled", completedAt: getCurrentTimestamp() });
      if (!silent && systemService.getSystem(systemId)) {
        logHistory(systemId, "check", pkgManagers.join(",") || system.pkgManager || "unknown", "cancelled", {
          command: allCommands.join(" && "),
          steps: allSteps,
          output: clipForHistory(systemId, checkOutput, STEP_OUTPUT_LIMIT) || undefined,
          error: message,
        });
      }
      throw e;
    }
    // Whatever failed, there is nothing left to store it for.
    if (!systemService.getSystem(systemId)) return stopForDeletedSystem();
    logger.warn("System SSH connection failed during update check", {
      systemId,
      error: cleanSystemOutput(systemId, String(e)),
    });
    if (e instanceof ConnectionSettingsChangedError) systemService.markReachabilityUnknown(systemId);
    else systemService.markUnreachable(systemId);
    pub({ type: "done", success: false, completedAt: getCurrentTimestamp() });
    if (!silent) {
      logHistory(systemId, "check", system.pkgManager || "unknown", "failed", {
        // What ran before the failure, such as a system info step that could not run.
        steps: allSteps,
        error: String(e),
      });
    }
    return [];
  } finally {
    if (conn) sshManager.disconnect(conn);
  }

  const checkedSystem = systemService.getSystem(systemId);
  if (!checkedSystem) return stopForDeletedSystem();
  if (hasMoved()) return discardForMovedSystem();
  // Turning a package manager off discarded its results, so those of this check must not
  // bring them back. Nothing below waits, so this stays true until the results are stored.
  activeManagers = systemService.getActivePkgManagers(checkedSystem);
  // That also goes for one that is on again by now.
  const isActive = (name: string) => activeManagers.includes(name) && !turnOffs.wasTurnedOff(name);
  allUpdates = allUpdates.filter((update) => isActive(update.pkgManager));
  checkErrors = checkErrors.filter((entry) => isActive(entry.pkgManager));
  successfulPkgManagers = successfulPkgManagers.filter(isActive);
  installedPackageService.pruneInstalledPackagesForInactiveManagers(systemId, activeManagers);
  // An image pull can outlast a settings change. Do not repopulate the
  // cache with Watchtower results cleared while this check was running.
  if (allUpdates.some(update => isContainerEngine(update.pkgManager))) {
    const current = systemService.getSystem(systemId);
    const configs = current && getSystemPackageManagerConfigs(current);
    allUpdates = allUpdates.filter(({ pkgManager }) =>
      !isContainerEngine(pkgManager) || !watchtowerEnabled(pkgManagerConfigs?.[pkgManager])
      || watchtowerEnabled(configs?.[pkgManager])
    );
  }
  // The claims also apply between what was checked now and what is known from before.
  const uncheckedManagers = activeManagers.filter((name) => !pkgManagers.includes(name) || !isActive(name));
  const earlierUpdates = cacheService.getCachedUpdates(systemId)
    .filter((update) => uncheckedManagers.includes(update.pkgManager));
  const unclaimed = new Set(
    applyPackageOwnershipClaims<ParsedUpdate | (typeof earlierUpdates)[number]>(
      systemId, activeManagers, [...earlierUpdates, ...allUpdates],
    ),
  );
  allUpdates = allUpdates.filter((update) => unclaimed.has(update));

  // Store in cache
  const checkedAt = getCurrentTimestamp();
  cacheService.startCheckResults(
    systemId,
    Object.fromEntries(pkgManagers.filter((name) => isActive(name) && !withoutCheck.includes(name)).map((name) => {
      const errors = checkErrors.filter((entry) => entry.pkgManager === name).map((entry) => entry.message);
      const error = clipErrorForHistory(systemId, errors.join("\n\n") || undefined);
      return [name, { checkedAt, ...(error ? { error } : {}) }];
    })),
    {
      pkgManagers: uncheckedManagers,
      updateIds: earlierUpdates.filter((update) => unclaimed.has(update)).map((update) => update.id),
    },
  );
  storeUpdates(systemId, allUpdates);
  options?.onChecked?.(successfulPkgManagers);
  if (successfulPkgManagers.length > 0) {
    hiddenUpdateService.syncHiddenUpdatesForCheck(
      systemId,
      allUpdates,
      successfulPkgManagers,
    );
    hiddenUpdateService.autoHideKeptBackUpdatesForCheck(
      systemId,
      allUpdates,
      successfulPkgManagers,
    );
  }
  const visibleCount = successfulPkgManagers.length > 0
    ? hiddenUpdateService.getVisibleCachedUpdates(systemId)
        .filter((update) => !uncheckedManagers.includes(update.pkgManager)).length
    : 0;

  // A failed preparation step, such as a service restart scan, is a warning
  // like it is when no package manager is active: the updates are still known.
  const historyStatus =
    checkErrors.length === 0
      ? preparationProblem ? "warning" : "success"
      : successfulPkgManagers.length > 0
        ? "warning"
        : "failed";
  const combinedErrors =
    checkErrors.length > 0 ? checkErrors.map((entry) => entry.message).join("\n\n") : undefined;

  // Log history (skip when silent — e.g. called from reconnection context)
  if (!silent) {
    logHistory(
      systemId,
      "check",
      allUpdates.length > 0
        ? [...new Set(allUpdates.map((u) => u.pkgManager))].join(",")
        : pkgManagers.join(","),
      historyStatus,
      {
        packageCount: visibleCount,
        command: allCommands.join(" && "),
        steps: allSteps,
        output: clipForHistory(systemId, checkOutput, STEP_OUTPUT_LIMIT) || undefined,
        error: clipErrorForHistory(systemId, combinedErrors),
      }
    );
    pub({
      type: "done",
      success: historyStatus !== "failed",
      warning: historyStatus === "warning",
      completedAt: getCurrentTimestamp(),
    });
  }

  if (!silent && successfulPkgManagers.length === 0 && combinedErrors) {
    throw new Error(combinedErrors);
  }

  return allUpdates;
}

export async function checkUpdates(
  systemId: number,
  { onlyPkgManagers }: { onlyPkgManagers?: string[] } = {},
): Promise<ParsedUpdate[]> {
  return withLock(systemId, async () => {
    const now = getCurrentTimestamp();
    setActiveOperation(systemId, { type: "check", startedAt: now });
    outputStream.resetStream(systemId);
    try {
      return await checkUpdatesUnlocked(systemId, false, { onlyPkgManagers });
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

export async function solvePackageManagerIssue(
  systemId: number,
  issueId: number,
): Promise<OperationResult> {
  return withLock(systemId, async () => {
    const readOnly = readOnlyResult(systemId);
    if (readOnly) return readOnly;
    const now = getCurrentTimestamp();
    setActiveOperation(systemId, { type: "package_manager_repair", startedAt: now });
    outputStream.resetStream(systemId);
    await requestNotificationRuntimeSystemSync(systemId);
    try {
      const system = systemService.getSystem(systemId);
      if (!system) return { success: false, output: "System not found" };
      const issue = packageIssueService.getPackageManagerIssue(systemId, issueId);
      if (!issue || issue.active !== 1) {
        return { success: false, output: "Package manager issue not found" };
      }
      const turnOffs = watchPkgManagerTurnOffs(systemId);
      if (turnOffs.wasTurnedOff(issue.pkgManager)) {
        return { success: false, output: `Not repaired, as ${issue.pkgManager} is turned off` };
      }
      const steps = resolveRuntimeSteps({
        systemId,
        operation: "repair_issue",
        pkgManager: issue.pkgManager,
        pkgManagerConfig: getManagerConfig(getSystemPackageManagerConfigs(system), issue.pkgManager),
      });
      if (!steps.length) {
        return { success: false, output: "No repair command is available for this package manager issue" };
      }

      const sshManager = getSSHManager();
      const sudoPassword = systemService.getSudoPassword(system as Record<string, unknown>);
      const signal = getCancellationSignal(systemId);
      const activitySteps: ActivityStep[] = [];
      const allCommands: string[] = [];
      const repairWarnings: string[] = [];
      let repairOutput = "";
      let conn;
      let repairHistoryId: number | undefined;
      try {
        throwIfActiveOperationCancelled(systemId);
        publishSshConnectionStep(
          (msg) => outputStream.publish(systemId, msg),
          getStoredActiveOperation(systemId)?.startedAt ?? getCurrentTimestamp(),
        );
        conn = await sshManager.connect(system as Record<string, unknown>, { systemId });
        throwIfActiveOperationCancelled(systemId);

        const secretInput = resolveSecretInput(system, issue.pkgManager);
        for (const [stepIndex, step] of steps.entries()) {
          if (turnOffs.wasTurnedOff(issue.pkgManager)) {
            const message = `Repair stopped, as ${issue.pkgManager} was turned off`;
            logHistory(systemId, "package_manager_repair", issue.pkgManager, "failed", {
              command: allCommands.join(" && ") || undefined,
              steps: activitySteps,
              output: clipForHistory(systemId, repairOutput, STEP_OUTPUT_LIMIT),
              error: message,
            });
            outputStream.publish(systemId, { type: "warning", message });
            outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
            return { success: false, output: message };
          }
          const cmd = withSecretEnvNote(step.command, secretInput);
          allCommands.push(cmd);
          const label = step.label || "Repairing package manager";
          const stepStartedAt = getCurrentTimestamp();
          outputStream.publish(systemId, {
            type: "started",
            command: cmd,
            pkgManager: issue.pkgManager,
            startedAt: stepStartedAt,
          });
          outputStream.publish(systemId, { type: "phase", phase: label });
          const capture = captureCommandOutput(systemId);
          const result = await sshManager.runCommand(
            conn,
            cmd,
            undefined,
            sudoPassword,
            capture.onData,
            signal,
            { secretInput },
          );
          const stepCompletedAt = getCurrentTimestamp();
          const combinedOutput = capture.forDisplay(result.stdout + result.stderr);
          repairOutput += combinedOutput;

          if (isCancelledResult(result.exitCode)) {
            const message = "Operation cancelled";
            activitySteps.push(createActivityStep({
              label,
              pkgManager: issue.pkgManager,
              command: cmd,
              output: combinedOutput,
              error: message,
              status: "cancelled",
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            }));
            logHistory(systemId, "package_manager_repair", issue.pkgManager, "cancelled", {
              command: allCommands.join(" && "),
              steps: activitySteps,
              output: clipForHistory(systemId, repairOutput, STEP_OUTPUT_LIMIT),
              error: message,
            });
            outputStream.publish(systemId, { type: "warning", message });
            outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
            return { success: false, output: message, cancelled: true };
          }

          const ruleMatch = matchStepOutputRules(
            step,
            stepIndex,
            result.exitCode,
            capture.raw || combinedOutput,
            slowRuleReporter(systemId, (message) => outputStream.publish(systemId, message)),
          );
          const failed = ruleMatch ? ruleMatch.outcome === "failed" : result.exitCode !== 0;
          if (failed) {
            const defaultErrorText =
              result.stderr || result.stdout || combinedOutput || `Repair command exited with code ${result.exitCode}`;
            const errorText = ruleMatch
              ? outputRuleFailureMessage(ruleMatch, result.exitCode, defaultErrorText)
              : defaultErrorText;
            recordPackageManagerIssueFromFailure(systemId, issue.pkgManager, `${combinedOutput}\n${errorText}`);
            activitySteps.push(createActivityStep({
              label,
              pkgManager: issue.pkgManager,
              command: cmd,
              output: combinedOutput,
              error: errorText,
              status: "failed",
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            }));
            logHistory(systemId, "package_manager_repair", issue.pkgManager, "failed", {
              command: allCommands.join(" && "),
              steps: activitySteps,
              output: clipForHistory(systemId, repairOutput, STEP_OUTPUT_LIMIT),
              error: errorText,
            });
            outputStream.publish(systemId, { type: "error", message: errorText });
            outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
            return { success: false, output: errorText };
          }

          const warningText = ruleMatch?.outcome === "warning"
            ? outputRuleWarningMessage(ruleMatch, result.exitCode)
            : null;
          if (warningText) {
            repairWarnings.push(warningText);
            outputStream.publish(systemId, { type: "warning", message: warningText });
          }
          activitySteps.push(createActivityStep({
            label,
            pkgManager: issue.pkgManager,
            command: cmd,
            output: combinedOutput,
            error: warningText,
            status: warningText ? "warning" : "success",
            startedAt: stepStartedAt,
            completedAt: stepCompletedAt,
          }));
        }

        repairHistoryId = logHistory(systemId, "package_manager_repair", issue.pkgManager, repairWarnings.length ? "warning" : "success", {
          command: allCommands.join(" && "),
          steps: activitySteps,
          output: clipForHistory(systemId, repairOutput, STEP_OUTPUT_LIMIT),
          ...(repairWarnings.length ? { error: clipForHistory(systemId, repairWarnings.join("\n\n"), STEP_ERROR_LIMIT) } : {}),
        });
      } finally {
        if (conn) sshManager.disconnect(conn);
      }

      setActiveOperationPhase(systemId, "rechecking");
      outputStream.publish(systemId, { type: "phase", phase: "Refreshing updates" });
      await recheckIntoEntry(systemId, repairHistoryId);
      const refreshedIssue = packageIssueService.getPackageManagerIssue(systemId, issueId);
      const repaired = !refreshedIssue || refreshedIssue.active !== 1;
      // Warnings from output rules stay visible when the repair itself worked.
      const warning = repaired && repairWarnings.length > 0;
      outputStream.publish(systemId, {
        type: "done",
        success: repaired,
        ...(warning ? { warning: true } : {}),
        completedAt: getCurrentTimestamp(),
      });
      return {
        success: repaired,
        output: repaired
          ? ["Package manager issue repaired", ...repairWarnings].join("\n\n")
          : "Repair command ran, but the package manager issue is still detected.",
        ...(warning ? { warning: true } : {}),
      };
    } catch (error) {
      if (isOperationCancelledError(error)) {
        // Such as during the check after the repair: the live view ends too,
        // with what it held back sent.
        outputStream.publish(systemId, { type: "warning", message: error.message });
        outputStream.publish(systemId, {
          type: "done",
          success: false,
          stepStatus: "cancelled",
          completedAt: getCurrentTimestamp(),
        });
        return { success: false, output: error.message, cancelled: true };
      }
      const message = error instanceof Error ? error.message : String(error);
      outputStream.publish(systemId, { type: "error", message });
      outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
      return { success: false, output: message };
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

const UPGRADE_HOOK_LABELS = {
  pre_upgrade: "Pre-upgrade script",
  post_upgrade: "Post-upgrade script",
} as const;
// The host may still be restarting services when the post-upgrade script is due.
const POST_UPGRADE_CONNECT_ATTEMPTS = 4;
const UPGRADE_STATE_UNKNOWN_REASON =
  "the upgrade may still be running. Run it from the system page once the upgrade has finished.";

type UpgradeHookKind = keyof typeof UPGRADE_HOOK_LABELS;
/** A warning means every step ran and an output rule flagged at least one of them. */
type UpgradeHookStatus = "success" | "warning" | "failed" | "cancelled";

interface UpgradeHookRunResult {
  status: UpgradeHookStatus;
  message: string;
  /** False when the script never started on the host, so it changed nothing. */
  remoteStarted: boolean;
  exitCode: number | null;
}

interface PostUpgradeOutcome {
  status: UpgradeHookStatus | "skipped";
  message: string;
}

interface UpgradeHookSession {
  systemId: number;
  operation: ActiveOperation["type"];
  preSteps: RuntimeScriptStep[];
  postSteps: RuntimeScriptStep[];
  setupError: string | null;
  wasPostPending: boolean;
  /** Stored with the progress of the pre-upgrade script. */
  turnOffCounts?: TurnOffCounts;
  /** Post only undoes what pre did, so it waits until pre has passed. */
  preStagePassed: boolean;
  /** Set once post has been dealt with, so every exit path can finalize safely. */
  postOutcome: PostUpgradeOutcome | null | undefined;
  postBlockedReason: string | null;
  /** Set when the pre-upgrade script passed with warnings, so the upgrade result reports them. */
  preWarning: string | null;
  resumeHook?: UpgradeHookProgress;
  onHookProgress?: (progress: UpgradeHookProgress) => void;
  /** The upgrade's last activity entry, which shows what the recheck ran to prepare. */
  lastHistoryId?: number;
}

/** Plain words stay as they are, so the commands of existing scripts do not change. */
function shellQuoteEnvValue(value: string): string {
  if (/^[A-Za-z0-9_.,:/@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildUpgradeHookCommand(command: string, env: Record<string, string>): string {
  // Keys come from fixed internal lists. Values can hold group and system names,
  // so they are quoted.
  const exports = Object.entries(env).map(([key, value]) => `${key}=${shellQuoteEnvValue(value)}; export ${key}`);
  return [...exports, command].join("\n");
}

function createUpgradeHookSession(
  systemId: number,
  operation: ActiveOperation["type"],
  options?: Pick<UpgradeAllExecutionOptions, "resumeHook" | "onHookProgress" | "preUpgradeWarnings">,
): UpgradeHookSession {
  const session: UpgradeHookSession = {
    systemId,
    operation,
    preSteps: [],
    postSteps: [],
    setupError: null,
    wasPostPending: false,
    preStagePassed: false,
    postOutcome: undefined,
    postBlockedReason: null,
    preWarning: options?.preUpgradeWarnings?.length ? options.preUpgradeWarnings.join("\n") : null,
    resumeHook: options?.resumeHook,
    onHookProgress: options?.onHookProgress,
  };
  try {
    session.preSteps = resolveRuntimeSteps({ systemId, operation: "pre_upgrade" });
    session.postSteps = resolveRuntimeSteps({ systemId, operation: "post_upgrade" });
  } catch (error) {
    session.setupError = error instanceof Error ? error.message : String(error);
  }
  return session;
}

function waitForRetry(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

interface SystemScriptRunOptions {
  connectAttempts?: number;
  resume?: { stepIndex: number; persistentInfo: PersistentCommandInfo | null; warnings?: string[] };
  onProgress?: (stepIndex: number, persistentInfo: PersistentCommandInfo | null, warnings: string[]) => void;
  /** Asked before each step starts on the host; a message stops the script there. */
  refuseStepStart?: () => string | null;
}

function runUpgradeHookSteps(
  systemId: number,
  kind: UpgradeHookKind,
  steps: RuntimeScriptStep[],
  env: Record<string, string>,
  options: SystemScriptRunOptions = {},
): Promise<UpgradeHookRunResult> {
  return runSystemScriptSteps(systemId, { label: UPGRADE_HOOK_LABELS[kind], action: kind }, steps, env, options);
}

/**
 * Runs a system script on its own connection, so the caller must not be holding one.
 * Each step is its own remote command because the sudo password is delivered once per
 * command, and a script that stops a service often needs several privileged steps.
 * `packages` is stored with the activity entry, for example to name a custom action.
 */
async function runSystemScriptSteps(
  systemId: number,
  run: { label: string; action: string; packages?: string[] },
  steps: RuntimeScriptStep[],
  env: Record<string, string>,
  options: SystemScriptRunOptions = {},
): Promise<UpgradeHookRunResult> {
  const { connectAttempts = 1, resume, onProgress, refuseStepStart } = options;
  const { label } = run;
  const historyPackages = run.packages?.length ? JSON.stringify(run.packages) : undefined;
  const startIndex = resume?.stepIndex ?? 0;
  // Steps that finished before a dashboard restart keep their warnings.
  const warnings: string[] = [...(resume?.warnings ?? [])];
  if (startIndex >= steps.length && !resume?.persistentInfo) {
    return warnings.length
      ? { status: "warning", message: warnings.join("\n"), remoteStarted: true, exitCode: 0 }
      : { status: "success", message: `${label} finished`, remoteStarted: true, exitCode: 0 };
  }
  const sshManager = getSSHManager();
  const signal = getCancellationSignal(systemId);
  const commands = steps.map((step) => ({
    label: `${label}: ${step.label}`,
    command: buildUpgradeHookCommand(step.command, env),
  }));
  const histId = insertStartedEntry(
    systemId,
    run.action,
    "system",
    commands.slice(startIndex).map((step) => step.command).join("\n\n"),
    getCurrentTimestamp(),
    historyPackages,
  );

  const activitySteps: ActivityStep[] = [];
  let remoteStarted = startIndex > 0;
  let current: { label: string; command: string; startedAt: string; capture: ReturnType<typeof captureCommandOutput>; fallback: string } | null = null;
  const onData = (chunk: string, stream: "stdout" | "stderr") => {
    current?.capture.onData(chunk, stream);
  };
  const recordCurrentStep = (status: UpgradeHookStatus, error: string | null) => {
    if (!current) return;
    activitySteps.push(createActivityStep({
      label: current.label,
      pkgManager: "system",
      command: current.command,
      output: current.capture.forDisplay(current.fallback) || null,
      error,
      status,
      startedAt: current.startedAt,
      completedAt: getCurrentTimestamp(),
    }));
    current = null;
  };
  const finish = (
    status: UpgradeHookStatus,
    message: string,
    exitCode: number | null,
  ): UpgradeHookRunResult => {
    const error = status === "success" ? null : message;
    recordCurrentStep(status, error);
    finishEntry(histId, status, {
      packages: historyPackages,
      steps: activitySteps,
      output: clipForHistory(systemId, activitySteps.map((step) => step.output ?? "").join(""), STEP_OUTPUT_LIMIT),
      error: error ?? undefined,
    });
    if (status === "cancelled") outputStream.publish(systemId, { type: "warning", message });
    if (status === "failed") outputStream.publish(systemId, { type: "error", message });
    return { status, message, remoteStarted, exitCode };
  };

  let conn: Awaited<ReturnType<typeof sshManager.connect>> | undefined;
  try {
    const system = systemService.getSystem(systemId);
    if (!system) return finish("failed", `${label} failed: system not found`, null);
    const sudoPassword = systemService.getSudoPassword(system as Record<string, unknown>);

    for (const [index, step] of commands.entries()) {
      if (index < startIndex) continue;
      const interrupted = index === startIndex ? resume?.persistentInfo : null;
      // Asked before connecting, to skip a needless connection, and again just before
      // the step is sent, because connecting can take minutes.
      const refusal = interrupted ? null : refuseStepStart?.();
      if (refusal) return finish("failed", refusal, null);
      const startedAt = getCurrentTimestamp();
      current = { ...step, startedAt, capture: captureCommandOutput(systemId), fallback: "" };
      outputStream.publish(systemId, { type: "started", command: step.command, pkgManager: "system", startedAt });
      outputStream.publish(systemId, { type: "phase", phase: step.label });

      let result: PersistentCommandResult;
      if (interrupted) {
        // The step is still running on the host, so attach to it instead of starting it again.
        remoteStarted = true;
        setActiveOperationPersistentInfo(systemId, interrupted);
        result = { stdout: "", stderr: "", exitCode: EXIT_MONITORING_LOST, persistentInfo: interrupted };
      } else {
        for (let attempt = 1; !conn; attempt++) {
          throwIfActiveOperationCancelled(systemId);
          try {
            conn = await sshManager.connect(system as Record<string, unknown>, { systemId });
          } catch (error) {
            if (attempt >= connectAttempts) throw error;
            onData(`Could not connect over SSH, retrying in ${RECONNECT_INTERVAL_MS / 1000}s...\n`, "stderr");
            await waitForRetry(RECONNECT_INTERVAL_MS, signal);
          }
        }
        throwIfActiveOperationCancelled(systemId);
        const lateRefusal = refuseStepStart?.();
        if (lateRefusal) {
          current = null;
          return finish("failed", lateRefusal, null);
        }

        result = await sshManager.runPersistentCommand(conn, step.command, 3600, sudoPassword, onData, {
          signal,
          onPersistentInfo: (info) => {
            remoteStarted = true;
            setActiveOperationPersistentInfo(systemId, info);
            onProgress?.(index, info, [...warnings]);
          },
        });
      }
      let { stdout, stderr, exitCode } = result;

      if (exitCode === EXIT_MONITORING_LOST && result.persistentInfo) {
        if (conn) {
          try { sshManager.disconnect(conn); } catch {}
          conn = undefined;
        }
        const reconnected = await attemptReconnection(systemId, result.persistentInfo, 0, onData);
        stdout = reconnected.stdout || stdout;
        stderr = reconnected.stderr;
        exitCode = reconnected.exitCode;
      }

      current.fallback = stdout;
      if (isCancelledResult(exitCode)) return finish("cancelled", `${label} cancelled`, null);

      const stepLabel = step.label.slice(label.length + 2);
      const ruleMatch = matchStepOutputRules(
        steps[index],
        index,
        exitCode,
        current.capture.raw || `${stdout}${stderr}`,
        slowRuleReporter(systemId, (message) => outputStream.publish(systemId, message)),
      );
      const failed = ruleMatch ? ruleMatch.outcome === "failed" : exitCode !== 0;
      if (failed) {
        const detail = cleanSystemOutput(systemId, stderr || "").trim();
        const exitMessage = `${label} failed at "${stepLabel}" with exit code ${exitCode}${detail ? `: ${detail.slice(0, 500)}` : ""}`;
        const message = ruleMatch?.message
          ? `${label} failed at "${stepLabel}": ${ruleMatch.message}`
          : ruleMatch && exitCode === 0
            ? `${label} failed at "${stepLabel}": output rule ${ruleMatch.ruleNumber} marked the step as failed.`
            : exitMessage;
        return finish("failed", message, exitCode);
      }

      const warning = ruleMatch?.outcome === "warning"
        ? `${label} step "${stepLabel}": ${outputRuleWarningMessage(ruleMatch, exitCode)}`
        : null;
      if (warning) {
        warnings.push(warning);
        outputStream.publish(systemId, { type: "warning", message: warning });
      }
      recordCurrentStep(warning ? "warning" : "success", warning);
      onProgress?.(index + 1, null, [...warnings]);
    }
    return warnings.length
      ? finish("warning", warnings.join("\n"), 0)
      : finish("success", `${label} finished`, 0);
  } catch (error) {
    if (isOperationCancelledError(error)) return finish("cancelled", `${label} cancelled`, null);
    return finish("failed", `${label} failed: ${String(error)}`, null);
  } finally {
    if (conn) sshManager.disconnect(conn);
  }
}

/**
 * Returns the result to stop with when the upgrade must not go ahead. A resumed
 * upgrade already ran its pre-upgrade script before the dashboard restarted.
 */
async function runPreUpgradeHook(
  session: UpgradeHookSession,
  resuming: boolean,
): Promise<OperationResult | null> {
  const { systemId } = session;
  if (session.setupError) {
    session.postOutcome = null;
    const message = `Could not prepare the upgrade scripts: ${session.setupError}`;
    outputStream.publish(systemId, { type: "error", message });
    return { success: false, output: message, hookFailed: true };
  }

  // The flag is already set by the interrupted run, so it cannot answer this any more.
  const interrupted = session.resumeHook?.phase === "pre_upgrade" ? session.resumeHook : undefined;
  if (session.postSteps.length > 0) {
    session.wasPostPending = interrupted
      ? interrupted.wasPostPending
      : !!systemService.getSystem(systemId)?.postUpgradePendingAt;
    if (!session.wasPostPending) systemService.setPostUpgradePending(systemId, true);
  }
  if (resuming || (!interrupted && session.preSteps.length === 0)) {
    session.preStagePassed = true;
    return null;
  }

  const steps = interrupted?.steps ?? session.preSteps;
  const reportProgress = (stepIndex: number, persistentInfo: PersistentCommandInfo | null, warnings: string[] = []) => {
    session.onHookProgress?.({
      phase: "pre_upgrade",
      steps,
      stepIndex,
      persistentInfo,
      wasPostPending: session.wasPostPending,
      turnOffCounts: session.turnOffCounts,
      // Stored to resume after a restart: masked like any stored output.
      ...(warnings.length ? { warnings: warnings.map(systemOutputCleaner(systemId)) } : {}),
    });
  };
  if (!interrupted) reportProgress(0, null);
  const result = await runUpgradeHookSteps(
    systemId,
    "pre_upgrade",
    steps,
    { LUDASH_OPERATION: session.operation },
    { resume: interrupted, onProgress: reportProgress },
  );
  if (result.status === "success" || result.status === "warning") {
    session.preStagePassed = true;
    if (result.status === "warning") session.preWarning = result.message;
    return null;
  }

  session.postOutcome = null;
  // Exiting non-zero, or an output rule failing a finished step, is a deliberate veto
  // and the script undoes its own work, so only a run with an unknown end state still
  // needs the post-upgrade script.
  const endStateKnown = !result.remoteStarted || (result.exitCode !== null && result.exitCode >= 0);
  if (session.postSteps.length > 0 && !session.wasPostPending && endStateKnown) {
    systemService.setPostUpgradePending(systemId, false);
  }
  if (result.status !== "cancelled") {
    return { success: false, output: result.message, hookFailed: true };
  }
  // Cancelling is not a veto, so the script may have stopped halfway. Later nodes
  // wait whenever this one may still need recovery.
  const recoveryPending = !endStateKnown || session.wasPostPending;
  return {
    success: false,
    output: result.message,
    cancelled: true,
    ...(recoveryPending ? { hookFailed: true } : {}),
  };
}

async function runPostUpgradeHook(
  session: UpgradeHookSession,
  result: OperationResult,
  completion?: { recheck: boolean },
): Promise<PostUpgradeOutcome | null> {
  if (session.postOutcome !== undefined) return session.postOutcome;
  if (!session.preStagePassed) {
    session.postOutcome = null;
    return null;
  }
  const { systemId } = session;
  const reportProgress = (stepIndex: number, persistentInfo: PersistentCommandInfo | null, warnings: string[] = []) => {
    const mask = systemOutputCleaner(systemId);
    session.onHookProgress?.({
      phase: "post_upgrade",
      steps: session.postSteps,
      stepIndex,
      persistentInfo,
      // Stored to resume after a restart: prepared like any stored output.
      upgradeResult: { ...result, output: storedText(result.output, mask, STEP_ERROR_LIMIT) },
      completion,
      ...(session.lastHistoryId !== undefined ? { historyId: session.lastHistoryId } : {}),
      ...(warnings.length ? { warnings: warnings.map(mask) } : {}),
    });
  };

  if (session.postSteps.length === 0) {
    // Without a script the recheck is still to come. A restart during it must not
    // look for the upgrade's remote files again: they are gone, as after a reboot.
    // An upgrade that may still be running is followed again instead.
    if (completion && !session.postBlockedReason) reportProgress(0, null);
    session.postOutcome = null;
    return null;
  }

  if (session.postBlockedReason) {
    const message = `${UPGRADE_HOOK_LABELS.post_upgrade} did not run: ${session.postBlockedReason}`;
    outputStream.publish(systemId, { type: "warning", message });
    session.postOutcome = { status: "skipped", message };
    return session.postOutcome;
  }

  // Claim the run first so a failure later in finalizing cannot start it twice.
  session.postOutcome = { status: "failed", message: `${UPGRADE_HOOK_LABELS.post_upgrade} did not finish` };
  renewActiveOperationSignal(systemId);
  const interrupted = session.resumeHook?.phase === "post_upgrade" ? session.resumeHook : undefined;
  if (!interrupted) reportProgress(0, null);
  const hookResult = await runUpgradeHookSteps(
    systemId,
    "post_upgrade",
    session.postSteps,
    {
      LUDASH_OPERATION: session.operation,
      LUDASH_UPGRADE_RESULT: upgradeResultEnv(result),
    },
    { connectAttempts: POST_UPGRADE_CONNECT_ATTEMPTS, resume: interrupted, onProgress: reportProgress },
  );
  if (hookResult.status === "success" || hookResult.status === "warning") {
    systemService.setPostUpgradePending(systemId, false);
  }
  session.postOutcome = { status: hookResult.status, message: hookResult.message };
  return session.postOutcome;
}

/**
 * The one exit for an upgrade: runs the post-upgrade script, then the recheck,
 * then publishes `done`. Every path that leaves an upgrade must disconnect first,
 * because the script needs its own connection from the same limited pool.
 */
async function finalizeUpgrade(
  session: UpgradeHookSession,
  result: OperationResult,
  completion?: { recheck: boolean },
): Promise<OperationResult> {
  const { systemId } = session;
  // Warnings from the pre-upgrade script belong to the upgrade, including the
  // result the post-upgrade script receives.
  // The message is kept even when the upgrade has its own warning or failed.
  const upgradeResult: OperationResult = session.preWarning
    ? {
        ...result,
        ...(result.success ? { warning: true } : {}),
        output: [result.output, session.preWarning].filter(Boolean).join("\n\n"),
      }
    : result;
  const post = await runPostUpgradeHook(session, upgradeResult, completion);

  if (completion) {
    if (completion.recheck) {
      // Cancelling the script should not also cancel the recheck after a real upgrade.
      if (post?.status === "cancelled") renewActiveOperationSignal(systemId);
      setActiveOperationPhase(systemId, "rechecking");
      await requestNotificationRuntimeSystemSync(systemId);
      outputStream.publish(systemId, { type: "phase", phase: "rechecking" });
      await recheckIntoEntry(systemId, session.lastHistoryId);
    }
    syncSystemNotificationHash(systemId);
  }

  const merged: OperationResult = withStateUnknown(session, !post || post.status === "success"
    ? upgradeResult
    : post.status === "warning"
      ? {
          ...upgradeResult,
          warning: upgradeResult.success || upgradeResult.warning,
          output: [upgradeResult.output, post.message].filter(Boolean).join("\n\n"),
        }
      : {
          ...upgradeResult,
          success: false,
          warning: false,
          hookFailed: true,
          cancelled: upgradeResult.cancelled || post.status === "cancelled",
          output: [upgradeResult.output, post.message].filter(Boolean).join("\n\n"),
        });
  outputStream.publish(systemId, {
    type: "done",
    success: merged.success,
    ...(merged.warning ? { warning: true } : {}),
    completedAt: getCurrentTimestamp(),
  });
  return merged;
}

/** Only a lost upgrade blocks the post-upgrade script for this reason. */
function withStateUnknown(session: UpgradeHookSession, result: OperationResult): OperationResult {
  return session.postBlockedReason === UPGRADE_STATE_UNKNOWN_REASON ? { ...result, stateUnknown: true } : result;
}

/** Re-runs a post-upgrade script that did not finish, from the system page. */
export async function runPendingPostUpgradeScript(systemId: number): Promise<OperationResult> {
  return withLock(systemId, async () => {
    const readOnly = readOnlyResult(systemId);
    if (readOnly) return readOnly;
    const system = systemService.getSystem(systemId);
    if (!system) return { success: false, output: "System not found" };
    setActiveOperation(systemId, { type: "post_upgrade", startedAt: getCurrentTimestamp() });
    await requestNotificationRuntimeSystemSync(systemId);
    outputStream.resetStream(systemId);
    try {
      const steps = resolveRuntimeSteps({ systemId, operation: "post_upgrade" });
      if (steps.length === 0) {
        const output = "No post-upgrade script is assigned to this system";
        outputStream.publish(systemId, { type: "error", message: output });
        outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
        return { success: false, output };
      }
      const result = await runUpgradeHookSteps(systemId, "post_upgrade", steps, {
        LUDASH_OPERATION: "manual",
        LUDASH_UPGRADE_RESULT: "unknown",
      });
      const success = result.status === "success" || result.status === "warning";
      if (success) systemService.setPostUpgradePending(systemId, false);
      const warning = result.status === "warning";
      outputStream.publish(systemId, {
        type: "done",
        success,
        ...(warning ? { warning: true } : {}),
        completedAt: getCurrentTimestamp(),
      });
      return {
        success,
        output: result.message,
        cancelled: result.status === "cancelled",
        hookFailed: !success,
        ...(warning ? { warning: true } : {}),
      };
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

export type GroupUpgradeScriptPhase = "group_pre_upgrade" | "group_post_upgrade";

const GROUP_UPGRADE_SCRIPT_LABELS: Record<GroupUpgradeScriptPhase, string> = {
  group_pre_upgrade: "Group pre-upgrade script",
  group_post_upgrade: "Group post-upgrade script",
};

/** Enough to pick a group script up again after a dashboard restart. */
export interface GroupUpgradeScriptProgress {
  /** A snapshot, so editing the script in between cannot shift the step position. */
  steps: RuntimeScriptStep[];
  stepIndex: number;
  persistentInfo: PersistentCommandInfo | null;
  warnings?: string[];
}

export interface GroupUpgradeScriptResult {
  status: UpgradeHookStatus;
  message: string;
  /** False when the script never started on the host, so it changed nothing. */
  remoteStarted: boolean;
  exitCode: number | null;
}

/**
 * Runs a dashboard group's pre- or post-upgrade script on the system the group
 * names for it, which need not be one of the systems being upgraded.
 */
export async function runGroupUpgradeScript(
  systemId: number,
  options: {
    phase: GroupUpgradeScriptPhase;
    scriptId: string;
    groupName: string;
    /** Names of the group's systems in the upgrade, one per line in LUDASH_GROUP_SYSTEMS. */
    systemNames: string[];
    /** LUDASH_OPERATION: the upgrade type, or "manual" for a run from the dashboard. */
    operation: string;
    /** LUDASH_UPGRADE_RESULT of a post-upgrade script. */
    upgradeResult?: string;
    resume?: GroupUpgradeScriptProgress;
    onProgress?: (progress: GroupUpgradeScriptProgress) => void;
    /** Asked until the script has started on the host, which may have to wait; a message skips it. */
    refuseStart?: () => string | null;
  },
): Promise<GroupUpgradeScriptResult> {
  const label = GROUP_UPGRADE_SCRIPT_LABELS[options.phase];
  return withLock(systemId, async () => {
    const notStarted = (message: string): GroupUpgradeScriptResult => ({
      status: "failed",
      message,
      remoteStarted: false,
      exitCode: null,
    });
    const system = systemService.getSystem(systemId);
    if (!system) return notStarted(`${label} failed: system not found`);
    // A step already running on the host before a restart is followed to its end,
    // but no new step starts once the system is read-only.
    if (!options.resume && systemService.isSystemReadOnly(system as { readOnly?: number | null })) {
      return notStarted(`${label} did not run on ${system.name}: ${systemService.READ_ONLY_SYSTEM_MESSAGE}`);
    }
    let started = !!options.resume && (options.resume.stepIndex > 0 || !!options.resume.persistentInfo);
    const refusal = started ? null : options.refuseStart?.();
    if (refusal) return notStarted(refusal);
    const refuseStepStart = () =>
      systemService.isSystemReadOnly(systemId)
        ? `${label} stopped on ${system.name}: ${systemService.READ_ONLY_SYSTEM_MESSAGE}`
        : started ? null : options.refuseStart?.() ?? null;
    let steps = options.resume?.steps;
    if (!steps) {
      try {
        steps = resolveGroupUpgradeScript(
          options.scriptId,
          options.phase === "group_pre_upgrade" ? "pre_upgrade" : "post_upgrade",
        ).steps;
      } catch (error) {
        return notStarted(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const runSteps = steps;

    setActiveOperation(systemId, {
      type: options.phase,
      startedAt: getCurrentTimestamp(),
      scriptId: options.scriptId,
      packageNames: [options.groupName],
    });
    await requestNotificationRuntimeSystemSync(systemId);
    outputStream.resetStream(systemId);
    try {
      const reportProgress = (stepIndex: number, persistentInfo: PersistentCommandInfo | null, warnings: string[] = []) => {
        if (persistentInfo) started = true;
        options.onProgress?.({
          steps: runSteps,
          stepIndex,
          persistentInfo,
          ...(warnings.length ? { warnings } : {}),
        });
      };
      if (!options.resume) reportProgress(0, null);
      const env: Record<string, string> = {
        LUDASH_OPERATION: options.operation,
        LUDASH_GROUP_NAME: options.groupName,
        LUDASH_GROUP_SYSTEMS: options.systemNames.join("\n"),
      };
      if (options.phase === "group_post_upgrade") {
        env.LUDASH_UPGRADE_RESULT = options.upgradeResult ?? "unknown";
      }
      const result = await runSystemScriptSteps(
        systemId,
        { label, action: options.phase, packages: [options.groupName] },
        runSteps,
        env,
        {
          // The host may be one of the systems that were just upgraded.
          connectAttempts: options.phase === "group_post_upgrade" ? POST_UPGRADE_CONNECT_ATTEMPTS : 1,
          resume: options.resume,
          onProgress: reportProgress,
          refuseStepStart,
        },
      );
      const success = result.status === "success" || result.status === "warning";
      outputStream.publish(systemId, {
        type: "done",
        success,
        ...(result.status === "warning" ? { warning: true } : {}),
        completedAt: getCurrentTimestamp(),
      });
      return result;
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

export type CustomActionTrigger = "manual" | "schedule";

/** Runs a custom action that the system offers, with its output streamed to the system page. */
export async function runCustomAction(
  systemId: number,
  scriptId: string,
  trigger: CustomActionTrigger = "manual",
): Promise<OperationResult> {
  return withLock(systemId, async () => {
    const system = systemService.getSystem(systemId);
    if (!system) return { success: false, output: "System not found" };
    const readOnly = readOnlyResult(systemId);
    if (readOnly) return readOnly;
    // Checked under the lock, since the action may have been removed while waiting.
    const script = getSystemCustomAction(systemId, scriptId);
    if (!script) return { success: false, output: "This custom action is not available on this system" };
    setActiveOperation(systemId, {
      type: "custom_action",
      startedAt: getCurrentTimestamp(),
      scriptId: script.id,
      packageNames: [script.name],
    });
    await requestNotificationRuntimeSystemSync(systemId);
    outputStream.resetStream(systemId);
    try {
      let steps: RuntimeScriptStep[];
      try {
        steps = resolveCustomActionSteps(script);
      } catch (error) {
        const output = `${script.name} failed: ${error instanceof Error ? error.message : String(error)}`;
        outputStream.publish(systemId, { type: "error", message: output });
        outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
        return { success: false, output };
      }
      const result = await runSystemScriptSteps(
        systemId,
        { label: script.name, action: "custom_action", packages: [script.name] },
        steps,
        { LUDASH_TRIGGER: trigger },
      );
      const success = result.status === "success" || result.status === "warning";
      const warning = result.status === "warning";
      outputStream.publish(systemId, {
        type: "done",
        success,
        ...(warning ? { warning: true } : {}),
        completedAt: getCurrentTimestamp(),
      });
      return {
        success,
        output: result.message,
        cancelled: result.status === "cancelled",
        ...(warning ? { warning: true } : {}),
      };
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

export async function applyUpgradeAll(
  systemId: number,
  options?: UpgradeAllExecutionOptions,
): Promise<OperationResult> {
  return runUpgradeAll(systemId, "upgrade_all", options);
}

/** Like applyUpgradeAll, with each manager's full-upgrade steps where it has them. */
export async function applyFullUpgradeAll(
  systemId: number,
  options?: UpgradeAllExecutionOptions,
): Promise<OperationResult> {
  return runUpgradeAll(systemId, "full_upgrade_all", options);
}

const WATCHTOWER_STOP_UNCONFIRMED =
  "Could not confirm that Watchtower stopped. Check the engine before starting another upgrade.";

async function stopWatchtower(
  systemId: number,
  conn: import("ssh2").Client | null | undefined,
  cleanup: string,
): Promise<boolean> {
  const ssh = getSSHManager();
  let temporary;
  try {
    if (!conn) {
      const system = systemService.getSystem(systemId);
      if (!system) return false;
      temporary = await ssh.connect(system as Record<string, unknown>, { systemId });
    }
    // Cancellation has already fired. Cleanup must finish independently.
    const result = await ssh.runCommand(conn ?? temporary!, cleanup, 30);
    return result.exitCode === 0;
  } catch {
    return false;
  } finally {
    if (temporary) ssh.disconnect(temporary);
  }
}

function getVisiblePackageNames(systemId: number, pkgManager: string): string[] {
  return uniquePackageNames(
    hiddenUpdateService.getVisibleCachedUpdates(systemId).filter((update) => update.pkgManager === pkgManager),
  );
}

/** One command of a manager's upgrade. */
interface UpgradeRun {
  /** The package, when the script runs once for each. */
  packageName: string | null;
  steps: RuntimeScriptStep[];
  command: string;
}

function createUpgradeRuns(steps: RuntimeScriptStep[], packageName: string | null = null): UpgradeRun[] {
  const command = buildMaintenanceCommand(steps);
  return command ? [{ packageName, steps, command }] : [];
}

/**
 * The commands that upgrade packages by name. A script that takes only one package runs
 * once for each, as commands of their own: output rules then judge every package, and
 * many packages cannot make a command too long for the host.
 */
function resolveUpgradeByNameRuns(
  systemId: number,
  pkgManager: string,
  pkgManagerConfig: ReturnType<typeof getManagerConfig>,
  packages: string[],
  options?: { separately?: boolean },
): UpgradeRun[] {
  const script = resolveScript(systemId, "upgrade_selected", pkgManager);
  const names = Array.from(new Set(packages));
  const resolve = (selected: string[]) =>
    resolveRuntimeSteps({ systemId, operation: "upgrade_selected", pkgManager, pkgManagerConfig, packages: selected });
  return options?.separately || (script && names.length > 1 && takesOnePackage(script))
    ? names.flatMap((name) => createUpgradeRuns(resolve([name]), name))
    : createUpgradeRuns(resolve(packages));
}

/** The command shown for a manager's upgrade. Its activity steps have each one in full. */
function describeUpgradeRuns(runs: UpgradeRun[]): string | null {
  if (runs.length === 0) return null;
  if (runs.length === 1) return runs[0].command;
  return `# Runs once for each package: ${runs.map((run) => run.packageName).join(", ")}\n${runs[0].command}`;
}

/**
 * The commands of an upgrade of everything for one manager. Managers without a
 * full upgrade (most but APT and DNF) use their normal upgrade instead, and custom
 * managers without that one upgrade all their visible updates by name. With
 * `packages`, only those are upgraded.
 *
 * Custom parsers can report names that no command accepts. Throwing for them would refuse
 * a whole Upgrade All batch, so the manager gets no command and its upgrade reports why.
 */
function resolveUpgradeAllRuns(
  systemId: number,
  operation: UpgradeAllOperation,
  pkgManager: string,
  pkgManagerConfig: ReturnType<typeof getManagerConfig>,
  packages?: string[],
): UpgradeRun[] {
  const resolveByName = (names: string[]) => names.every(isValidPackageName)
    ? resolveUpgradeByNameRuns(systemId, pkgManager, pkgManagerConfig, names)
    : [];
  if (packages) return resolveByName(packages);
  let steps = resolveRuntimeSteps({ systemId, operation, pkgManager, pkgManagerConfig });
  if (!steps.length && operation !== "upgrade_all") {
    steps = resolveRuntimeSteps({ systemId, operation: "upgrade_all", pkgManager, pkgManagerConfig });
  }
  if (steps.length || !isCustomPackageManager(pkgManager)) return createUpgradeRuns(steps);
  const names = getVisiblePackageNames(systemId, pkgManager);
  return names.length ? resolveByName(names) : [];
}

/**
 * Why resolveUpgradeAllRuns found no command for a manager, or null when the manager has
 * nothing to upgrade.
 */
function explainMissingUpgradeCommand(
  systemId: number,
  pkgManager: string,
  packages?: string[],
): { status: "failed" | "warning"; message: string } | null {
  const names = packages ?? getVisiblePackageNames(systemId, pkgManager);
  if (!names.length) return null;
  const invalidNames = names.filter((name) => !isValidPackageName(name));
  if (invalidNames.length && resolveScript(systemId, "upgrade_selected", pkgManager)) {
    return {
      status: "failed",
      message: `Not upgraded, as these package names are invalid: ${invalidNames.map((name) => name.slice(0, 80)).join(", ")}`,
    };
  }
  if (packages) return { status: "failed", message: "No selected-package upgrade script" };
  return { status: "warning", message: "Not upgraded, as no upgrade script is assigned" };
}

/** Records a manager without a command in the queued entry, if there is one, or in a new one. */
function recordSkippedManager(
  systemId: number,
  operation: UpgradeAllOperation,
  pkgManager: string,
  { status, message }: { status: "failed" | "warning"; message: string },
  queuedHistoryId?: number,
): number {
  if (!queuedHistoryId) return logHistory(systemId, operation, pkgManager, status, { error: message });
  // The entry was queued with the commands of all managers.
  getDb().update(updateHistory)
    .set({ pkgManager, command: null, startedAt: getCurrentTimestamp() })
    .where(eq(updateHistory.id, queuedHistoryId))
    .run();
  finishEntry(queuedHistoryId, status, { error: message });
  return queuedHistoryId;
}

/**
 * A full upgrade skips packages on hold, but naming one makes APT refuse the whole
 * command. The update list cannot tell them from other kept-back packages, so ask the host.
 */
async function withoutHeldAptPackages(
  conn: import("ssh2").Client,
  updates: VisibleCachedUpdate[],
): Promise<VisibleCachedUpdate[]> {
  const { stdout } = await getSSHManager().runCommand(conn, "apt-mark showhold 2>/dev/null", 30);
  // Packages of a foreign architecture are listed as name:arch.
  const held = new Set(stdout.split("\n").map((line) => line.trim().split(":")[0]));
  return updates.filter((update) => !held.has(update.packageName));
}

function getCachedUpdateCount(systemId: number): number {
  return getDb().select().from(updateCache).where(eq(updateCache.systemId, systemId)).all().length;
}

function getCachedUpdateCounts(systemId: number): Map<string, number> {
  const counts = new Map<string, number>();
  const rows = getDb().select({ pkgManager: updateCache.pkgManager }).from(updateCache)
    .where(eq(updateCache.systemId, systemId)).all();
  for (const { pkgManager } of rows) counts.set(pkgManager, (counts.get(pkgManager) ?? 0) + 1);
  return counts;
}

interface ManagerUpgradeResult {
  success: boolean;
  /** An output rule asked for attention, or the connection was lost for a while. */
  warning: boolean;
  /** Reconnecting checked for updates after the last command, so no other check is needed. */
  rechecked: boolean;
  /** The last command may still be running on the host, so nothing else may be started. */
  stateUnknown: boolean;
  output: string;
  /** Set when the upgrade was cancelled, with the result of the whole operation. */
  cancelled?: OperationResult;
}

function describeNotStarted(names?: string[]): string {
  return `Not upgraded, as the SSH connection was lost and the upgrade before may still be running${names ? `: ${names.join(", ")}` : ""}`;
}

function describeTurnedOff(pkgManager: string, names?: string[]): string {
  return `Not upgraded, as ${pkgManager} was turned off${names?.length ? `: ${names.join(", ")}` : ""}`;
}

function turnedOffDuringStep(pkgManager: string): string {
  return `${pkgManager} was turned off while this ran, so its result is not used`;
}

/**
 * Runs the commands of one manager's upgrade and records them in its activity entry, with
 * a step for each. One that fails does not keep the others from running, and neither does
 * a lost connection once the command it interrupted has ended. Turning the manager off does:
 * a command that is running ends, but no other is started.
 */
async function runManagerUpgrade(args: {
  systemId: number;
  pkgManager: string;
  runs: UpgradeRun[];
  historyId: number;
  packageInfo?: { packageCount: number; packages: string };
  hooks: UpgradeHookSession;
  sudoPassword?: string;
  secretInput: SecretInput | null;
  getConnection: () => Promise<import("ssh2").Client>;
  closeConnection: () => void;
  turnOffs: PkgManagerTurnOffWatch;
  /** The first command is already running on the host. */
  resume?: QueuedUpgradeResumeState;
  /** Not called for a resumed command: what is stored about it still holds, and finds it after another restart. */
  onRunStarted?: (index: number, preUpgradeUpdateCount: number, finishedRuns: FinishedRuns) => void;
  onPersistentInfo?: (run: UpgradeRun, info: PersistentCommandInfo) => void;
}): Promise<ManagerUpgradeResult> {
  const { systemId, pkgManager, runs, historyId, packageInfo, hooks, secretInput } = args;
  const signal = getCancellationSignal(systemId);
  // What ran before a restart, stored below after each command.
  const steps = args.resume
    ? parseJsonArray(getDb().select({ steps: updateHistory.steps }).from(updateHistory)
        .where(eq(updateHistory.id, historyId)).get()?.steps ?? null) as ActivityStep[]
    : [];
  const finished = args.resume?.progress?.finishedRuns;
  const outputs = [...(finished?.outputs ?? [])];
  const stdouts = [...(finished?.stdouts ?? [])];
  const errors = [...(finished?.errors ?? [])];
  let failed = !!finished?.failed;
  let entryWarning = !!finished?.warning;
  let reconnected = false;
  let rechecked = false;
  let stateUnknown = false;
  // The cache still lists what was upgraded since the last check.
  let upgradedSinceCheck = finished?.upgradedSinceCheck ?? 0;

  for (const [index, run] of runs.entries()) {
    const resume = index === 0 ? args.resume : undefined;
    if (index > 0) throwIfActiveOperationCancelled(systemId);
    const conn = resume ? undefined : await args.getConnection();
    if (index > 0) throwIfActiveOperationCancelled(systemId);
    if (!resume && args.turnOffs.wasTurnedOff(pkgManager)) {
      const message = describeTurnedOff(pkgManager, runs.slice(index).flatMap((entry) => entry.packageName ?? []));
      // Selected packages were asked for by name, so leaving some out is a failure.
      if (packageInfo) failed = true;
      else entryWarning = true;
      errors.push(message);
      outputs.push(`[${pkgManager}] ${message}`);
      outputStream.publish(systemId, { type: "warning", message: `[${pkgManager}] ${message}` });
      finishEntry(historyId, failed ? "failed" : "warning", {
        ...packageInfo,
        steps,
        output: clipForHistory(systemId, stdouts.filter(Boolean).join("\n"), STEP_OUTPUT_LIMIT),
        error: clipErrorForHistory(systemId, errors.join("\n")),
      });
      break;
    }
    const { command } = run;
    const startedAt = getCurrentTimestamp();
    const preUpgradeUpdateCount = resume?.preUpgradeUpdateCount ?? getCachedUpdateCount(systemId) - upgradedSinceCheck;
    if (!resume) {
      const clip = (texts: string[], separator: string) => {
        const text = clipForHistory(systemId, texts.filter(Boolean).join(separator), STEP_OUTPUT_LIMIT);
        return text ? [text] : [];
      };
      args.onRunStarted?.(index, preUpgradeUpdateCount, {
        failed,
        warning: entryWarning,
        errors: clip(errors, "\n"),
        outputs: clip(outputs, "\n\n"),
        stdouts: clip(stdouts, "\n"),
        upgradedSinceCheck,
      });
    }
    outputStream.publish(systemId, { type: "started", command, pkgManager, startedAt });
    if (run.packageName) outputStream.publish(systemId, { type: "phase", phase: run.packageName });
    const capture = captureCommandOutput(systemId);

    const result = resume
      ? await attemptReconnection(systemId, resume.persistentInfo, preUpgradeUpdateCount, capture.onData, secretInput, pkgManager)
      : await getSSHManager().runPersistentCommand(conn!, command, 3600, args.sudoPassword, capture.onData, {
          signal,
          secretInput,
          onPersistentInfo: (info) => {
            setActiveOperationPersistentInfo(systemId, info);
            args.onPersistentInfo?.(run, info);
          },
        });

    let { stdout, stderr, exitCode } = result;
    let inferred = "serverRebooted" in result && result.serverRebooted === true;
    // A resumed upgrade's result comes from reconnecting, which may have rechecked.
    let recheckSteps = resume ? (result as ReconnectionResult).recheckSteps ?? [] : [];
    stateUnknown = "timedOut" in result && !!result.timedOut;
    reconnected = false;
    rechecked = "rechecked" in result && !!result.rechecked;

    if (exitCode === EXIT_MONITORING_LOST && result.persistentInfo) {
      // Connection lost — attempt reconnection
      args.closeConnection();
      const reconnection = await attemptReconnection(
        systemId,
        result.persistentInfo,
        preUpgradeUpdateCount,
        capture.onData,
        secretInput,
        pkgManager,
      );
      if (reconnection.timedOut) stateUnknown = true;
      stdout = reconnection.stdout || stdout;
      stderr = reconnection.stderr;
      exitCode = reconnection.exitCode;
      inferred = reconnection.serverRebooted;
      recheckSteps = reconnection.recheckSteps ?? [];
      rechecked = !!reconnection.rechecked;
      reconnected = true;
    }
    if (stateUnknown) hooks.postBlockedReason = UPGRADE_STATE_UNKNOWN_REASON;

    const combinedOutput = capture.forDisplay(stdout || stderr);
    const recordStep = (status: ActivityStepStatus, error: string | null) => {
      steps.push(createActivityStep({
        label: run.packageName,
        pkgManager,
        command,
        output: combinedOutput,
        error,
        status,
        startedAt,
        completedAt: getCurrentTimestamp(),
      }), ...recheckSteps);
      stdouts.push(stdout);
    };
    const getStoredOutput = () => clipForHistory(systemId, stdouts.filter(Boolean).join("\n"), STEP_OUTPUT_LIMIT);

    if (isCancelledResult(exitCode)) {
      const cleanup = watchtowerCleanup(pkgManager, command);
      const unconfirmed = cleanup && !await stopWatchtower(systemId, reconnected ? undefined : conn, cleanup);
      if (unconfirmed) hooks.postBlockedReason = UPGRADE_STATE_UNKNOWN_REASON;
      const message = unconfirmed ? WATCHTOWER_STOP_UNCONFIRMED : hooks.postBlockedReason ? stderr : "Operation cancelled";
      const status = unconfirmed ? "failed" : "cancelled";
      // With what a check after a reboot ran before it was cancelled.
      recordStep(status, message);
      finishEntry(historyId, status, { ...packageInfo, steps, output: getStoredOutput(), error: message });
      outputStream.publish(systemId, { type: "warning", message });
      args.closeConnection();
      return {
        success: false,
        warning: false,
        rechecked,
        stateUnknown,
        output: message,
        cancelled: { success: false, output: message, cancelled: !unconfirmed },
      };
    }

    const outcome = classifyMaintenanceCommand({
      systemId,
      pmName: pkgManager,
      steps: run.steps,
      stdout,
      stderr,
      exitCode,
      combinedOutput,
      ruleOutput: capture.raw || combinedOutput,
      inferred,
      reconnectionUsed: reconnected,
    });
    recordStep(outcome.status, outcome.stepError);
    if (!outcome.success) failed = true;
    if (outcome.status === "warning") entryWarning = true;
    if (outcome.stepError) errors.push(run.packageName ? `${run.packageName}: ${outcome.stepError}` : outcome.stepError);
    const prefix = `[${pkgManager}] `;
    outputs.push(run.packageName ? `${prefix}${run.packageName}: ${outcome.output.slice(prefix.length)}` : outcome.output);
    if (rechecked) upgradedSinceCheck = 0;
    else if (outcome.success) upgradedSinceCheck += 1;

    const left = runs.slice(index + 1);
    if (left.length && stateUnknown) {
      const message = describeNotStarted(left.map((entry) => entry.packageName!));
      failed = true;
      errors.push(message);
      outputs.push(prefix + message);
      outputStream.publish(systemId, { type: "warning", message: prefix + message });
    }
    if (!left.length || stateUnknown) {
      finishEntry(historyId, failed ? "failed" : entryWarning ? "warning" : "success", {
        ...packageInfo,
        steps,
        output: getStoredOutput(),
        error: clipErrorForHistory(systemId, errors.length ? errors.join("\n") : null),
      });
      break;
    }
    getDb().update(updateHistory)
      .set({ steps: serializeActivitySteps(steps, systemOutputCleaner(systemId)) })
      .where(eq(updateHistory.id, historyId))
      .run();
  }

  return { success: !failed, warning: entryWarning, rechecked, stateUnknown, output: outputs.join("\n\n") };
}

/** The managers that an upgrade of everything runs, or why there is nothing for it to upgrade. */
function selectUpgradeAllManagers(
  systemId: number,
  system: NonNullable<ReturnType<typeof systemService.getSystem>>,
  operation: UpgradeAllOperation,
  pkgManagerConfigs: PackageManagerConfigs | null,
  options?: UpgradeAllExecutionOptions,
): { pkgManagers: string[]; remaining: Map<string, VisibleCachedUpdate[]>; nothingToUpgrade: string | null } {
  const remaining = getRemainingPackages(systemId, operation, pkgManagerConfigs, options?.excludedPackages);
  // A resumed upgrade follows the interrupted manager first, whatever the cache lists now.
  const resumedManager = options?.resume?.pkgManager;
  const cachedManagers = getUpgradeAllPkgManagers(
    systemId, system, options?.onlyPkgManagers, options?.queuedPkgManagers,
  );
  const managers = resumedManager
    ? [
        resumedManager,
        ...(options?.resume?.progress?.remainingManagers
          ?? cachedManagers.slice(cachedManagers.indexOf(resumedManager) + 1)),
      ]
    : cachedManagers;
  const candidates = managers.filter(manager =>
    manager === resumedManager || remaining.get(manager)?.length !== 0
  );
  const pkgManagers = candidates.filter(manager =>
    !isContainerEngine(manager) || manager === resumedManager ||
    (systemService.getActivePkgManagers(system).includes(manager) && resolveUpgradeAllRuns(
      systemId, operation, manager, getManagerConfig(pkgManagerConfigs, manager),
    ).length > 0)
  );
  if (pkgManagers.length) return { pkgManagers, remaining, nothingToUpgrade: null };

  const turnedOff = options?.queuedPkgManagers?.filter((name) => isPkgManagerTurnedOff(systemId, name)) ?? [];
  const limitedTo = options?.onlyPkgManagers ?? options?.queuedPkgManagers;
  const nothingToUpgrade = candidates.length
    ? `Watchtower is disabled for ${candidates.join(", ")}. Check for updates again.`
    : remaining.size
      ? "Every available update was left out of this upgrade"
      : turnedOff.length
        ? describeTurnedOff(turnedOff.join(", "))
        : limitedTo?.length
          ? `No ${limitedTo.join(", ")} updates are left to upgrade`
          : "No package manager detected";
  return { pkgManagers, remaining, nothingToUpgrade };
}

/** Why a queued upgrade that has not started would upgrade nothing now, or null if it would. */
export function explainNothingToUpgrade(
  systemId: number,
  operation: UpgradeAllOperation,
  options: UpgradeAllSelection & Pick<UpgradeAllExecutionOptions, "queuedPkgManagers">,
): string | null {
  const readOnly = readOnlyResult(systemId);
  if (readOnly) return readOnly.output;
  const system = systemService.getSystem(systemId);
  if (!system) return "System not found";
  const configs = withDefaultUpgradeModeOverride(getSystemPackageManagerConfigs(system), options.defaultUpgradeModeOverride);
  return selectUpgradeAllManagers(systemId, system, operation, configs, options).nothingToUpgrade;
}

async function runUpgradeAll(
  systemId: number,
  operation: UpgradeAllOperation,
  options?: UpgradeAllExecutionOptions,
): Promise<OperationResult> {
  return withLock(systemId, async () => {
    // Resuming only follows an upgrade that started before the system became read-only.
    if (!options?.resume && !options?.resumeHook) {
      const readOnly = readOnlyResult(systemId);
      if (readOnly) {
        if (options?.queuedHistoryId) {
          finishEntry(options.queuedHistoryId, "failed", { error: readOnly.output });
        }
        return readOnly;
      }
    }
    let unfinishedHistoryId = options?.resume?.historyId ?? options?.queuedHistoryId;
    const now = getCurrentTimestamp();
    setActiveOperation(systemId, { type: operation, startedAt: now });
    await requestNotificationRuntimeSystemSync(systemId);
    outputStream.resetStream(systemId);
    try {
    const system = systemService.getSystem(systemId);
    if (!system) {
      return { success: false, output: "System not found" };
    }
    if (options?.resumeHook?.phase === "post_upgrade") {
      // The upgrade already ended before the restart, so only its script is left.
      const hooks = createUpgradeHookSession(systemId, operation, options);
      hooks.postSteps = options.resumeHook.steps;
      hooks.preStagePassed = true;
      hooks.lastHistoryId = options.resumeHook.historyId;
      return await finalizeUpgrade(hooks, options.resumeHook.upgradeResult, options.resumeHook.completion);
    }
    const pkgManagerConfigs = withDefaultUpgradeModeOverride(
      getSystemPackageManagerConfigs(system),
      options?.defaultUpgradeModeOverride,
    );

    const db = getDb();
    const resumedManager = options?.resume?.pkgManager;
    const interruptedPreHook = options?.resumeHook?.phase === "pre_upgrade" ? options.resumeHook : undefined;
    const turnOffs = watchPkgManagerTurnOffs(
      systemId, options?.resume?.progress?.turnOffCounts ?? interruptedPreHook?.turnOffCounts,
    );
    const { pkgManagers, remaining, nothingToUpgrade } = selectUpgradeAllManagers(
      systemId, system, operation, pkgManagerConfigs, options,
    );
    // What a pre-upgrade script changed before a restart still has to be undone.
    const preHookStarted = !!interruptedPreHook && (interruptedPreHook.stepIndex > 0 || !!interruptedPreHook.persistentInfo);
    if (nothingToUpgrade && !preHookStarted) {
      if (interruptedPreHook && !interruptedPreHook.wasPostPending) systemService.setPostUpgradePending(systemId, false);
      if (options?.queuedHistoryId) finishEntry(options.queuedHistoryId, "failed", { error: nothingToUpgrade });
      return { success: false, output: nothingToUpgrade };
    }

    const allCommands: string[] = [];
    // A resumed upgrade keeps how the managers before the current one went.
    const allOutputs: string[] = [...(options?.resume?.progress?.outputs ?? [])];
    let overallSuccess = !options?.resume?.progress?.failed;
    let recheck = true;
    let managerWarning = !!options?.resume?.progress?.warning;
    // The queued entry goes to the first manager that is upgraded or skipped.
    let queuedHistoryId = options?.queuedHistoryId;
    const skippedEntries: Array<{ historyId: number; error: string }> = [];

    const sshManager = getSSHManager();
    const sudoPassword = systemService.getSudoPassword(system as Record<string, unknown>);
    let conn: import("ssh2").Client | undefined;
    const closeConnection = () => {
      if (conn) try { sshManager.disconnect(conn); } catch {}
      conn = undefined;
    };
    const hooks = createUpgradeHookSession(systemId, operation, options);
    hooks.turnOffCounts = turnOffs.counts;
    try {
      throwIfActiveOperationCancelled(systemId);
      const preHookStop = await runPreUpgradeHook(hooks, !!options?.resume);
      if (preHookStop) {
        if (options?.queuedHistoryId) {
          finishEntry(options.queuedHistoryId, preHookStop.cancelled ? "cancelled" : "failed", {
            error: preHookStop.output,
          });
          unfinishedHistoryId = undefined;
        }
        return await finalizeUpgrade(hooks, preHookStop);
      }
      throwIfActiveOperationCancelled(systemId);
      if (nothingToUpgrade) {
        if (options?.queuedHistoryId) finishEntry(options.queuedHistoryId, "failed", { error: nothingToUpgrade });
        unfinishedHistoryId = undefined;
        outputStream.publish(systemId, { type: "warning", message: nothingToUpgrade });
        return await finalizeUpgrade(hooks, { success: false, output: nothingToUpgrade });
      }
      if (!options?.resume) {
        publishSshConnectionStep(
          (msg) => outputStream.publish(systemId, msg),
          getStoredActiveOperation(systemId)?.startedAt ?? getCurrentTimestamp(),
        );
        conn = await sshManager.connect(system as Record<string, unknown>, {
          systemId,
        });
        throwIfActiveOperationCancelled(systemId);
      }

      const skipManager = (pmName: string, skipped: { status: "failed" | "warning"; message: string }) => {
        if (skipped.status === "failed") overallSuccess = false;
        else managerWarning = true;
        allOutputs.push(`[${pmName}] ${skipped.message}`);
        outputStream.publish(systemId, { type: "warning", message: `[${pmName}] ${skipped.message}` });
        // Recorded right away, as a later manager can fail or be cancelled.
        const historyId = recordSkippedManager(systemId, operation, pmName, skipped, queuedHistoryId);
        skippedEntries.push({ historyId, error: skipped.message });
        if (queuedHistoryId) unfinishedHistoryId = undefined;
        queuedHistoryId = undefined;
      };

      for (const pmName of pkgManagers) {
        throwIfActiveOperationCancelled(systemId);
        const isResumeStep = resumedManager === pmName;
        // One that already runs on the host is still followed to its end.
        if (!isResumeStep && turnOffs.wasTurnedOff(pmName)) {
          skipManager(pmName, { status: "warning", message: describeTurnedOff(pmName) });
          continue;
        }
        if (!isResumeStep && !conn) {
          conn = await sshManager.connect(system as Record<string, unknown>, {
            systemId,
          });
          throwIfActiveOperationCancelled(systemId);
        }
        let updates = remaining.get(pmName);
        if (updates && !isResumeStep && pmName === "apt" && updates.some((update) => update.isKeptBack)) {
          updates = await withoutHeldAptPackages(conn!, updates);
          if (updates.length === 0) {
            allOutputs.push("[apt] The packages left to upgrade are on hold");
            continue;
          }
        }
        const managerConfig = getManagerConfig(pkgManagerConfigs, pmName);
        const resumedPackages = isResumeStep ? options?.resume?.progress?.packages : undefined;
        let runs = resumedPackages
          ? resolveUpgradeByNameRuns(systemId, pmName, managerConfig, resumedPackages, { separately: true })
          : resolveUpgradeAllRuns(
              systemId,
              operation,
              pmName,
              managerConfig,
              updates?.length ? uniquePackageNames(updates) : undefined,
            );
        const usesWatchtower = runs.some((run) => run.steps.some((step) => step.usesWatchtower));
        // A resumed process already has its environment; the secrets are only needed to
        // keep redacting its output, unless more packages follow.
        const secretInput = isResumeStep && (resumedPackages?.length ?? 1) === 1
          ? resolveSecretInputForRedaction(system, pmName, usesWatchtower)
          : resolveSecretInput(system, pmName, usesWatchtower);
        runs = runs.map((run) => ({ ...run, command: withSecretEnvNote(run.command, secretInput) }));
        if (isResumeStep) {
          if (resumedPackages && runs.length < resumedPackages.length) {
            overallSuccess = false;
            allOutputs.push(`[${pmName}] No selected-package upgrade script`);
          }
          // The command that runs is the one that was started, whatever the script is now.
          const current = runs[0] ?? { packageName: resumedPackages?.[0] ?? null, steps: [] };
          // Only a script that runs once for each package has more commands after it.
          runs = [{ ...current, command: options!.resume!.command }, ...(resumedPackages ? runs.slice(1) : [])];
        }
        const cmd = describeUpgradeRuns(runs);
        if (!cmd) {
          const skipped = explainMissingUpgradeCommand(systemId, pmName, updates && uniquePackageNames(updates));
          if (skipped) skipManager(pmName, skipped);
          continue;
        }
        allCommands.push(cmd);
        const stepStartedAt = getCurrentTimestamp();
        const histId =
          isResumeStep
            ? options!.resume!.historyId
            : queuedHistoryId ?? insertStartedEntry(systemId, operation, pmName, cmd, stepStartedAt);
        unfinishedHistoryId = histId;
        hooks.lastHistoryId = histId;
        if (isResumeStep || histId === queuedHistoryId) {
          const shownCommand = resumedPackages
            ? db.select({ command: updateHistory.command }).from(updateHistory).where(eq(updateHistory.id, histId)).get()?.command
            : null;
          markEntryStarted(histId, pmName, shownCommand ?? cmd, stepStartedAt);
        }
        queuedHistoryId = undefined;
        const result = await runManagerUpgrade({
          systemId,
          pkgManager: pmName,
          runs,
          historyId: histId,
          hooks,
          sudoPassword,
          secretInput,
          getConnection: async () => conn ??= await sshManager.connect(system as Record<string, unknown>, { systemId }),
          closeConnection,
          turnOffs,
          resume: isResumeStep ? options!.resume : undefined,
          onRunStarted: (index, preUpgradeUpdateCount, finishedRuns) => options?.onStepStarted?.({
            historyId: histId,
            pkgManager: pmName,
            command: runs[index].command,
            preUpgradeUpdateCount,
            progress: {
              failed: !overallSuccess,
              warning: managerWarning,
              outputs: allOutputs.map((output) => clipForHistory(systemId, output, STEP_OUTPUT_LIMIT)),
              ...(runs[index].packageName ? { packages: runs.slice(index).map((run) => run.packageName!) } : {}),
              ...(index > 0 ? { finishedRuns } : {}),
              remainingManagers: pkgManagers.slice(pkgManagers.indexOf(pmName) + 1),
              turnOffCounts: turnOffs.counts,
            },
          }),
          onPersistentInfo: (run, info) => options?.onPersistentInfo?.({
            historyId: histId,
            pkgManager: pmName,
            command: run.command,
            info,
          }),
        });
        if (result.cancelled) {
          unfinishedHistoryId = undefined;
          return await finalizeUpgrade(hooks, result.cancelled);
        }
        if (!result.success) overallSuccess = false;
        if (result.warning) managerWarning = true;
        // A command that may still be running could not be checked reliably.
        recheck = !result.rechecked && !result.stateUnknown;
        allOutputs.push(result.output);
        unfinishedHistoryId = undefined;

        if (result.stateUnknown) {
          for (const pkgManager of pkgManagers.slice(pkgManagers.indexOf(pmName) + 1)) {
            const message = describeNotStarted();
            allOutputs.push(`[${pkgManager}] ${message}`);
            outputStream.publish(systemId, { type: "warning", message: `[${pkgManager}] ${message}` });
            logHistory(systemId, operation, pkgManager, "failed", { error: message, startedAt: getCurrentTimestamp() });
            overallSuccess = false;
          }
          break;
        }
      }

      if (allCommands.length === 0 && (queuedHistoryId || skippedEntries.length)) {
        const error = allOutputs.join("\n") || "No upgrade command available";
        if (queuedHistoryId) finishEntry(queuedHistoryId, "failed", { error });
        // Nothing was upgraded at all, so a warning is not enough.
        for (const entry of skippedEntries) finishEntry(entry.historyId, "failed", { error: entry.error });
        if (conn) {
          sshManager.disconnect(conn);
          conn = undefined;
        }
        return await finalizeUpgrade(hooks, { success: false, output: error });
      }

      // Re-check after upgrade (skip if reconnection already ran one, or it may still be running)
      if (conn) {
        sshManager.disconnect(conn);
        conn = undefined;
      }
      return await finalizeUpgrade(
        hooks,
        { success: overallSuccess, output: allOutputs.join("\n\n"), warning: managerWarning && overallSuccess },
        { recheck },
      );
    } catch (e) {
      if (conn) {
        sshManager.disconnect(conn);
        conn = undefined;
      }
      if (isOperationCancelledError(e)) {
        if (unfinishedHistoryId) finishEntry(unfinishedHistoryId, "cancelled", { error: e.message });
        // A skipped manager took the queued entry, so nothing else would show the cancellation.
        else if (skippedEntries.length) logHistory(systemId, operation, pkgManagers.join(","), "cancelled", { error: e.message });
        outputStream.publish(systemId, { type: "warning", message: e.message });
        return await finalizeUpgrade(hooks, { success: false, output: e.message, cancelled: true });
      }
      if (unfinishedHistoryId) {
        finishEntry(unfinishedHistoryId, "failed", { error: String(e) });
      } else logHistory(
        systemId,
        operation,
        pkgManagers.join(","),
        "failed",
        {
          command: allCommands.join(" && "),
          steps: allCommands.length
            ? createSingleStepHistory({
                label: null,
                pkgManager: pkgManagers[0] || "unknown",
                command: allCommands[allCommands.length - 1] || allCommands[0],
                output: null,
                error: String(e),
                status: "failed",
              })
            : undefined,
          error: String(e),
        }
      );
      outputStream.publish(systemId, { type: "error", message: String(e) });
      return await finalizeUpgrade(hooks, { success: false, output: String(e) });
    } finally {
      if (conn) sshManager.disconnect(conn);
    }
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

export function supportsFullUpgrade(systemId: number): boolean {
  const system = systemService.getSystem(systemId);
  if (!system) return false;
  const pkgManagerConfigs = getSystemPackageManagerConfigs(system);
  const pkgManagers = systemService.getActivePkgManagers(system);
  return pkgManagers.some((pmName) => {
    return resolveRuntimeSteps({
      systemId,
      operation: "full_upgrade_all",
      pkgManager: pmName,
      pkgManagerConfig: getManagerConfig(pkgManagerConfigs, pmName),
    }).length > 0;
  });
}

export interface AutoremoveSupport {
  supportedManagers: string[];
  skippedManagers: string[];
}

const autoremoveSupportErrors = new Map<number, string>();

/**
 * What autoremove covers on a system, or nothing when its scripts cannot be resolved, so
 * that one broken script does not fail a page that lists every system.
 */
export function getAutoremoveSupport(systemId: number): AutoremoveSupport {
  try {
    const support = resolveAutoremoveSupport(systemId);
    autoremoveSupportErrors.delete(systemId);
    return support;
  } catch (error) {
    const message = String(error);
    // The dashboard asks again every few seconds, so each error is logged only once.
    if (autoremoveSupportErrors.get(systemId) !== message) {
      autoremoveSupportErrors.set(systemId, message);
      logger.error("Autoremove scripts could not be resolved", { systemId, error: message });
    }
    return { supportedManagers: [], skippedManagers: [] };
  }
}

function resolveAutoremoveSupport(systemId: number): AutoremoveSupport {
  const system = systemService.getSystem(systemId);
  if (!system) return { supportedManagers: [], skippedManagers: [] };
  const pkgManagerConfigs = getSystemPackageManagerConfigs(system);
  const supportedManagers: string[] = [];
  const skippedManagers: string[] = [];

  for (const pmName of systemService.getActivePkgManagers(system)) {
    const steps = resolveRuntimeSteps({
      systemId,
      operation: "autoremove",
      pkgManager: pmName,
      pkgManagerConfig: getManagerConfig(pkgManagerConfigs, pmName),
    });
    (steps[0]?.command ? supportedManagers : skippedManagers).push(pmName);
  }

  return { supportedManagers, skippedManagers };
}

/**
 * The package managers an autoremove runs for, also when it is limited to some. Throws when
 * the system's scripts cannot be resolved.
 */
export function getAutoremoveManagers(systemId: number, onlyPkgManagers?: string[]): string[] {
  const { supportedManagers } = resolveAutoremoveSupport(systemId);
  return onlyPkgManagers ? supportedManagers.filter((name) => onlyPkgManagers.includes(name)) : supportedManagers;
}

export async function applyAutoremove(
  systemId: number,
  { onlyPkgManagers }: { onlyPkgManagers?: string[] } = {},
): Promise<OperationResult> {
  return withLock(systemId, async () => {
    const readOnly = readOnlyResult(systemId);
    if (readOnly) return readOnly;
    const now = getCurrentTimestamp();
    setActiveOperation(systemId, { type: "autoremove", startedAt: now });
    await requestNotificationRuntimeSystemSync(systemId);
    outputStream.resetStream(systemId);
    try {
      const system = systemService.getSystem(systemId);
      if (!system) return { success: false, output: "System not found" };

      const pkgManagerConfigs = getSystemPackageManagerConfigs(system);
      const turnOffs = watchPkgManagerTurnOffs(systemId);
      const supportedManagers = getAutoremoveManagers(systemId, onlyPkgManagers);
      if (!supportedManagers.length) {
        return {
          success: false,
          output: onlyPkgManagers
            ? `Autoremove is not supported for ${onlyPkgManagers.join(", ")} on this system`
            : "Autoremove is not supported for this system",
        };
      }

      const allCommands: string[] = [];
      const allOutputs: string[] = [];
      let overallSuccess = true;
      let monitoringLost = false;
      let ruleWarning = false;
      const sshManager = getSSHManager();
      const signal = getCancellationSignal(systemId);
      const sudoPassword = systemService.getSudoPassword(system as Record<string, unknown>);
      let conn;
      let lastHistoryId: number | undefined;

      try {
        throwIfActiveOperationCancelled(systemId);
        publishSshConnectionStep(
          (msg) => outputStream.publish(systemId, msg),
          getStoredActiveOperation(systemId)?.startedAt ?? getCurrentTimestamp(),
        );
        conn = await sshManager.connect(system as Record<string, unknown>, { systemId });
        throwIfActiveOperationCancelled(systemId);

        for (const pmName of supportedManagers) {
          throwIfActiveOperationCancelled(systemId);
          if (turnOffs.wasTurnedOff(pmName)) {
            const message = `Not run, as ${pmName} was turned off`;
            ruleWarning = true;
            allOutputs.push(`[${pmName}] ${message}`);
            outputStream.publish(systemId, { type: "warning", message: `[${pmName}] ${message}` });
            logHistory(systemId, "autoremove", pmName, "warning", { error: message });
            continue;
          }
          const steps = resolveRuntimeSteps({
            systemId,
            operation: "autoremove",
            pkgManager: pmName,
            pkgManagerConfig: getManagerConfig(pkgManagerConfigs, pmName),
          });
          const maintenanceCommand = buildMaintenanceCommand(steps);
          if (!maintenanceCommand) continue;
          const secretInput = resolveSecretInput(system, pmName);
          const cmd = withSecretEnvNote(maintenanceCommand, secretInput);

          allCommands.push(cmd);
          const stepStartedAt = getCurrentTimestamp();
          const histId = insertStartedEntry(systemId, "autoremove", pmName, cmd, stepStartedAt);
          lastHistoryId = histId;
          outputStream.publish(systemId, { type: "started", command: cmd, pkgManager: pmName, startedAt: stepStartedAt });
          const capture = captureCommandOutput(systemId);
          let result;
          try {
            result = await sshManager.runPersistentCommand(
              conn,
              cmd,
              3600,
              sudoPassword,
              capture.onData,
              {
                signal,
                secretInput,
                onPersistentInfo: (info) => setActiveOperationPersistentInfo(systemId, info),
              },
            );
          } catch (error) {
            if (isOperationCancelledError(error)) throw error;
            result = { stdout: "", stderr: String(error), exitCode: -1 };
          }
          const stepCompletedAt = getCurrentTimestamp();
          const combinedOutput = capture.forDisplay(result.stdout || result.stderr);

          if (isCancelledResult(result.exitCode)) {
            finishEntry(histId, "cancelled", {
              steps: createSingleStepHistory({
                label: null,
                pkgManager: pmName,
                command: cmd,
                output: combinedOutput,
                error: "Operation cancelled",
                status: "cancelled",
                startedAt: stepStartedAt,
                completedAt: stepCompletedAt,
              }),
              output: clipForHistory(systemId, result.stdout, STEP_OUTPUT_LIMIT),
              error: "Operation cancelled",
            });
            outputStream.publish(systemId, { type: "warning", message: "Operation cancelled" });
            outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
            return { success: false, output: "Operation cancelled", cancelled: true };
          }

          if (result.exitCode === EXIT_MONITORING_LOST) {
            monitoringLost = true;
            overallSuccess = false;
            const warning = "Could not confirm that autoremove finished. The remote process may still be running.";
            allOutputs.push(`[${pmName}] ${warning}`);
            finishEntry(histId, "warning", {
              steps: createSingleStepHistory({
                label: null,
                pkgManager: pmName,
                command: cmd,
                output: combinedOutput,
                error: warning,
                status: "warning",
                startedAt: stepStartedAt,
                completedAt: stepCompletedAt,
              }),
              output: clipForHistory(systemId, result.stdout, STEP_OUTPUT_LIMIT),
              error: warning,
            });
            outputStream.publish(systemId, { type: "warning", message: warning });
            break;
          }

          const outcome = classifyMaintenanceCommand({
            systemId,
            pmName,
            steps,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            combinedOutput,
            ruleOutput: capture.raw || combinedOutput,
            inferred: false,
            reconnectionUsed: false,
          });
          if (!outcome.success) overallSuccess = false;
          if (outcome.status === "warning") ruleWarning = true;
          allOutputs.push(outcome.output);
          finishEntry(histId, outcome.status, {
            steps: createSingleStepHistory({
              label: null,
              pkgManager: pmName,
              command: cmd,
              output: combinedOutput,
              error: outcome.stepError,
              status: outcome.status,
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            }),
            output: clipForHistory(systemId, result.stdout, STEP_OUTPUT_LIMIT),
            error: clipErrorForHistory(systemId, outcome.stepError),
          });
        }

        if (conn) {
          sshManager.disconnect(conn);
          conn = undefined;
        }
        if (!monitoringLost) {
          setActiveOperationPhase(systemId, "rechecking");
          await requestNotificationRuntimeSystemSync(systemId);
          outputStream.publish(systemId, { type: "phase", phase: "rechecking" });
          await recheckIntoEntry(systemId, lastHistoryId);
          syncSystemNotificationHash(systemId);
        }

        const combinedOutput = allOutputs.join("\n\n");
        const warning = monitoringLost || (ruleWarning && overallSuccess);
        outputStream.publish(systemId, {
          type: "done",
          success: overallSuccess,
          ...(warning && overallSuccess ? { warning: true } : {}),
          completedAt: getCurrentTimestamp(),
        });
        return { success: overallSuccess, output: combinedOutput, warning };
      } catch (error) {
        if (isOperationCancelledError(error)) {
          outputStream.publish(systemId, { type: "warning", message: error.message });
          outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
          return { success: false, output: error.message, cancelled: true };
        }
        logHistory(systemId, "autoremove", supportedManagers.join(","), "failed", {
          command: allCommands.join(" && "),
          error: String(error),
        });
        outputStream.publish(systemId, { type: "error", message: String(error) });
        outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
        return { success: false, output: String(error) };
      } finally {
        if (conn) sshManager.disconnect(conn);
      }
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

export async function applyUpgradePackage(
  systemId: number,
  packageName: string
): Promise<OperationResult> {
  return applyUpgradePackages(systemId, [packageName]);
}

export async function applyUpgradePackages(
  systemId: number,
  packageNames: string[],
  options?: { /** Upgrades only packages of this manager. */ onlyPkgManager?: string },
): Promise<OperationResult> {
  return withLock(systemId, async () => {
    const system = systemService.getSystem(systemId);
    if (!system) {
      return { success: false, output: "System not found" };
    }
    const readOnly = readOnlyResult(systemId);
    if (readOnly) return readOnly;
    const pkgManagerConfigs = getSystemPackageManagerConfigs(system);

    const turnOffs = watchPkgManagerTurnOffs(systemId);
    let selected: SelectedPackageUpgradeResolution;
    try {
      selected = resolveSelectedPackageUpgrades(systemId, packageNames, options?.onlyPkgManager);
    } catch (error) {
      return { success: false, output: String(error instanceof Error ? error.message : error) };
    }

    const now = getCurrentTimestamp();
    setActiveOperation(systemId, {
      type: "upgrade_package",
      startedAt: now,
      packageName: selected.packageNames[0],
      packageNames: selected.packageNames,
    });
    await requestNotificationRuntimeSystemSync(systemId);
    outputStream.resetStream(systemId);

    try {
      const groupedUpdates = new Map<string, string[]>();
      for (const update of selected.updates) {
        const packagesForManager = groupedUpdates.get(update.pkgManager) ?? [];
        packagesForManager.push(update.packageName);
        groupedUpdates.set(update.pkgManager, packagesForManager);
      }

      const sshManager = getSSHManager();
      const sudoPassword = systemService.getSudoPassword(system as Record<string, unknown>);
      const selectedPackagesJson = JSON.stringify(selected.packageNames);
      const allCommands: string[] = [];
      const allOutputs: string[] = [];
      let overallSuccess = true;
      let recheck = true;
      let managerWarning = false;
      let unfinishedHistoryId: number | undefined;
      let conn: import("ssh2").Client | undefined;
      const closeConnection = () => {
        if (conn) try { sshManager.disconnect(conn); } catch {}
        conn = undefined;
      };
      const hooks = createUpgradeHookSession(systemId, "upgrade_package");

      try {
        throwIfActiveOperationCancelled(systemId);
        const preHookStop = await runPreUpgradeHook(hooks, false);
        if (preHookStop) return await finalizeUpgrade(hooks, preHookStop);
        throwIfActiveOperationCancelled(systemId);
        publishSshConnectionStep(
          (msg) => outputStream.publish(systemId, msg),
          getStoredActiveOperation(systemId)?.startedAt ?? getCurrentTimestamp(),
        );
        conn = await sshManager.connect(system as Record<string, unknown>, {
          systemId,
        });
        throwIfActiveOperationCancelled(systemId);

        for (const [pmName, packagesForManager] of groupedUpdates) {
          throwIfActiveOperationCancelled(systemId);
          if (turnOffs.wasTurnedOff(pmName)) {
            const message = describeTurnedOff(pmName, packagesForManager);
            overallSuccess = false;
            allOutputs.push(`[${pmName}] ${message}`);
            outputStream.publish(systemId, { type: "warning", message: `[${pmName}] ${message}` });
            logHistory(systemId, "upgrade_package", pmName, "failed", {
              packageCount: packagesForManager.length,
              packages: JSON.stringify(packagesForManager),
              error: message,
              startedAt: getCurrentTimestamp(),
            });
            continue;
          }
          const resolvedRuns = resolveUpgradeByNameRuns(
            systemId,
            pmName,
            getManagerConfig(pkgManagerConfigs, pmName),
            packagesForManager,
          );
          const usesWatchtower = resolvedRuns.some((run) => run.steps.some((step) => step.usesWatchtower));
          const secretInput = resolvedRuns.length ? resolveSecretInput(system, pmName, usesWatchtower) : null;
          const runs = resolvedRuns.map((run) => ({ ...run, command: withSecretEnvNote(run.command, secretInput) }));
          const cmd = describeUpgradeRuns(runs);
          if (!cmd) {
            overallSuccess = false;
            allOutputs.push(`[${pmName}] No selected-package upgrade script`);
            continue;
          }
          allCommands.push(cmd);

          const histId = insertStartedEntry(systemId, "upgrade_package", pmName, cmd);
          unfinishedHistoryId = histId;
          hooks.lastHistoryId = histId;
          const result = await runManagerUpgrade({
            systemId,
            pkgManager: pmName,
            runs,
            historyId: histId,
            packageInfo: { packageCount: selected.packageNames.length, packages: selectedPackagesJson },
            turnOffs,
            hooks,
            sudoPassword,
            secretInput,
            getConnection: async () => conn ??= await sshManager.connect(system as Record<string, unknown>, { systemId }),
            closeConnection,
          });
          unfinishedHistoryId = undefined;
          if (result.cancelled) return await finalizeUpgrade(hooks, result.cancelled);
          if (!result.success) overallSuccess = false;
          if (result.warning) managerWarning = true;
          recheck = !result.rechecked && !result.stateUnknown;
          allOutputs.push(result.output);

          if (result.stateUnknown) {
            const managers = Array.from(groupedUpdates.keys());
            for (const pkgManager of managers.slice(managers.indexOf(pmName) + 1)) {
              const packages = groupedUpdates.get(pkgManager)!;
              const message = describeNotStarted(packages);
              allOutputs.push(`[${pkgManager}] ${message}`);
              outputStream.publish(systemId, { type: "warning", message: `[${pkgManager}] ${message}` });
              logHistory(systemId, "upgrade_package", pkgManager, "failed", {
                packageCount: packages.length,
                packages: JSON.stringify(packages),
                error: message,
                startedAt: getCurrentTimestamp(),
              });
              overallSuccess = false;
            }
            break;
          }
        }

        if (conn) {
          sshManager.disconnect(conn);
          conn = undefined;
        }

        return await finalizeUpgrade(
          hooks,
          {
            success: overallSuccess,
            output: allOutputs.join("\n\n"),
            warning: managerWarning && overallSuccess,
          },
          { recheck },
        );
      } catch (e) {
        if (conn) {
          sshManager.disconnect(conn);
          conn = undefined;
        }
        const packageInfo = { packageCount: selected.packageNames.length, packages: selectedPackagesJson };
        if (isOperationCancelledError(e)) {
          if (unfinishedHistoryId) finishEntry(unfinishedHistoryId, "cancelled", { ...packageInfo, error: e.message });
          outputStream.publish(systemId, { type: "warning", message: e.message });
          return await finalizeUpgrade(hooks, { success: false, output: e.message, cancelled: true });
        }
        if (unfinishedHistoryId) finishEntry(unfinishedHistoryId, "failed", { ...packageInfo, error: String(e) });
        else logHistory(systemId, "upgrade_package", Array.from(groupedUpdates.keys()).join(","), "failed", {
          ...packageInfo,
          command: allCommands.join(" && "),
          steps: allCommands.length
            ? createSingleStepHistory({
                label: null,
                pkgManager: Array.from(groupedUpdates.keys())[0] || "unknown",
                command: allCommands[allCommands.length - 1] || allCommands[0],
                output: null,
                error: String(e),
                status: "failed",
              })
            : undefined,
          error: String(e),
        });
        outputStream.publish(systemId, { type: "error", message: String(e) });
        return await finalizeUpgrade(hooks, { success: false, output: String(e) });
      } finally {
        if (conn) sshManager.disconnect(conn);
      }
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

const PRE_REBOOT_SAFETY_CHECKS_LABEL = "Pre-reboot safety checks";
const SSH_CONNECT_STEP_LABEL = "Connect over SSH";

function publishSshConnectionStep(
  publish: (msg: outputStream.WsMessage) => void,
  startedAt: string,
  pkgManager = "system",
): void {
  publish({
    type: "started",
    command: "",
    pkgManager,
    startedAt,
  });
  publish({ type: "phase", phase: SSH_CONNECT_STEP_LABEL });
}

function isProxmoxBackupGuardStep(step: { label: string | null }): boolean {
  return step.label === PRE_REBOOT_SAFETY_CHECKS_LABEL;
}

function normalizeProxmoxBackupGuardMessage(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const blockedLine = lines.find((line) => line.startsWith("Reboot blocked:"));
  if (blockedLine) return blockedLine;
  return "Reboot blocked: could not verify Proxmox backup activity.";
}

const REBOOT_TARGET_CHANGED_MESSAGE =
  "Not rebooted: the connection settings of the system or its jump host changed while the reboot was waiting";

class RebootTargetChangedError extends Error {}

type SSHClient = import("ssh2").Client;

/** What differs after a reboot. A part that the system hides is null. */
export interface BootMarker {
  bootId: string | null;
  initStart: string | null;
}

export const UNKNOWN_BOOT_MARKER: BootMarker = { bootId: null, initStart: null };

/**
 * Prints the parts of a `BootMarker` in one line, with `?` for a hidden one. Containers such as
 * LXC show the boot ID of their host, which a restart of the container keeps, but their init
 * process starts again. FreeBSD does not tell when init started, but each boot gets a new ID,
 * so the constant `-` stands in for it.
 */
const BOOT_MARKER_COMMAND = [
  "boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)",
  "init=$(sed 's/.*) //' /proc/1/stat 2>/dev/null | cut -d' ' -f20)",
  `[ -n "$boot" ] || { boot=$(sysctl -b kern.boot_id 2>/dev/null | od -An -tx1 | tr -d '[:space:]'); [ -z "$boot" ] || init=-; }`,
  `echo "ludash-boot \${boot:-?} \${init:-?}"`,
].join("; ");

/**
 * Null when the probe did not finish. A system that shuts down can cut it off at any point, and
 * a channel that closes without an exit code counts as success, so the whole line must be there.
 */
async function readBootMarker(conn: SSHClient, signal?: AbortSignal | null): Promise<BootMarker | null> {
  const { stdout, exitCode } = await getSSHManager().runCommand(conn, BOOT_MARKER_COMMAND, 10, undefined, undefined, signal);
  const match = exitCode === 0 ? /^ludash-boot (\S+) (\S+)\r?\n/m.exec(stdout) : null;
  if (!match) return null;
  const [bootId, initStart] = match.slice(1).map((part) => part === "?" ? null : part);
  return { bootId, initStart };
}

/** Only parts known from both before and after tell anything. */
function hasRestarted(before: BootMarker, after: BootMarker): boolean {
  return (["bootId", "initStart"] as const).some((part) =>
    before[part] !== null && after[part] !== null && before[part] !== after[part]);
}

/**
 * Waits until a system that got a reboot command is back, and returns whether it is. It can
 * still answer while it shuts down, so its boot marker from before the reboot must have changed.
 * When the host hides a part of the marker, it also counts as back once it answers again after
 * it was seen offline.
 */
export async function waitForReboot(
  systemId: number,
  { route, bootMarker, intervalMs, timeoutMs }: { route: string; bootMarker: BootMarker; intervalMs: number; timeoutMs: number },
): Promise<boolean> {
  const sshManager = getSSHManager();
  const deadline = Date.now() + timeoutMs;
  const isMarkerComplete = bootMarker.bootId !== null && bootMarker.initStart !== null;
  let wasOffline = false;
  while (Date.now() < deadline) {
    await waitForRetry(intervalMs, null);
    const system = systemService.getSystem(systemId);
    const isRouteUnchanged = () => {
      const current = systemService.getSystem(systemId);
      return !!current && systemService.connectionRouteKey(current) === route;
    };
    // Another machine that answers would not tell that this one is back.
    if (!system || !isRouteUnchanged()) return false;
    let conn: SSHClient | undefined;
    try {
      conn = await sshManager.connect(system as Record<string, unknown>, {
        systemId,
        beforeConnect: () => {
          if (!isRouteUnchanged()) throw new RebootTargetChangedError(REBOOT_TARGET_CHANGED_MESSAGE);
        },
      });
      const marker = await readBootMarker(conn);
      // An unfinished probe is no answer: the connection may have ended with the shutdown.
      if (marker && (hasRestarted(bootMarker, marker) || (!isMarkerComplete && wasOffline))) return true;
    } catch (error) {
      if (error instanceof RebootTargetChangedError) return false;
      // Not tried, so the system was not seen offline. The next round reads it again.
      if (error instanceof ConnectionSettingsChangedError) continue;
      wasOffline = true;
    } finally {
      if (conn) sshManager.disconnect(conn);
    }
  }
  return false;
}

interface ReservedReboot {
  /** The `connectionRouteKey` from when the system was reserved. */
  reservedRoute: string;
  /** Receives what `waitForReboot` compares, read right before the reboot. */
  onBootMarker: (marker: BootMarker) => void;
}

/**
 * Reboots a system, unless a bulk reboot reserved it. Only that one passes options. A reboot
 * is refused once the route differs from the one it was requested for, so it never reaches a
 * machine nobody chose.
 */
export async function rebootSystem(systemId: number, options?: ReservedReboot): Promise<RebootResult> {
  const isReservedByOther = () => !options && getReservation(systemId) !== null;
  const busy: RebootResult = { success: false, message: SYSTEM_BUSY_MESSAGE, busy: true };
  if (isReservedByOther()) return busy;
  const requested = systemService.getSystem(systemId);
  const requestedRoute = options?.reservedRoute ?? (requested && systemService.connectionRouteKey(requested));
  return withLock(systemId, async () => {
    // It may have been reserved while this waited for another operation.
    if (isReservedByOther()) return busy;
    if (systemService.isSystemReadOnly(systemId)) {
      return { success: false, message: systemService.READ_ONLY_SYSTEM_MESSAGE };
    }
    const now = getCurrentTimestamp();
    setActiveOperation(systemId, { type: "reboot", startedAt: now });
    await requestNotificationRuntimeSystemSync(systemId);
    outputStream.resetStream(systemId);
    try {
      const system = systemService.getSystem(systemId);
      if (!system) return { success: false, message: "System not found" };
      // Both the record that is connected with and the current one, which can differ by then.
      const assertRouteUnchanged = () => {
        const current = systemService.getSystem(systemId);
        if (!current || [system, current].some((entry) => systemService.connectionRouteKey(entry) !== requestedRoute)) {
          throw new RebootTargetChangedError(REBOOT_TARGET_CHANGED_MESSAGE);
        }
      };

      const sshManager = getSSHManager();
      const signal = getCancellationSignal(systemId);
      const sudoPassword = systemService.getSudoPassword(system as Record<string, unknown>);
      const steps = resolveRuntimeSteps({ systemId, operation: "reboot" });
      if (!steps.length) return { success: false, message: "No reboot script configured" };
      const historyStartedAt = getCurrentTimestamp();
      const histId = insertStartedEntry(
        systemId,
        "reboot",
        "system",
        steps.map((step) => step.command).join(" && "),
        historyStartedAt,
      );
      const activitySteps: ActivityStep[] = [];
      let connectionStep: ActivityStep | null = null;
      const getStoredSteps = () => connectionStep ? [connectionStep, ...activitySteps] : activitySteps;

      let conn;
      try {
        throwIfActiveOperationCancelled(systemId);
        publishSshConnectionStep((msg) => outputStream.publish(systemId, msg), historyStartedAt);
        conn = await sshManager.connect(system as Record<string, unknown>, {
          systemId,
          beforeConnect: assertRouteUnchanged,
        });
        connectionStep = createActivityStep({
          label: SSH_CONNECT_STEP_LABEL,
          pkgManager: "system",
          command: "",
          output: null,
          error: null,
          status: "success",
          startedAt: historyStartedAt,
          completedAt: getCurrentTimestamp(),
        });
        if (options) options.onBootMarker(await readBootMarker(conn, signal) ?? UNKNOWN_BOOT_MARKER);
        throwIfActiveOperationCancelled(systemId);

        for (const step of steps) {
          const cmd = step.command;
          const label = step.label || null;
          const stepStartedAt = getCurrentTimestamp();
          outputStream.publish(systemId, { type: "started", command: cmd, pkgManager: "system", startedAt: stepStartedAt });
          if (label) outputStream.publish(systemId, { type: "phase", phase: label });

          const capture = captureCommandOutput(systemId);
          const result = await sshManager.runCommand(conn, cmd, 30, sudoPassword, capture.onData, signal);
          const stepCompletedAt = getCurrentTimestamp();
          const combinedOutput = capture.forDisplay(result.stdout || result.stderr);

          if (isCancelledResult(result.exitCode)) {
            const message = "Operation cancelled";
            activitySteps.push(createActivityStep({
              label,
              pkgManager: "system",
              command: cmd,
              output: combinedOutput,
              error: message,
              status: "cancelled",
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            }));
            finishEntry(histId, "cancelled", {
              steps: getStoredSteps(),
              error: message,
            });
            outputStream.publish(systemId, { type: "warning", message });
            outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
            return { success: false, message, cancelled: true };
          }

          if (result.exitCode !== 0) {
            const errorText = result.stderr || result.stdout || combinedOutput || `reboot exited with code ${result.exitCode}`;
            if (!isProxmoxBackupGuardStep(step) && isExpectedRebootDisconnect(errorText)) {
              const outputText = combinedOutput || "Reboot command sent (connection closed)";
              activitySteps.push(createActivityStep({
                label,
                pkgManager: "system",
                command: cmd,
                output: outputText,
                error: null,
                status: "success",
                startedAt: stepStartedAt,
                completedAt: stepCompletedAt,
              }));
              systemService.markUnreachable(systemId);
              finishEntry(histId, "success", {
                steps: getStoredSteps(),
                output: outputText,
              });
              outputStream.publish(systemId, { type: "done", success: true, completedAt: getCurrentTimestamp() });
              return { success: true, message: "Reboot command sent" };
            }

            const blocked = isProxmoxBackupGuardStep(step);
            const message = blocked
              ? normalizeProxmoxBackupGuardMessage(errorText)
              : `Reboot failed: ${errorText}`;
            activitySteps.push(createActivityStep({
              label,
              pkgManager: "system",
              command: cmd,
              output: combinedOutput,
              error: message,
              status: "failed",
              startedAt: stepStartedAt,
              completedAt: stepCompletedAt,
            }));
            finishEntry(histId, "failed", {
              steps: getStoredSteps(),
              output: combinedOutput,
              error: message,
            });
            outputStream.publish(systemId, { type: "error", message });
            outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
            return { success: false, message, blocked };
          }

          activitySteps.push(createActivityStep({
            label,
            pkgManager: "system",
            command: cmd,
            output: combinedOutput,
            error: null,
            status: "success",
            startedAt: stepStartedAt,
            completedAt: stepCompletedAt,
          }));
        }

        systemService.markUnreachable(systemId);
        finishEntry(histId, "success", {
          steps: getStoredSteps(),
          output: "Reboot command sent",
        });
        outputStream.publish(systemId, { type: "done", success: true, completedAt: getCurrentTimestamp() });
        return { success: true, message: "Reboot command sent" };
      } catch (e) {
        if (isOperationCancelledError(e)) {
          const stepCompletedAt = getCurrentTimestamp();
          const step = conn ? steps[Math.min(activitySteps.length, steps.length - 1)] : null;
          if (!conn && !connectionStep) {
            connectionStep = createActivityStep({
              label: SSH_CONNECT_STEP_LABEL,
              pkgManager: "system",
              command: "",
              output: null,
              error: e.message,
              status: "cancelled",
              startedAt: historyStartedAt,
              completedAt: stepCompletedAt,
            });
          } else if (step) {
            activitySteps.push(createActivityStep({
              label: step.label || null,
              pkgManager: "system",
              command: step.command,
              output: null,
              error: e.message,
              status: "cancelled",
              startedAt: stepCompletedAt,
              completedAt: stepCompletedAt,
            }));
          }
          finishEntry(histId, "cancelled", {
            steps: getStoredSteps(),
            error: e.message,
          });
          outputStream.publish(systemId, { type: "warning", message: e.message });
          outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
          return { success: false, message: e.message, cancelled: true };
        }
        const errMsg = e instanceof Error ? e.message : String(e);
        const stepCompletedAt = getCurrentTimestamp();
        if (!conn) {
          const message = isSSHAuthenticationError(e)
            ? "SSH authentication failed. No reboot command was sent. Check the assigned credential and run Test Connection in Edit System."
            : e instanceof RebootTargetChangedError ? errMsg : `Reboot failed: ${errMsg}`;
          connectionStep = createActivityStep({
            label: SSH_CONNECT_STEP_LABEL,
            pkgManager: "system",
            command: "",
            output: null,
            error: message,
            status: "failed",
            startedAt: historyStartedAt,
            completedAt: stepCompletedAt,
          });
          finishEntry(histId, "failed", {
            steps: getStoredSteps(),
            error: message,
          });
          outputStream.publish(systemId, { type: "error", message });
          outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
          return { success: false, message };
        }
        const currentStep = steps[Math.min(activitySteps.length, steps.length - 1)];
        if (currentStep && isProxmoxBackupGuardStep(currentStep)) {
          const message = "Reboot blocked: could not verify Proxmox backup activity.";
          activitySteps.push(createActivityStep({
            label: currentStep.label || null,
            pkgManager: "system",
            command: currentStep.command,
            output: null,
            error: message,
            status: "failed",
            startedAt: stepCompletedAt,
            completedAt: stepCompletedAt,
          }));
          finishEntry(histId, "failed", {
            steps: getStoredSteps(),
            error: message,
          });
          outputStream.publish(systemId, { type: "error", message });
          outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
          return { success: false, message, blocked: true };
        }
        if (isExpectedRebootDisconnect(errMsg)) {
          if (currentStep) {
            activitySteps.push(createActivityStep({
              label: currentStep.label || null,
              pkgManager: "system",
              command: currentStep.command,
              output: "Reboot command sent (connection closed)",
              error: null,
              status: "success",
              startedAt: stepCompletedAt,
              completedAt: stepCompletedAt,
            }));
          }
          systemService.markUnreachable(systemId);
          finishEntry(histId, "success", {
            steps: getStoredSteps(),
            output: "Reboot command sent (connection closed)",
          });
          outputStream.publish(systemId, { type: "done", success: true, completedAt: getCurrentTimestamp() });
          return { success: true, message: "Reboot command sent" };
        }
        if (currentStep) {
          activitySteps.push(createActivityStep({
            label: currentStep.label || null,
            pkgManager: "system",
            command: currentStep.command,
            output: null,
            error: errMsg,
            status: "failed",
            startedAt: stepCompletedAt,
            completedAt: stepCompletedAt,
          }));
        }
        finishEntry(histId, "failed", {
          steps: getStoredSteps(),
          error: errMsg,
        });
        outputStream.publish(systemId, { type: "error", message: errMsg });
        outputStream.publish(systemId, { type: "done", success: false, completedAt: getCurrentTimestamp() });
        return { success: false, message: `Reboot failed: ${errMsg}` };
      } finally {
        if (conn) {
          try { sshManager.disconnect(conn); } catch {}
        }
      }
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

const RESTART_SERVICE_TIMEOUT_SECONDS = 180;

export class RestartServicesRequestError extends Error {}

export interface RestartServicesResult {
  success: boolean;
  status: "success" | "warning" | "failed" | "cancelled";
  message: string;
  restarted: string[];
  failed: string[];
}

function isCommandTimeout(stderr: string): boolean {
  return /^Command timed out after \d+s$/.test(stderr.trim());
}

const RESTART_FAILURE_REASON_MAX_LENGTH = 200;

/** First meaningful line of a failed restart, so the summary says why it failed. */
function restartFailureReason(systemId: number, output: string, exitCode: number): string {
  const line = systemOutputCleaner(systemId)(output)
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && !/^Sorry, try again\.?$/.test(entry));
  if (!line) return `exited with code ${exitCode}`;
  return line.length > RESTART_FAILURE_REASON_MAX_LENGTH
    ? `${line.slice(0, RESTART_FAILURE_REASON_MAX_LENGTH)}…`
    : line;
}

/** sudo refused the command: no matching NOPASSWD rule and no usable password. */
function isSudoRefusal(reason: string): boolean {
  return /^sudo: /.test(reason) || /\bis not allowed to execute\b/.test(reason);
}

function describeRestartFailures(failed: string[], reasons: Map<string, string>): string {
  const lines = [`Could not restart: ${failed.join(", ")}`];
  for (const unit of failed) {
    const reason = reasons.get(unit);
    if (reason) lines.push(`${unit}: ${reason}`);
  }
  const reasonList = failed.map((unit) => reasons.get(unit)).filter((reason): reason is string => !!reason);
  if (reasonList.length > 0 && reasonList.every(isSudoRefusal)) {
    lines.push(
      "sudo refused the restart. The generated sudoers file lists the restart rules commented out: "
        + "uncomment the exact rule for each service, or the wildcard rule, to allow restarts.",
    );
  }
  return lines.join("\n");
}

/** Checks a restart request against the latest scan; only flagged services can be restarted. */
function validateRestartRequest(
  systemId: number,
  units: unknown,
): { requested: string[]; system: NonNullable<ReturnType<typeof systemService.getSystem>> } {
  if (!Array.isArray(units) || units.length === 0) {
    throw new RestartServicesRequestError("Select at least one service to restart");
  }
  const requested = [...new Set(units)];
  if (requested.length > MAX_SERVICES_PER_RESTART) {
    throw new RestartServicesRequestError(`At most ${MAX_SERVICES_PER_RESTART} services can be restarted at once`);
  }
  const system = systemService.getSystem(systemId);
  if (!system) throw new RestartServicesRequestError("System not found");
  if (system.readOnly === 1) {
    throw new RestartServicesRequestError(systemService.READ_ONLY_SYSTEM_MESSAGE);
  }
  if (system.serviceRestartEnabled !== 1) {
    throw new RestartServicesRequestError("Service restart detection is turned off for this system");
  }
  const info = systemService.parseServiceRestartInfo(system.serviceRestartInfo);
  if (info?.init === "other" && !hasCustomRestartScript(systemId)) {
    throw new RestartServicesRequestError(
      "This host runs neither systemd nor OpenRC, and no OpenWrt services could be read (this needs a root login), so the built-in restart script cannot restart its services. Restart them on the host, or assign a custom restart script.",
    );
  }
  if (info?.stale) {
    throw new RestartServicesRequestError(
      "The service list is out of date after an earlier restart. Refresh the system first.",
    );
  }
  // Services only needrestart reported count only while it is turned on.
  const flagged = new Set(info?.services
    .filter((service) => !service.needrestartOnly || system.serviceRestartNeedrestart === 1)
    .map((service) => service.unit) ?? []);
  const invalid = requested.filter((unit) => !isValidServiceName(unit) || !flagged.has(unit));
  if (invalid.length > 0) {
    throw new RestartServicesRequestError(
      `Not flagged for restart: ${invalid.map((unit) => String(unit).slice(0, 64)).join(", ")}. Refresh the system and try again.`,
    );
  }
  return { requested: requested as string[], system };
}

/**
 * Restarts services that still run replaced files. The restart script runs
 * once per service; a failed service does not stop the others. System info is
 * collected again afterwards so the list reflects what is still outdated.
 */
export async function restartServices(systemId: number, units: unknown): Promise<RestartServicesResult> {
  validateRestartRequest(systemId, units);
  return withLock(systemId, async () => {
    setActiveOperation(systemId, { type: "restart_services", startedAt: getCurrentTimestamp() });
    try {
      await requestNotificationRuntimeSystemSync(systemId);
      // Validate after the last await and connect with the very record that was
      // validated: an edit made while waiting cannot redirect the restart.
      const { requested, system } = validateRestartRequest(systemId, units);
      return await runServiceRestarts(systemId, requested, system);
    } finally {
      clearActiveOperation(systemId);
      await requestNotificationRuntimeSystemSync(systemId);
    }
  });
}

/** Must reach `sshManager.connect` without awaiting anything, so `system` is still current. */
async function runServiceRestarts(
  systemId: number,
  requested: string[],
  system: NonNullable<ReturnType<typeof systemService.getSystem>>,
): Promise<RestartServicesResult> {
  outputStream.resetStream(systemId);
  const publish = (message: outputStream.WsMessage) => outputStream.publish(systemId, message);
  const restarted: string[] = [];
  const failed: string[] = [];
  const activitySteps: ActivityStep[] = [];
  const historyStartedAt = getCurrentTimestamp();
  let histId: number | null = null;
  // Set once system info ran after the restarts: the live view's last step is
  // then its own, and each failed restart was already shown on its step.
  let systemInfoRan = false;

  const finish = (
    status: RestartServicesResult["status"],
    message: string,
  ): RestartServicesResult => {
    // Services that were never attempted, for example after a connection failure, did not restart.
    failed.push(...requested.filter((unit) => !restarted.includes(unit) && !failed.includes(unit)));
    if (histId !== null) {
      finishEntry(histId, status, {
        steps: activitySteps,
        packageCount: requested.length,
        packages: JSON.stringify(requested),
        ...(status === "success" ? { output: message } : { error: message }),
      });
    }
    const lastStep = activitySteps.at(-1);
    const summaryOnOwnStep = systemInfoRan && status !== "cancelled";
    if (summaryOnOwnStep && lastStep?.status === "cancelled") {
      publish({ type: "warning", message: lastStep.error ?? "Operation cancelled" });
    } else if (!summaryOnOwnStep) {
      if (status === "failed") publish({ type: "error", message });
      else if (status !== "success") publish({ type: "warning", message });
    }
    publish({
      type: "done",
      success: status === "success",
      ...(summaryOnOwnStep && lastStep ? { stepStatus: lastStep.status } : {}),
      completedAt: getCurrentTimestamp(),
    });
    return { success: status === "success", status, message, restarted, failed };
  };

  const sshManager = getSSHManager();
  let conn: Awaited<ReturnType<typeof sshManager.connect>> | null = null;
  const targetKey = systemService.connectionTargetKey(system);
  const targetUnchanged = () => {
    const current = systemService.getSystem(systemId);
    return !!current && systemService.connectionTargetKey(current) === targetKey;
  };
  try {
    const stepsByUnit = requested.map((unit) => ({
      unit,
      steps: resolveRuntimeSteps({ systemId, operation: "restart_services", service: unit }),
    }));
    if (stepsByUnit.some((entry) => entry.steps.length === 0)) {
      return finish("failed", "No restart-services script configured");
    }
    histId = insertStartedEntry(
      systemId,
      "restart_services",
      "system",
      stepsByUnit[0].steps.map((step) => step.command).join(" && "),
      historyStartedAt,
    );

    const sudoPassword = systemService.getSudoPassword(system as Record<string, unknown>);
    const signal = getCancellationSignal(systemId);
    throwIfActiveOperationCancelled(systemId);
    publishSshConnectionStep(publish, historyStartedAt);
    try {
      conn = await sshManager.connect(system as Record<string, unknown>, { systemId });
    } catch (error) {
      const message = `Restart failed: ${cleanSystemOutput(systemId, String(error))}`;
      activitySteps.push(createActivityStep({
        label: SSH_CONNECT_STEP_LABEL,
        pkgManager: "system",
        command: "",
        output: null,
        error: message,
        status: "failed",
        startedAt: historyStartedAt,
        completedAt: getCurrentTimestamp(),
      }));
      return finish("failed", message);
    }
    activitySteps.push(createActivityStep({
      label: SSH_CONNECT_STEP_LABEL,
      pkgManager: "system",
      command: "",
      output: null,
      error: null,
      status: "success",
      startedAt: historyStartedAt,
      completedAt: getCurrentTimestamp(),
    }));

    // From here on the stored scan no longer reflects the host. A successful
    // rescan at the end replaces it; otherwise it stays marked out of date.
    systemService.markServiceRestartScanStale(systemId, [], system);
    let connectionLost = false;
    let targetChanged = false;
    const failureReasons = new Map<string, string>();
    for (const { unit, steps } of stepsByUnit) {
      // Stop if the entry was pointed at another machine during the batch.
      if (!connectionLost && !targetChanged && !targetUnchanged()) targetChanged = true;
      if (connectionLost || targetChanged) {
        failed.push(unit);
        continue;
      }
      let unitFailed = false;
      for (const step of steps) {
        throwIfActiveOperationCancelled(systemId);
        const label = `${step.label || "Restart service"}: ${unit}`;
        const stepStartedAt = getCurrentTimestamp();
        publish({ type: "started", command: step.command, pkgManager: "system", startedAt: stepStartedAt });
        publish({ type: "phase", phase: label });
        const capture = captureCommandOutput(systemId);
        const result = await sshManager.runCommand(conn, step.command, RESTART_SERVICE_TIMEOUT_SECONDS, sudoPassword, capture.onData, signal);
        const output = capture.forDisplay(result.stdout || result.stderr);
        if (isCancelledResult(result.exitCode)) {
          activitySteps.push(createActivityStep({
            label,
            pkgManager: "system",
            command: step.command,
            output,
            error: "Operation cancelled",
            status: "cancelled",
            startedAt: stepStartedAt,
            completedAt: getCurrentTimestamp(),
          }));
          throw new OperationCancelledError();
        }
        const ok = result.exitCode === 0;
        activitySteps.push(createActivityStep({
          label,
          pkgManager: "system",
          command: step.command,
          output,
          error: ok ? null : (result.stderr || result.stdout || `exited with code ${result.exitCode}`),
          status: ok ? "success" : "failed",
          startedAt: stepStartedAt,
          completedAt: getCurrentTimestamp(),
        }));
        if (!ok) {
          // Shown on this step now; the next step would otherwise show it as a success.
          publish({ type: "error", message: activitySteps.at(-1)?.error ?? `exited with code ${result.exitCode}` });
          unitFailed = true;
          failureReasons.set(unit, restartFailureReason(
            systemId,
            [result.stderr, output, result.stdout].filter(Boolean).join("\n"),
            result.exitCode,
          ));
          // -1 is also returned for a timeout, which only fails this service;
          // any other -1 means the SSH connection itself failed.
          connectionLost = result.exitCode === -1 && !isCommandTimeout(result.stderr);
          break;
        }
      }
      (unitFailed ? failed : restarted).push(unit);
      if (!unitFailed) systemService.markServiceRestartScanStale(systemId, [unit], system);
    }

    if (!connectionLost && !targetChanged) {
      systemInfoRan = true;
      try {
        await systemService.updateSystemInfo(
          systemId,
          sshManager,
          conn,
          system,
          systemInfoStepRecorder(activitySteps, publish),
          getCancellationSignal(systemId),
        );
      } catch (error) {
        logger.warn("Could not refresh system info after restarting services", {
          systemId,
          error: String(error),
        });
      }
    }

    if (failed.length === 0) {
      return finish("success", `Restarted ${restarted.length} service${restarted.length === 1 ? "" : "s"}`);
    }
    const message = connectionLost
      ? `Lost the SSH connection while restarting services. Not restarted: ${failed.join(", ")}`
      : targetChanged
        ? `The system's connection settings changed during the restart. Not restarted: ${failed.join(", ")}`
        : describeRestartFailures(failed, failureReasons);
    return finish(restarted.length > 0 ? "warning" : "failed", message);
  } catch (error) {
    if (isOperationCancelledError(error)) {
      return finish("cancelled", error.message);
    }
    const message = `Restart failed: ${cleanSystemOutput(systemId, String(error))}`;
    return finish("failed", message);
  } finally {
    if (conn) {
      try { sshManager.disconnect(conn); } catch {}
    }
  }
}

export async function checkSystems(systemIds: number[]): Promise<void> {
  await Promise.allSettled(systemIds.map((id) => checkUpdates(id)));
}

export async function checkAllSystems(): Promise<void> {
  await checkSystems(systemService.listSystems().map((system) => system.id));
}

export function getHistory(systemId: number, limit = 50) {
  const db = getDb();
  return db
    .select()
    .from(updateHistory)
    .where(eq(updateHistory.systemId, systemId))
    .orderBy(desc(updateHistory.startedAt), desc(updateHistory.id))
    .limit(limit)
    .all();
}
