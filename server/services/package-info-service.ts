import { createHash, randomBytes } from "crypto";
import type { Client } from "ssh2";
import type { SSHConnectionManager } from "../ssh/connection";
import {
  hasPackageInfoDetails,
  parsePackageInfo,
  type PackageInfoDetails,
} from "../ssh/package-info";
import { validatePackageName } from "../ssh/parsers/types";
import type { SecretInput } from "../ssh/secret-input";
import { clipOutput } from "../utils/clip-output";
import { sanitizeOutput } from "../utils/sanitize";
import { resolveSecretInput } from "./package-manager-secret-service";
import {
  buildMaintenanceCommand,
  getSystemPackageManagerConfig,
  renderCommandTemplate,
  resolveScript,
  type ScriptDefinition,
} from "./script-service";
import { getActivePkgManagers } from "./system-service";
import { findPrivilegeEscalation } from "../../shared/privilege-escalation";

export interface PackageInfoResult {
  pkgManager: string;
  packageName: string;
  details: PackageInfoDetails;
  /** Lookup output (sanitized and clipped), shown when the fields above are not enough. */
  raw: string;
  fetchedAt: string;
}

/** An error with the HTTP status the route should answer with. */
export class PackageInfoError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 422 | 429 | 502,
  ) {
    super(message);
  }
}

type PackageInfoSystem = Record<string, unknown> & {
  detectedPkgManagers: string | null;
  disabledPkgManagers: string | null;
  pkgManager: string | null;
  pkgManagerConfigs?: string | null;
  pkgManagerSecretRefs?: string | null;
};

const LOOKUP_TIMEOUT_SECONDS = 20;
const MAX_RAW_OUTPUT_LENGTH = 64 * 1024;
const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const MAX_CONCURRENT_LOOKUPS_PER_SYSTEM = 2;

const cache = new Map<string, { result: PackageInfoResult; expiresAt: number }>();
const inFlight = new Map<string, Promise<PackageInfoResult>>();
const activeLookups = new Map<number, number>();
/**
 * Bumped by every invalidation. A lookup only caches its result, and only shares
 * it with later requests, while the generation it started under is still current,
 * so a lookup that was running during a check cannot bring back pre-check data.
 */
const systemGenerations = new Map<number, number>();
let globalGeneration = 0;

function generationOf(systemId: number): string {
  return `${globalGeneration}.${systemGenerations.get(systemId) ?? 0}`;
}

// Generations restart at zero with the process, so the version also names the process.
const PROCESS_ID = randomBytes(6).toString("hex");

/**
 * Changes whenever this system's cached details are dropped: after every operation
 * on the system, and after connection or credential edits. The browser keys its
 * details cache on it, so both caches expire together.
 */
export function getPackageInfoVersion(systemId: number): string {
  return `${PROCESS_ID}.${generationOf(systemId)}`;
}

/** The SSH target a lookup reads from; details from another host must never be reused. */
function connectionIdentity(system: PackageInfoSystem): unknown[] {
  return [
    system.hostname,
    system.port,
    system.username,
    system.authType,
    system.credentialId,
    system.proxyJumpSystemId,
  ].map((value) => value ?? null);
}

function cacheKey(
  systemId: number,
  system: PackageInfoSystem,
  pkgManager: string,
  packageName: string,
  command: string,
): string {
  // The rendered command is part of the key, so editing or reassigning the script,
  // or changing a config value it uses, shows the new output at once. The connection
  // target is too, so pointing the system at another host reads that host.
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([connectionIdentity(system), command]))
    .digest("hex");
  return [systemId, pkgManager, packageName, fingerprint].join("\0");
}

/** The package details script for a manager on a system, or null when it has none. */
function resolvePackageInfoScript(systemId: number, pkgManager: string): ScriptDefinition | null {
  const script = resolveScript(systemId, "package_info", pkgManager);
  return script && script.steps.length > 0 ? script : null;
}

/** Active managers on a system that can show package details: built-in ones and custom ones with a script. */
export function listPackageInfoManagers(systemId: number, system: PackageInfoSystem): string[] {
  return getActivePkgManagers(system).filter((manager) => resolvePackageInfoScript(systemId, manager) !== null);
}

function readCache(key: string, now: number): PackageInfoResult | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return null;
  }
  return entry.result;
}

function writeCache(key: string, result: PackageInfoResult, now: number): void {
  cache.delete(key);
  cache.set(key, { result, expiresAt: now + CACHE_TTL_MS });
  // Maps keep insertion order, so the first keys are the oldest.
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Drop cached lookups for a system, e.g. after an upgrade changed its packages. */
export function invalidatePackageInfoCache(systemId: number): void {
  systemGenerations.set(systemId, (systemGenerations.get(systemId) ?? 0) + 1);
  const prefix = `${systemId}\0`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

/**
 * Drop every cached lookup. Used when connection settings change: a system's host,
 * its jump host, or a credential can change what any lookup would read.
 */
export function clearPackageInfoCache(): void {
  globalGeneration += 1;
  cache.clear();
}

export function clearPackageInfoCacheForTests(): void {
  cache.clear();
  inFlight.clear();
  activeLookups.clear();
  systemGenerations.clear();
  globalGeneration = 0;
}

function lookupFailureMessage(stdout: string, stderr: string, exitCode: number): string {
  const text = sanitizeOutput(`${stderr}\n${stdout}`).trim();
  const lastLines = text.split("\n").filter((line) => line.trim()).slice(-3).join("\n");
  return lastLines || `Package lookup exited with code ${exitCode}`;
}

async function runLookup(
  system: PackageInfoSystem,
  sshManager: SSHConnectionManager,
  context: { systemId: number },
  pkgManager: string,
  packageName: string,
  command: string,
  secretInput: SecretInput | null,
): Promise<PackageInfoResult> {
  let conn: Client | null = null;
  try {
    conn = await sshManager.connect(system, context);
    // No sudo password: the lookup always runs as the SSH user. A custom manager's
    // secret entries arrive on stdin, and runCommand redacts them from the output.
    const output = await sshManager.runCommand(
      conn,
      command,
      LOOKUP_TIMEOUT_SECONDS,
      undefined,
      undefined,
      undefined,
      { secretInput },
    );
    // Parse the sanitized text, so credentials in a URL or a TOKEN=... line stay
    // redacted in the structured fields as well as in the raw output.
    const sanitized = sanitizeOutput(output.stdout);
    const stdout = clipOutput(sanitized, MAX_RAW_OUTPUT_LENGTH);
    const details = parsePackageInfo(pkgManager, sanitized);
    if (output.exitCode !== 0 && !hasPackageInfoDetails(details)) {
      throw new PackageInfoError(lookupFailureMessage(output.stdout, output.stderr, output.exitCode), 502);
    }
    if (!hasPackageInfoDetails(details) && !stdout.trim()) {
      throw new PackageInfoError(`${pkgManager} has no information about ${packageName}`, 404);
    }
    return {
      pkgManager,
      packageName,
      details,
      raw: stdout,
      fetchedAt: new Date().toISOString(),
    };
  } finally {
    if (conn) sshManager.disconnect(conn);
  }
}

export async function fetchPackageInfo(
  system: PackageInfoSystem,
  sshManager: SSHConnectionManager,
  context: { systemId: number },
  input: { pkgManager: string; packageName: string; refresh?: boolean },
): Promise<PackageInfoResult> {
  const { pkgManager } = input;
  let packageName: string;
  try {
    packageName = validatePackageName(input.packageName);
  } catch {
    throw new PackageInfoError("Invalid package name", 400);
  }
  if (!getActivePkgManagers(system).includes(pkgManager)) {
    throw new PackageInfoError(`${pkgManager} is not an active package manager on this system`, 404);
  }
  const script = resolvePackageInfoScript(context.systemId, pkgManager);
  if (!script) {
    throw new PackageInfoError(`${pkgManager} has no package details script`, 422);
  }
  let command: string | null;
  let secretInput: SecretInput | null;
  try {
    const config = getSystemPackageManagerConfig(system, pkgManager);
    // Saving already rejects sudo in the script. Check again with this system's config
    // values filled in (but not the package), so a config entry cannot add it either.
    const escalation = script.steps
      .map((step) => findPrivilegeEscalation(renderCommandTemplate(step.command, { pkgManager, config })))
      .find((found) => found !== null);
    if (escalation) {
      throw new PackageInfoError(`The ${pkgManager} package details script uses ${escalation}, but it must run without sudo`, 422);
    }
    command = buildMaintenanceCommand(script.steps.map((step) => ({
      label: step.label,
      command: renderCommandTemplate(step.command, { pkgManager, packages: [packageName], config }),
    })));
    // Built-in lookups read no environment, so only user-written scripts get the manager's secrets.
    secretInput = script.readonly ? null : resolveSecretInput(system, pkgManager);
  } catch (error) {
    if (error instanceof PackageInfoError) throw error;
    throw new PackageInfoError(error instanceof Error ? error.message : String(error), 422);
  }
  if (!command) throw new PackageInfoError(`${pkgManager} has no package details script`, 422);

  const key = cacheKey(context.systemId, system, pkgManager, packageName, command);
  if (!input.refresh) {
    const cached = readCache(key, Date.now());
    if (cached) return cached;
  }
  const generation = generationOf(context.systemId);
  const inFlightKey = `${key}\0${generation}`;
  const pending = inFlight.get(inFlightKey);
  if (pending) return pending;

  const active = activeLookups.get(context.systemId) ?? 0;
  if (active >= MAX_CONCURRENT_LOOKUPS_PER_SYSTEM) {
    throw new PackageInfoError("Too many package lookups are running for this system; try again in a moment", 429);
  }
  activeLookups.set(context.systemId, active + 1);

  const lookup = runLookup(system, sshManager, context, pkgManager, packageName, command, secretInput)
    .then((result) => {
      // An invalidation while this lookup ran means its result may predate the change.
      if (generationOf(context.systemId) === generation) writeCache(key, result, Date.now());
      return result;
    })
    .finally(() => {
      inFlight.delete(inFlightKey);
      const remaining = (activeLookups.get(context.systemId) ?? 1) - 1;
      if (remaining > 0) activeLookups.set(context.systemId, remaining);
      else activeLookups.delete(context.systemId);
    });
  inFlight.set(inFlightKey, lookup);
  return lookup;
}
