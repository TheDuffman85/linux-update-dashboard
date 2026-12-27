import { Hono, type Context } from "hono";
import * as systemService from "../services/system-service";
import { withoutGloballyDisabledPkgManagers } from "../services/active-pkg-managers";
import * as groupScriptService from "../services/group-script-service";
import * as cacheService from "../services/cache-service";
import { buildCommandReference } from "../services/command-reference";
import { maskSystemsValue } from "../services/output-masking";
import { withHeldSystemSecrets } from "../services/secret-registry";
import * as hiddenUpdateService from "../services/hidden-update-service";
import * as installedPackageService from "../services/installed-package-service";
import * as packageIssueService from "../services/package-manager-issue-service";
import * as updateService from "../services/update-service";
import * as upgradeBatchService from "../services/upgrade-batch-service";
import * as notificationRuntime from "../services/notification-runtime";
import * as scriptService from "../services/script-service";
import { rateLimit } from "../middleware/rate-limit";
import * as customLinkService from "../services/custom-link-service";
import { ConnectionSettingsChangedError, getSSHManager } from "../ssh/connection";
import { validatePackageName } from "../ssh/parsers/types";
import * as outputStream from "../services/output-stream";
import { logger } from "../logger";
import { resolveSudoersPreview } from "../services/sudoers-preview";
import { deriveDisplayedHostKeyStatus } from "../services/host-key-status";
import {
  clearPackageInfoCache,
  fetchPackageInfo,
  getPackageInfoVersion,
  invalidatePackageInfoCache,
  listPackageInfoManagers,
  PackageInfoError,
} from "../services/package-info-service";
import {
  RepositorySourceError,
  fetchRepositorySources,
  saveRepositorySource,
} from "../services/repository-source-service";
import { sanitizeOutput } from "../utils/sanitize";
import {
  isServiceRestartScanProblem,
  normalizeServiceSkipPatterns,
  parseServiceRestartInfo,
} from "../../shared/service-restart";
import type { ApiTokenPermission } from "../../shared/api-token-permissions";
import { isRegistryRef } from "../../shared/containers";
import {
  DASHBOARD_GROUP_COLORS,
  type DashboardGroupColor,
  isDashboardGroupColor,
} from "../../shared/dashboard-group-colors";
import { findCredentialClosedToApi, resolveSystemCredential } from "../services/credential-service";
import { getActivityHistoryLimit, isCustomLinksEnabled } from "../services/settings-service";
import {
  clearTrustChallenge,
  getTrustChallenge,
  getValidatedConfig,
  issueTrustChallengeToken,
  issueValidatedConfigToken,
  type ApprovedHostKeyInput,
  type SystemConnectionConfig,
} from "../services/system-connection-validation";
import {
  getAptAutoHideKeptBackUpdates,
  mergeLegacyAutoHideKeptBackUpdates,
  normalizePackageManagerConfigs,
  filterRegistryRefs,
  normalizePackageManagerSecretRefs,
  parsePackageManagerConfigs,
  parsePackageManagerSecretRefs,
  type PackageManagerSecretRefs,
  type PackageManagerConfigs,
  serializePackageManagerConfigs,
  validatePackageManagerConfigsInput,
  validatePackageManagerSecretRefsInput,
} from "../package-manager-configs";
import { getSystemSecretRefs, validateSecretRefCredentials } from "../services/package-manager-secret-service";
import { asObject, parseId } from "../utils/request-input";

type SystemsEnv = {
  Variables: {
    apiToken?: boolean;
    user?: { username?: string };
    apiTokenId?: number;
    apiTokenPermissions?: ApiTokenPermission[];
  };
};

const systems = new Hono<SystemsEnv>();

function isApiTokenRequest(c: Context<SystemsEnv>): boolean {
  return c.get("apiToken") === true;
}

// These change what the dashboard runs on a host, which goes beyond adding or
// editing its connection, so tokens with those permissions still cannot set them.
const FIELDS_CLOSED_TO_API_TOKENS = [
  "scriptOverrides",
  "scriptOverrideChanges",
  // Tokens set these through PUT /:id/custom-links.
  "customLinks",
  "pkgManagerConfigs",
  "removedPkgManagers",
  "repositorySourceEditingEnabled",
];

function getApiTokenFieldDenial(
  c: Context<SystemsEnv>,
  body: Record<string, unknown>,
): string | null {
  if (!isApiTokenRequest(c)) return null;
  // A registry assignment would let a token redirect an existing password
  // credential to an arbitrary registry.
  for (const [manager, refs] of Object.entries(asObject(body.pkgManagerSecretRefs) ?? {})) {
    if (Object.keys(asObject(refs) ?? {}).some(key => isRegistryRef(manager, key))) {
      return "API tokens cannot set registry credentials";
    }
  }
  const field = FIELDS_CLOSED_TO_API_TOKENS.find((key) => body[key] !== undefined);
  return field ? `API tokens cannot set ${field}` : null;
}

type SystemRow = NonNullable<ReturnType<typeof systemService.getSystem>>;

function listSecretRefIds(refs: PackageManagerSecretRefs | null | undefined): number[] {
  return Object.values(refs ?? {}).flatMap((entries) => Object.values(entries));
}

/** The credentials the dashboard sends to a system or uses on it. */
function listSystemCredentialIds(system: SystemRow | null | undefined): number[] {
  if (!system) return [];
  return [
    ...(system.credentialId ? [system.credentialId] : []),
    ...listSecretRefIds(getSystemSecretRefs(system)),
  ];
}

/** The credentials that log in to the jump hosts of a ProxyJump chain. */
function listProxyJumpCredentialIds(proxyJumpSystemId: number | null | undefined): number[] {
  return systemService.getProxyJumpChain({ proxyJumpSystemId }).flatMap((hop) => {
    const credentialId = systemService.getSystem(hop.id)?.credentialId;
    return credentialId ? [credentialId] : [];
  });
}

/**
 * The credentials that depend on where a system's connection leads, besides its own: those
 * of the jump hosts it uses, and of the systems behind it that would not notice a change.
 */
function listRouteCredentialIds(systemId: number, proxyJumpSystemId: number | null | undefined): number[] {
  return [
    ...listProxyJumpCredentialIds(proxyJumpSystemId),
    ...systemService.listUnverifiedSystemsBehind(systemId).flatMap(listSystemCredentialIds),
  ];
}

/** The secrets that `refs` assigns to a setting that did not use them before. */
function listNewlyAssignedSecretIds(
  refs: PackageManagerSecretRefs | null | undefined,
  existing: PackageManagerSecretRefs | null,
): number[] {
  return Object.entries(refs ?? {}).flatMap(([manager, entries]) =>
    Object.entries(entries).filter(([key, id]) => existing?.[manager]?.[key] !== id).map(([, id]) => id));
}

/**
 * Why an API token may not use these credentials, or null when it may. Each one must
 * allow use by API, or a token could have the dashboard send it to a host of its choice.
 */
function getApiTokenCredentialDenial(c: Context<SystemsEnv>, credentialIds: number[]): string | null {
  if (!isApiTokenRequest(c)) return null;
  const id = findCredentialClosedToApi(credentialIds);
  return id === null
    ? null
    : `Credential ${id} does not allow use by API. An administrator can allow it on the Credentials page.`;
}

/**
 * The credentials an update needs to be allowed to use. Changing the connection needs all
 * of them, before and after: the system's stored sudo password goes along too. Otherwise
 * only newly assigned ones count, so a system can still be renamed. A secret the system
 * already uses counts as new for another setting, which can send it somewhere else.
 */
function listCredentialIdsForUpdate(
  existing: SystemRow,
  config: SystemConnectionConfig,
  secretRefs: PackageManagerSecretRefs | null | undefined,
  trustsNewHostKey: boolean,
): number[] {
  const connectionChanged =
    trustsNewHostKey ||
    config.hostname !== existing.hostname ||
    config.port !== existing.port ||
    config.credentialId !== existing.credentialId ||
    (config.proxyJumpSystemId ?? null) !== existing.proxyJumpSystemId ||
    (config.hostKeyVerificationEnabled === false && existing.hostKeyVerificationEnabled !== 0);
  if (!connectionChanged) return listNewlyAssignedSecretIds(secretRefs, getSystemSecretRefs(existing));
  return [
    ...listSystemCredentialIds(existing),
    config.credentialId,
    ...listSecretRefIds(secretRefs),
    ...listRouteCredentialIds(existing.id, config.proxyJumpSystemId),
  ];
}

function logApiTokenSystemChange(
  c: Context<SystemsEnv>,
  action: string,
  systemId: number,
): void {
  if (!isApiTokenRequest(c)) return;
  logger.info(`API token: ${action}`, {
    actor: c.get("user")?.username,
    tokenId: c.get("apiTokenId"),
    systemId,
  });
}

const VALID_HOSTNAME = /^[a-zA-Z0-9]([a-zA-Z0-9._:-]*[a-zA-Z0-9])?$/;

/** Checks the package manager fields a system takes; each may be left out. */
function validatePackageManagerInput(body: Record<string, unknown>): string | null {
  for (const field of ["disabledPkgManagers", "detectedPkgManagers", "removedPkgManagers"] as const) {
    const value = body[field];
    if (value !== undefined && (!Array.isArray(value) || !value.every((entry) => typeof entry === "string"))) {
      return `${field} must be an array of strings`;
    }
  }
  if (body.detectionRevision !== undefined && typeof body.detectionRevision !== "string") {
    return "detectionRevision must be a string";
  }
  if (body.redetectPkgManagers !== undefined && typeof body.redetectPkgManagers !== "boolean") {
    return "redetectPkgManagers must be a boolean";
  }
  const definitions = scriptService.listPackageManagerDefinitions();
  const pkgManagerConfigError = validatePackageManagerConfigsInput(body.pkgManagerConfigs, definitions);
  if (pkgManagerConfigError) {
    return pkgManagerConfigError;
  }
  return validatePackageManagerSecretRefsInput(body.pkgManagerSecretRefs, definitions)
    ?? validateSecretRefCredentials(normalizePackageManagerSecretRefs(body.pkgManagerSecretRefs, definitions));
}

type ScriptOverrides = Record<string, string | null | undefined>;

interface CustomLinkChoices {
  linkIds: number[];
  /** The system's own order of the links, null to clear it, or undefined to keep the one it has. */
  order?: number[] | null;
}

function isLinkIdList(value: unknown): value is number[] {
  return Array.isArray(value) &&
    value.every((linkId) => typeof linkId === "number" && Number.isSafeInteger(linkId) && linkId > 0);
}

/** Checks which custom links a system is to offer, and in which order. */
function validateCustomLinkChoices(body: Record<string, unknown> | null): string | null {
  if (!isLinkIdList(body?.linkIds)) return "linkIds must be a list of custom link IDs";
  const { linkIds, order } = body;
  if (order !== undefined && order !== null && !isLinkIdList(order)) {
    return "order must be a list of custom link IDs, or null";
  }
  return customLinkService.getSystemCustomLinksError(linkIds, order);
}

/**
 * Checks the script and custom link changes that can be sent along with a system or its
 * package managers. This runs before anything of the request is stored, so one that is
 * refused changes nothing.
 */
function validateScriptAndLinkChanges(body: Record<string, unknown>): string | null {
  if (body.scriptOverrideChanges !== undefined) {
    const changes = asObject(body.scriptOverrideChanges);
    if (!changes) return "scriptOverrideChanges must be an object";
    const error = scriptService.getSystemOverridesError(changes);
    if (error) return error;
  }
  return body.customLinks === undefined ? null : validateCustomLinkChoices(asObject(body.customLinks));
}

/**
 * Stores what `validateScriptAndLinkChanges` accepted. `managersWithoutOverrides` were
 * removed or turned off by the same request, which dropped their script overrides.
 */
function applyScriptAndLinkChanges(
  systemId: number,
  body: Record<string, unknown>,
  managersWithoutOverrides: readonly string[] = [],
): void {
  if (body.scriptOverrideChanges !== undefined) {
    scriptService.setSystemOverrides(
      systemId,
      withoutManagers(body.scriptOverrideChanges as ScriptOverrides, managersWithoutOverrides),
    );
  }
  if (body.customLinks !== undefined) {
    const { linkIds, order } = body.customLinks as CustomLinkChoices;
    customLinkService.setSystemCustomLinks(systemId, linkIds, order);
  }
}

function withoutManagers(overrides: ScriptOverrides, managers: readonly string[]): ScriptOverrides {
  return Object.fromEntries(Object.entries(overrides).filter(([key]) => !managers.includes(key.split("/")[0])));
}

function validateSystemInput(body: Record<string, unknown>): string | null {
  if (!body.name || typeof body.name !== "string" || body.name.length > 255)
    return "name is required (max 255 chars)";
  if (!body.hostname || typeof body.hostname !== "string" || body.hostname.length > 255 || !VALID_HOSTNAME.test(body.hostname))
    return "hostname is required and must be a valid hostname or IP";
  if (body.port !== undefined && body.port !== null) {
    const port = Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return "port must be an integer between 1 and 65535";
  }
  const credentialId = Number(body.credentialId);
  if (!Number.isInteger(credentialId) || credentialId <= 0) {
    return "credentialId must be a positive integer";
  }
  if (
    body.proxyJumpSystemId !== undefined &&
    body.proxyJumpSystemId !== null &&
    !parseId(String(body.proxyJumpSystemId))
  ) {
    return "proxyJumpSystemId must be a positive integer";
  }
  if (
    body.hostKeyVerificationEnabled !== undefined &&
    typeof body.hostKeyVerificationEnabled !== "boolean"
  ) {
    return "hostKeyVerificationEnabled must be a boolean";
  }
  if (body.hidden !== undefined && typeof body.hidden !== "boolean") {
    return "hidden must be a boolean";
  }
  if (
    body.repositorySourceEditingEnabled !== undefined &&
    typeof body.repositorySourceEditingEnabled !== "boolean"
  ) {
    return "repositorySourceEditingEnabled must be a boolean";
  }
  if (
    body.serviceRestartEnabled !== undefined &&
    typeof body.serviceRestartEnabled !== "boolean"
  ) {
    return "serviceRestartEnabled must be a boolean";
  }
  if (
    body.serviceRestartNeedrestart !== undefined &&
    typeof body.serviceRestartNeedrestart !== "boolean"
  ) {
    return "serviceRestartNeedrestart must be a boolean";
  }
  if (body.readOnly !== undefined && typeof body.readOnly !== "boolean") {
    return "readOnly must be a boolean";
  }
  if (
    body.autoHideKeptBackUpdates !== undefined &&
    typeof body.autoHideKeptBackUpdates !== "boolean"
  ) {
    return "autoHideKeptBackUpdates must be a boolean";
  }
  if (
    body.excludeFromUpgradeAll !== undefined &&
    typeof body.excludeFromUpgradeAll !== "boolean"
  ) {
    return "excludeFromUpgradeAll must be a boolean";
  }
  if (
    body.detectedPkgManagers !== undefined &&
    (
      !Array.isArray(body.detectedPkgManagers) ||
      !body.detectedPkgManagers.every((value) => typeof value === "string")
    )
  ) {
    return "detectedPkgManagers must be an array of strings";
  }
  const packageManagerError = validatePackageManagerInput(body);
  if (packageManagerError) {
    return packageManagerError;
  }
  if (
    body.validatedConfigToken !== undefined &&
    typeof body.validatedConfigToken !== "string"
  ) {
    return "validatedConfigToken must be a string";
  }
  if (
    body.scriptOverrides !== undefined &&
    (
      !body.scriptOverrides ||
      typeof body.scriptOverrides !== "object" ||
      Array.isArray(body.scriptOverrides)
    )
  ) {
    return "scriptOverrides must be an object";
  }
  // Checked before the system is saved: refusing them afterwards would leave a
  // saved system behind a failed request.
  if (body.scriptOverrides !== undefined) {
    const overridesError = scriptService.getSystemOverridesError(
      body.scriptOverrides as Record<string, unknown>,
    );
    if (overridesError) return overridesError;
  }
  return validateScriptAndLinkChanges(body);
}

function parseJsonArrayField(value: string | null): string[] | null {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function parseJsonField<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function parseSystemIdList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;

  const ids = value.map((entry) => parseId(String(entry)));
  if (ids.some((id) => id === null)) return null;

  return ids as number[];
}

function parseDashboardGroupOrder(value: unknown): Array<number | "ungrouped"> | null {
  if (!Array.isArray(value)) return null;

  const keys: Array<number | "ungrouped"> = [];
  for (const entry of value) {
    if (entry === "ungrouped") {
      keys.push("ungrouped");
      continue;
    }
    const id = parseId(String(entry));
    if (!id) return null;
    keys.push(id);
  }
  return keys;
}

function parseSystemDashboardGroupItems(value: unknown): Array<{ systemId: number; groupId: number | null; dashboardOrder: number }> | null {
  if (!Array.isArray(value)) return null;
  const items: Array<{ systemId: number; groupId: number | null; dashboardOrder: number }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const raw = entry as Record<string, unknown>;
    const systemId = parseId(String(raw.systemId));
    const groupId =
      raw.groupId === null || raw.groupId === undefined
        ? null
        : parseId(String(raw.groupId));
    const dashboardOrder = Number(raw.dashboardOrder);
    if (!systemId || (raw.groupId !== null && raw.groupId !== undefined && !groupId)) return null;
    if (!Number.isInteger(dashboardOrder) || dashboardOrder <= 0) return null;
    items.push({ systemId, groupId, dashboardOrder });
  }
  return items;
}

function getSystemWriteErrorResponse(error: unknown): Response | null {
  if (error instanceof systemService.DuplicateSystemConnectionError) {
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (error instanceof systemService.RebootDismissalSnapshotRequiredError) {
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (error instanceof packageIssueService.PackageIssueDismissalSnapshotRequiredError) {
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (error instanceof Error && error.message.includes("credential")) {
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (error instanceof systemService.InvalidProxyJumpConfigurationError) {
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (error instanceof systemService.SystemInUseError) {
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (error instanceof systemService.ProxyJumpDependencyError) {
    return new Response(
      JSON.stringify({
        error: error.message,
        dependents: error.dependents,
      }),
      {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  return null;
}

function serializeSystem(system: Record<string, unknown>) {
  const s: Record<string, unknown> = withoutGloballyDisabledPkgManagers(system);
  const pkgManagerConfigs = mergeLegacyAutoHideKeptBackUpdates(
    parsePackageManagerConfigs(
      s.pkgManagerConfigs as string | null,
      scriptService.listPackageManagerDefinitions(),
    ),
    s.autoHideKeptBackUpdates as number | null | undefined,
    scriptService.listPackageManagerDefinitions(),
  );
  const {
    encryptedPassword,
    encryptedPrivateKey,
    encryptedKeyPassphrase,
    encryptedSudoPassword,
    trustedHostKey,
    pkgManagersDetectionVersion,
    pkgManagersFromOldTarget,
    pkgManagerTurnOffs,
    pkgManagerChecks,
    ...safe
  } = s;
  return {
    ...safe,
    ...systemService.getOsLifecycle({
      osId: s.osId as string | null,
      osIdLike: s.osIdLike as string | null,
      osName: s.osName as string | null,
      osVersion: s.osVersion as string | null,
      osVersionCodename: s.osVersionCodename as string | null,
      osLifecycleDismissedKey: s.osLifecycleDismissedKey as string | null,
    }),
    hasSudoPassword: !!encryptedSudoPassword,
    approvedHostKey:
      typeof s.trustedHostKey === "string" &&
      typeof s.trustedHostKeyAlgorithm === "string"
        ? `${s.trustedHostKeyAlgorithm} ${s.trustedHostKey}`
        : null,
    detectedPkgManagers: parseJsonArrayField(s.detectedPkgManagers as string | null),
    disabledPkgManagers: parseJsonArrayField(s.disabledPkgManagers as string | null),
    serviceRestartInfo: parseServiceRestartInfo(s.serviceRestartInfo as string | null),
    serviceRestartSkipPatterns: systemService.parseServiceRestartSkipPatterns(
      s.serviceRestartSkipPatterns as string | null,
    ),
    pkgManagerConfigs,
    // Credential IDs only; secret values are never serialized.
    pkgManagerSecretRefs: parsePackageManagerSecretRefs(
      s.pkgManagerSecretRefs as string | null,
      scriptService.listPackageManagerDefinitions(),
    ),
    hostKeyStatus: systemService.deriveConnectionHostKeyStatus({
      id: s.id as number | undefined,
      hostKeyVerificationEnabled: s.hostKeyVerificationEnabled as number | null,
      trustedHostKey: s.trustedHostKey as string | null,
      proxyJumpSystemId: s.proxyJumpSystemId as number | null,
    }),
    proxyJumpChain:
      typeof s.id === "number"
        ? systemService.getProxyJumpChain({
            proxyJumpSystemId: s.proxyJumpSystemId as number | null,
          })
        : [],
    scriptOverrides:
      typeof s.id === "number" ? scriptService.getSystemOverrides(s.id) : {},
    // The built-in restart script supports only systemd, OpenRC, and procd.
    serviceRestartCustomScript:
      typeof s.id === "number" ? scriptService.hasCustomRestartScript(s.id) : false,
  };
}

function getValidationSubject(c: { get: (key: string) => unknown }): string | null {
  try {
    const user = c.get("user") as { userId?: number; username?: string } | undefined;
    if (!user?.userId) return null;
    return `${user.userId}:${user.username || ""}`;
  } catch {
    return null;
  }
}

function parseConnectionConfig(
  body: Record<string, unknown>,
  systemId?: number
): { config?: SystemConnectionConfig; error?: string } {
  const hostname = typeof body.hostname === "string" ? body.hostname : "";
  const port = body.port === undefined || body.port === null ? 22 : Number(body.port);
  const credentialId = Number(body.credentialId);
  const proxyJumpSystemId =
    body.proxyJumpSystemId === undefined || body.proxyJumpSystemId === null
      ? null
      : parseId(String(body.proxyJumpSystemId));
  // Anything else must not turn it off by mistake: the login would go to an unverified host.
  if (body.hostKeyVerificationEnabled !== undefined && typeof body.hostKeyVerificationEnabled !== "boolean") {
    return { error: "hostKeyVerificationEnabled must be a boolean" };
  }
  const hostKeyVerificationEnabled = body.hostKeyVerificationEnabled ?? true;

  if (!hostname || !VALID_HOSTNAME.test(hostname)) {
    return { error: "hostname is required and must be a valid hostname or IP" };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: "port must be an integer between 1 and 65535" };
  }
  if (!Number.isInteger(credentialId) || credentialId <= 0) {
    return { error: "credentialId must be a positive integer" };
  }
  if (
    body.proxyJumpSystemId !== undefined &&
    body.proxyJumpSystemId !== null &&
    !proxyJumpSystemId
  ) {
    return { error: "proxyJumpSystemId must be a positive integer" };
  }

  return {
    config: {
      systemId,
      hostname,
      port,
      credentialId,
      proxyJumpSystemId,
      proxyJumpRoute: describeProxyJumpRoute(proxyJumpSystemId),
      hostKeyVerificationEnabled,
    },
  };
}

/** Whether a connection leads to the address a system is saved with, the same way. */
function isStoredTarget(system: SystemRow, config: SystemConnectionConfig): boolean {
  return system.hostname === config.hostname
    && system.port === config.port
    && (system.proxyJumpSystemId ?? null) === (config.proxyJumpSystemId ?? null);
}

function describeProxyJumpRoute(proxyJumpSystemId: number | null | undefined): string | undefined {
  if (!proxyJumpSystemId) return undefined;
  return JSON.stringify(systemService.getProxyJumpChain({ proxyJumpSystemId }).map(({ id }) => {
    const hop = systemService.getSystem(id);
    return [id, hop?.hostname, hop?.port];
  }));
}

function parseApprovedHostKeys(value: unknown): ApprovedHostKeyInput[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;

  const approvals: ApprovedHostKeyInput[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const item = entry as Record<string, unknown>;
    const role = item.role === "jump" ? "jump" : item.role === "target" ? "target" : null;
    const port = Number(item.port);
    const systemId =
      item.systemId === undefined || item.systemId === null
        ? undefined
        : parseId(String(item.systemId));
    if (
      !role ||
      typeof item.host !== "string" ||
      !item.host ||
      !Number.isInteger(port) ||
      port < 1 ||
      typeof item.algorithm !== "string" ||
      !item.algorithm ||
      typeof item.fingerprintSha256 !== "string" ||
      !item.fingerprintSha256 ||
      typeof item.rawKey !== "string" ||
      !item.rawKey ||
      (item.systemId !== undefined && item.systemId !== null && !systemId)
    ) {
      return null;
    }
    approvals.push({
      systemId: systemId ?? undefined,
      role,
      host: item.host,
      port,
      algorithm: item.algorithm,
      fingerprintSha256: item.fingerprintSha256,
      rawKey: item.rawKey,
    });
  }

  return approvals;
}

function approvalsMatchChallenges(
  challenges: ApprovedHostKeyInput[],
  approvals: ApprovedHostKeyInput[]
): boolean {
  // Nothing else may be approved along with them, as each approval is saved.
  return approvals.length === challenges.length && challenges.every((challenge) =>
    approvals.some((approval) =>
      approval.role === challenge.role &&
      approval.host === challenge.host &&
      approval.port === challenge.port &&
      approval.algorithm === challenge.algorithm &&
      approval.fingerprintSha256 === challenge.fingerprintSha256 &&
      approval.rawKey === challenge.rawKey &&
      (approval.systemId ?? null) === (challenge.systemId ?? null)
    )
  );
}

function getLastCheckMap(systemIds: number[]): Map<number, updateService.LastCheckSummary> {
  return updateService.getLatestCompletedChecks(systemIds);
}

systems.get("/dashboard-groups", (c) => {
  return c.json({
    groups: systemService.listDashboardGroups(),
    ungroupedSortOrder: systemService.getUngroupedDashboardGroupSortOrder(),
    ungroupedUpdatePriority: systemService.getUngroupedDashboardGroupUpdatePriority(),
  });
});

systems.post("/dashboard-groups", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body || typeof body.name !== "string") {
    return c.json({ error: "name is required" }, 400);
  }
  try {
    const id = systemService.createDashboardGroup(body.name);
    return c.json({ id }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create dashboard group";
    return c.json({ error: message }, 400);
  }
});

systems.put("/dashboard-groups/reorder", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const groupKeys = parseDashboardGroupOrder(body.groupKeys);
  if (!groupKeys) return c.json({ error: "groupKeys must include group IDs and Ungrouped" }, 400);
  try {
    systemService.reorderDashboardGroups(groupKeys);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to reorder dashboard groups";
    return c.json({ error: message }, 400);
  }
  return c.json({ status: "ok" });
});

systems.put("/dashboard-groups/systems", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const items = parseSystemDashboardGroupItems(body.items);
  if (!items) {
    return c.json({ error: "items must include systemId, groupId, and dashboardOrder" }, 400);
  }
  try {
    systemService.moveSystemsForDashboardGroups(items);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update dashboard groups";
    return c.json({ error: message }, 400);
  }
  return c.json({ status: "ok" });
});

systems.put("/dashboard-groups/update-priority", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const groupId = body.groupId === null ? null : parseId(String(body.groupId));
  if (groupId === null && body.groupId !== null) {
    return c.json({ error: "groupId must be a positive integer or null" }, 400);
  }
  if (
    !Number.isSafeInteger(body.updatePriority) ||
    (body.updatePriority as number) < 0 ||
    (body.updatePriority as number) > 99
  ) {
    return c.json({ error: "updatePriority must be an integer from 0 to 99" }, 400);
  }
  try {
    systemService.updateDashboardGroupPriority(groupId, body.updatePriority as number);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update group priority";
    return c.json({ error: message }, message.includes("not found") ? 404 : 400);
  }
  return c.json({ status: "ok" });
});

systems.put("/dashboard-groups/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid group ID" }, 400);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body || typeof body.name !== "string") {
    return c.json({ error: "name is required" }, 400);
  }
  if (body.color !== undefined && body.color !== null && !isDashboardGroupColor(body.color)) {
    return c.json({ error: `color must be null, a #rrggbb hex color, or one of: ${DASHBOARD_GROUP_COLORS.join(", ")}` }, 400);
  }
  try {
    systemService.updateDashboardGroup(id, body.name, body.color as DashboardGroupColor | null | undefined);
  } catch (error) {
    if (error instanceof systemService.DashboardGroupInUseError) return c.json({ error: error.message }, 409);
    const message = error instanceof Error ? error.message : "Failed to update dashboard group";
    return c.json({ error: message }, error instanceof Error && message.includes("not found") ? 404 : 400);
  }
  return c.json({ status: "ok" });
});

function parseGroupScriptAssignment(
  value: unknown,
): groupScriptService.DashboardGroupScriptAssignment | null | undefined {
  if (value === null) return null;
  const raw = asObject(value);
  if (!raw || typeof raw.scriptId !== "string" || !raw.scriptId) return undefined;
  if (raw.allSystems === true) {
    return raw.systemId === undefined || raw.systemId === null ? { scriptId: raw.scriptId, allSystems: true } : undefined;
  }
  if (raw.allSystems !== undefined && raw.allSystems !== false) return undefined;
  const systemId = parseId(String(raw.systemId));
  if (!systemId) return undefined;
  return { scriptId: raw.scriptId, systemId };
}

systems.put("/dashboard-groups/:id/scripts", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid group ID" }, 400);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const preUpgrade = parseGroupScriptAssignment(body.preUpgrade);
  const postUpgrade = parseGroupScriptAssignment(body.postUpgrade);
  if (preUpgrade === undefined || postUpgrade === undefined) {
    return c.json({ error: "preUpgrade and postUpgrade must be null or include scriptId and either systemId or allSystems: true" }, 400);
  }
  try {
    groupScriptService.setDashboardGroupScripts(id, { preUpgrade, postUpgrade });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to save group scripts";
    return c.json({ error: message }, message.includes("Dashboard group not found") ? 404 : 400);
  }
  return c.json({ status: "ok" });
});

systems.post("/dashboard-groups/:id/dismiss-post-upgrade-pending", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid group ID" }, 400);
  if (!systemService.getDashboardGroup(id)) return c.json({ error: "Dashboard group not found" }, 404);
  systemService.setDashboardGroupPostUpgradePending(id, false);
  return c.json({ status: "ok" });
});

systems.delete("/dashboard-groups/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid group ID" }, 400);
  try {
    systemService.deleteDashboardGroup(id);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to delete dashboard group";
    const status = message.includes("not found") ? 404 : message.includes("queued or running") ? 409 : 400;
    return c.json({ error: message }, status);
  }
  return c.json({ status: "ok" });
});

/**
 * GET routes that open an SSH session to the host are open to read-only users
 * and tokens too, so each client gets a per-minute budget per system.
 */
function sshReadRateLimit(maxRequests: number) {
  return rateLimit(maxRequests, 60_000);
}

// List all systems
systems.get("/", (c) => {
  const scope = c.req.query("scope");
  const allSystems = scope === "visible"
    ? systemService.listVisibleSystemsWithUpdateCounts()
    : systemService.listSystemsWithUpdateCounts();
  const lastChecks = getLastCheckMap(allSystems.map((system) => system.id));
  const issueCounts = packageIssueService.getVisiblePackageManagerIssueCounts(
    allSystems.map((system) => system.id),
  );
  const systemsWithMeta = allSystems.map((s) => ({
    ...serializeSystem(s as Record<string, unknown>),
    hostKeyStatus: deriveDisplayedHostKeyStatus(
      s as Record<string, unknown>,
      lastChecks.get(s.id) ?? null
    ),
    lastCheck: lastChecks.get(s.id) ?? null,
    cacheAge: cacheService.getCacheAge(s.id),
    cacheTimestamp: cacheService.getCacheTimestamp(s.id),
    pkgManagerCheckedAt: cacheService.getPkgManagerCheckedAt(s.id),
    activeOperation: updateService.getActiveOperation(s.id) ?? upgradeBatchService.getQueuedOrRunningOperation(s.id),
    supportsFullUpgrade: updateService.supportsFullUpgrade(s.id),
    autoremoveSupport: updateService.getAutoremoveSupport(s.id),
    packageIssueCount: issueCounts.get(s.id) ?? 0,
  }));
  return c.json({ systems: systemsWithMeta });
});

// Get single system detail
systems.get("/:id", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const system = systemService.getSystemWithUpdateCount(id);
  if (!system) return c.json({ error: "System not found" }, 404);

  const updates = hiddenUpdateService.getVisibleCachedUpdates(id);
  // The UI polls this every few seconds during an operation; it loads the
  // (often thousands of) installed packages separately, only when their version changes.
  const includeInstalledPackages = c.req.query("installedPackages") !== "0";
  const installedPackages = includeInstalledPackages
    ? installedPackageService.getInstalledPackages(id)
    : undefined;
  const hiddenUpdates = hiddenUpdateService.listActiveHiddenUpdates(id);
  const packageIssues = packageIssueService.listVisiblePackageManagerIssues(id);
  const history = updateService.getHistory(id, getActivityHistoryLimit()).map((h) => ({
    ...h,
    packagesList: h.packages ? JSON.parse(h.packages) : [],
    steps: parseJsonField(h.steps),
  }));

  return c.json({
    system: {
      ...serializeSystem(system as Record<string, unknown>),
      hostKeyStatus: deriveDisplayedHostKeyStatus(
        system as Record<string, unknown>,
        updateService.getLatestCompletedCheck(id)
      ),
      lastCheck: updateService.getLatestCompletedCheck(id),
      cacheAge: cacheService.getCacheAge(id),
      cacheTimestamp: cacheService.getCacheTimestamp(id),
      pkgManagerCheckedAt: cacheService.getPkgManagerCheckedAt(id),
      isStale: cacheService.isCacheStale(id),
      activeOperation: updateService.getActiveOperation(id) ?? upgradeBatchService.getQueuedOrRunningOperation(id),
      supportsFullUpgrade: updateService.supportsFullUpgrade(id),
      autoremoveSupport: updateService.getAutoremoveSupport(id),
      upgradeScripts: {
        pre: !!scriptService.resolveScript(id, "pre_upgrade"),
        post: !!scriptService.resolveScript(id, "post_upgrade"),
      },
      customActions: scriptService.listSystemCustomActions(id).map((script) => ({
        id: Number(script.id.slice("custom:".length)),
        name: script.name,
        description: script.description,
      })),
      customLinks: isCustomLinksEnabled() ? customLinkService.listSystemCustomLinks(system) : [],
      packageInfoManagers: listPackageInfoManagers(id, system as Parameters<typeof listPackageInfoManagers>[1]),
      packageInfoVersion: getPackageInfoVersion(id),
      installedPackagesVersion: installedPackageService.getInstalledPackagesVersion(id),
    },
    commandReference: buildCommandReference({
      id,
      osId: system.osId as string | null,
      pkgManager: (system.pkgManager as string | null) ?? null,
      detectedPkgManagers: (system.detectedPkgManagers as string | null) ?? null,
      disabledPkgManagers: (system.disabledPkgManagers as string | null) ?? null,
      pkgManagerConfigs: (system.pkgManagerConfigs as string | null) ?? null,
      serviceRestartEnabled: (system.serviceRestartEnabled as number | null) ?? 0,
      serviceRestartNeedrestart: (system.serviceRestartNeedrestart as number | null) ?? 0,
    }),
    updates,
    ...(installedPackages ? { installedPackages } : {}),
    hiddenUpdates,
    packageIssues,
    history,
  });
});

systems.get("/:id/installed-packages", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  return c.json({
    installedPackages: installedPackageService.getInstalledPackages(id),
    version: installedPackageService.getInstalledPackagesVersion(id),
  });
});

systems.get("/:id/sudoers-preview", sshReadRateLimit(20), async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);

  const commandReference = buildCommandReference({
    id,
    osId: system.osId,
    pkgManager: system.pkgManager ?? null,
    detectedPkgManagers: system.detectedPkgManagers ?? null,
    disabledPkgManagers: system.disabledPkgManagers ?? null,
    pkgManagerConfigs: system.pkgManagerConfigs ?? null,
    serviceRestartEnabled: system.serviceRestartEnabled,
    serviceRestartNeedrestart: system.serviceRestartNeedrestart,
  });
  const preview = await resolveSudoersPreview(
    system.username,
    commandReference,
    getSSHManager(),
    system as Record<string, unknown>,
    { systemId: id },
  );
  return c.json(preview);
});

systems.get("/:id/repository-sources", sshReadRateLimit(20), async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);

  try {
    const sources = await fetchRepositorySources(
      system as Record<string, unknown> & typeof system,
      getSSHManager(),
      { systemId: id },
    );
    return c.json(sources);
  } catch (error) {
    const message = sanitizeOutput(error instanceof Error ? error.message : String(error));
    logger.warn("Failed to read repository sources", { systemId: id, error: message });
    return c.json({ error: message }, 502);
  }
});

// Live, read-only details for one package (never runs sudo).
systems.get("/:id/package-info", sshReadRateLimit(60), async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const pkgManager = c.req.query("pkgManager");
  const packageName = c.req.query("package");
  if (!pkgManager || !packageName) {
    return c.json({ error: "pkgManager and package are required" }, 400);
  }
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);

  try {
    const info = await fetchPackageInfo(
      system as Record<string, unknown> & typeof system,
      getSSHManager(),
      { systemId: id },
      { pkgManager, packageName, refresh: c.req.query("refresh") === "1" },
    );
    return c.json(info);
  } catch (error) {
    if (error instanceof PackageInfoError) {
      return c.json({ error: error.message }, error.status);
    }
    const message = sanitizeOutput(error instanceof Error ? error.message : String(error));
    logger.warn("Failed to read package details", { systemId: id, pkgManager, error: message });
    return c.json({ error: message }, 502);
  }
});

systems.put("/:id/repository-sources", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (isApiTokenRequest(c)) {
    return c.json({ error: "API tokens cannot modify repository sources" }, 403);
  }
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);
  if (system.readOnly === 1) {
    return c.json({ error: systemService.READ_ONLY_SYSTEM_MESSAGE, readOnly: true }, 409);
  }

  const body = asObject(await c.req.json().catch(() => null));
  if (
    !body ||
    typeof body.path !== "string" ||
    typeof body.content !== "string" ||
    typeof body.baseSha256 !== "string" ||
    (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
  ) {
    return c.json({ error: "path, content, and baseSha256 are required strings; dryRun must be a boolean" }, 400);
  }
  if (updateService.getActiveOperation(id) ?? upgradeBatchService.getQueuedOrRunningOperation(id)) {
    return c.json({ error: "Wait for the running operation on this system to finish" }, 409);
  }

  try {
    const result = await saveRepositorySource(
      system as Record<string, unknown> & typeof system,
      { path: body.path, content: body.content, baseSha256: body.baseSha256, dryRun: body.dryRun === true },
      getSSHManager(),
      { systemId: id },
    );
    return c.json(result);
  } catch (error) {
    if (error instanceof RepositorySourceError) {
      if (error.status === 502) {
        logger.warn("Failed to save repository source", { systemId: id, path: body.path, error: error.message });
      }
      return c.json({ error: error.message, ...error.details }, error.status);
    }
    throw error;
  }
});

systems.post("/:id/hidden-updates", async (c) => {
  const systemId = parseId(c.req.param("id"));
  if (!systemId) return c.json({ error: "Invalid system ID" }, 400);

  const system = systemService.getSystem(systemId);
  if (!system) return c.json({ error: "System not found" }, 404);

  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  const pkgManager =
    typeof body.pkgManager === "string" ? body.pkgManager.trim() : "";
  const packageName =
    typeof body.packageName === "string" ? body.packageName.trim() : "";
  const newVersion =
    typeof body.newVersion === "string" ? body.newVersion.trim() : "";

  if (!pkgManager) return c.json({ error: "pkgManager is required" }, 400);
  if (!newVersion) return c.json({ error: "newVersion is required" }, 400);

  try {
    validatePackageName(packageName);
  } catch {
    return c.json({ error: "Invalid package name" }, 400);
  }

  const hiddenUpdate = hiddenUpdateService.createHiddenUpdate(systemId, {
    pkgManager,
    packageName,
    newVersion,
  });
  if (!hiddenUpdate) {
    return c.json({ error: "Update not found" }, 404);
  }

  return c.json({ hiddenUpdate }, 201);
});

systems.post("/:id/package-issues/:issueId/dismiss", async (c) => {
  const systemId = parseId(c.req.param("id"));
  const issueId = parseId(c.req.param("issueId"));
  if (!systemId || !issueId) {
    return c.json({ error: "Invalid package manager issue ID" }, 400);
  }
  const system = systemService.getSystem(systemId);
  if (!system) return c.json({ error: "System not found" }, 404);

  try {
    packageIssueService.dismissPackageManagerIssue(systemId, issueId);
  } catch (error) {
    const response = getSystemWriteErrorResponse(error);
    if (response) return response;
    if (error instanceof Error && error.message.includes("not found")) {
      return c.json({ error: error.message }, 404);
    }
    throw error;
  }

  await notificationRuntime.syncSystemState(systemId);
  return c.json({ status: "ok" });
});

systems.delete("/:id/hidden-updates/:hiddenUpdateId", (c) => {
  const systemId = parseId(c.req.param("id"));
  const hiddenUpdateId = parseId(c.req.param("hiddenUpdateId"));
  if (!systemId || !hiddenUpdateId) {
    return c.json({ error: "Invalid hidden update ID" }, 400);
  }

  const deleted = hiddenUpdateService.deleteHiddenUpdate(systemId, hiddenUpdateId);
  if (!deleted) {
    return c.json({ error: "Hidden update not found" }, 404);
  }

  return c.json({ status: "ok" });
});

// Create system
systems.post("/", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  const tokenFieldDenial = getApiTokenFieldDenial(c, body);
  if (tokenFieldDenial) return c.json({ error: tokenFieldDenial }, 403);
  const validationError = validateSystemInput(body);
  if (validationError) return c.json({ error: validationError }, 400);
  const sourceIdCandidate =
    body.sourceSystemId === undefined || body.sourceSystemId === null
      ? undefined
      : parseId(String(body.sourceSystemId));
  const sourceSystemId = sourceIdCandidate ?? undefined;
  if (body.sourceSystemId !== undefined && body.sourceSystemId !== null && !sourceIdCandidate) {
    return c.json({ error: "sourceSystemId must be a positive integer" }, 400);
  }
  if (body.checkForUpdates !== undefined && typeof body.checkForUpdates !== "boolean") {
    return c.json({ error: "checkForUpdates must be a boolean" }, 400);
  }
  const checkForUpdates = body.checkForUpdates !== false;
  let dashboardGroupId: number | null | undefined;
  if (body.dashboardGroupId === null) {
    dashboardGroupId = null;
  } else if (body.dashboardGroupId !== undefined) {
    const groupId = parseId(String(body.dashboardGroupId));
    if (!groupId) return c.json({ error: "dashboardGroupId must be a positive integer or null" }, 400);
    // Grouping systems has its own permission, which adding one must not get around.
    if (isApiTokenRequest(c) && !c.get("apiTokenPermissions")?.includes("systems:organize")) {
      return c.json({ error: "This token needs the systems:organize permission to set dashboardGroupId" }, 403);
    }
    if (!systemService.getDashboardGroup(groupId)) {
      return c.json({ error: "Dashboard group not found" }, 400);
    }
    dashboardGroupId = groupId;
  }
  const parsedConfig = parseConnectionConfig(body);
  if (!parsedConfig.config) {
    return c.json({ error: parsedConfig.error || "Invalid connection config" }, 400);
  }
  const validatedConfig =
    typeof body.validatedConfigToken === "string"
      ? getValidatedConfig(
          body.validatedConfigToken,
          parsedConfig.config,
          getValidationSubject(c)
        )
      : null;
  if (body.validatedConfigToken && !validatedConfig) {
    return c.json({ error: "The provided connection validation has expired. Test the connection again." }, 400);
  }

  let systemId: number;
  try {
    const name = body.name as string;
    const sudoPassword = typeof body.sudoPassword === "string" ? body.sudoPassword : undefined;
    const disabledPkgManagers = Array.isArray(body.disabledPkgManagers)
      ? body.disabledPkgManagers as string[]
      : undefined;
    const detectedPkgManagers = Array.isArray(body.detectedPkgManagers)
      ? body.detectedPkgManagers as string[]
      : undefined;
    let pkgManagerConfigs =
      body.pkgManagerConfigs !== undefined
        ? normalizePackageManagerConfigs(body.pkgManagerConfigs, scriptService.listPackageManagerDefinitions())
        : undefined;
    let pkgManagerSecretRefs =
      body.pkgManagerSecretRefs !== undefined
        ? normalizePackageManagerSecretRefs(body.pkgManagerSecretRefs, scriptService.listPackageManagerDefinitions())
        : undefined;
    // A duplicate would otherwise take over the registry logins, which a token cannot assign.
    if (isApiTokenRequest(c) && sourceSystemId && pkgManagerSecretRefs === undefined) {
      pkgManagerSecretRefs = filterRegistryRefs(getSystemSecretRefs(systemService.getSystem(sourceSystemId)), false);
    }
    // A duplicate also takes over the source's sudo password, which goes with its login.
    const sourceCredentialId = sourceSystemId ? systemService.getSystem(sourceSystemId)?.credentialId : null;
    const credentialDenial = getApiTokenCredentialDenial(c, [
      parsedConfig.config.credentialId,
      ...listSecretRefIds(pkgManagerSecretRefs),
      ...(sourceCredentialId ? [sourceCredentialId] : []),
      ...listProxyJumpCredentialIds(parsedConfig.config.proxyJumpSystemId),
    ]);
    if (credentialDenial) return c.json({ error: credentialDenial }, 403);
    const autoHideKeptBackUpdates =
      typeof body.autoHideKeptBackUpdates === "boolean" ? body.autoHideKeptBackUpdates : undefined;
    if (autoHideKeptBackUpdates !== undefined) {
      pkgManagerConfigs = mergeLegacyAutoHideKeptBackUpdates(
        pkgManagerConfigs,
        autoHideKeptBackUpdates,
        scriptService.listPackageManagerDefinitions(),
      );
    }
    const effectiveAutoHideKeptBackUpdates =
      getAptAutoHideKeptBackUpdates(pkgManagerConfigs) ?? autoHideKeptBackUpdates;
    const excludeFromUpgradeAll =
      typeof body.excludeFromUpgradeAll === "boolean" ? body.excludeFromUpgradeAll : undefined;
    const hidden = typeof body.hidden === "boolean" ? body.hidden : undefined;
    const repositorySourceEditingEnabled =
      typeof body.repositorySourceEditingEnabled === "boolean" ? body.repositorySourceEditingEnabled : undefined;
    const serviceRestartEnabled =
      typeof body.serviceRestartEnabled === "boolean" ? body.serviceRestartEnabled : undefined;
    const serviceRestartNeedrestart =
      typeof body.serviceRestartNeedrestart === "boolean" ? body.serviceRestartNeedrestart : undefined;
    const readOnly = typeof body.readOnly === "boolean" ? body.readOnly : undefined;

    systemId = systemService.createSystem({
      name,
      hostname: parsedConfig.config.hostname,
      port: parsedConfig.config.port,
      credentialId: parsedConfig.config.credentialId,
      proxyJumpSystemId: parsedConfig.config.proxyJumpSystemId,
      hostKeyVerificationEnabled: parsedConfig.config.hostKeyVerificationEnabled,
      sudoPassword,
      disabledPkgManagers,
      detectedPkgManagers,
      detectionRevision: typeof body.detectionRevision === "string" ? body.detectionRevision : undefined,
      redetectPkgManagers: body.redetectPkgManagers === true,
      pkgManagerConfigs,
      pkgManagerSecretRefs,
      autoHideKeptBackUpdates: effectiveAutoHideKeptBackUpdates,
      excludeFromUpgradeAll,
      hidden,
      repositorySourceEditingEnabled,
      serviceRestartEnabled,
      serviceRestartNeedrestart,
      readOnly,
      sourceSystemId,
      dashboardGroupId,
      trustedHostKeyData: validatedConfig?.approvedTargetHostKey,
    });
    if (body.scriptOverrides !== undefined) {
      scriptService.replaceSystemOverrides(systemId, body.scriptOverrides as ScriptOverrides);
    }
    applyScriptAndLinkChanges(systemId, body);
  } catch (error) {
    const response = getSystemWriteErrorResponse(error);
    if (response) return response;
    throw error;
  }

  logApiTokenSystemChange(c, "system created", systemId);

  await notificationRuntime.syncSystemState(systemId);
  // The first check runs in the background, unless the caller wants to set up the
  // system's package managers and scripts before anything runs on it.
  if (checkForUpdates) {
    updateService.checkUpdates(systemId).catch((error) => {
      logger.error("Initial update check failed after system creation", {
        systemId,
        error: String(error),
      });
    });
  }

  return c.json({ id: systemId }, 201);
});

// Reorder systems
systems.put("/reorder", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  const systemIds = parseSystemIdList(body.systemIds);

  if (!systemIds) {
    return c.json({ error: "systemIds must be an array of positive integers" }, 400);
  }

  try {
    systemService.reorderSystems(systemIds);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to reorder systems";
    return c.json({ error: message }, 400);
  }

  return c.json({ status: "ok" });
});

systems.put("/:id/upgrade-mode", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  if (typeof body.fullUpgrade !== "boolean") {
    return c.json({ error: "fullUpgrade must be a boolean" }, 400);
  }

  try {
    systemService.updateSystemUpgradeMode(id, body.fullUpgrade);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update system upgrade mode";
    return c.json({ error: message }, 400);
  }

  return c.json({ status: "ok" });
});

systems.put("/:id/update-priority", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  if (
    !Number.isSafeInteger(body.updatePriority) ||
    (body.updatePriority as number) < 0 ||
    (body.updatePriority as number) > 99
  ) {
    return c.json({ error: "updatePriority must be an integer from 0 to 99" }, 400);
  }

  try {
    systemService.updateSystemPriority(id, body.updatePriority as number);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update system priority";
    return c.json({ error: message }, message.includes("not found") ? 404 : 400);
  }

  return c.json({ status: "ok" });
});

systems.put("/:id/upgrade-all-exclusion", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  if (typeof body.excluded !== "boolean") {
    return c.json({ error: "excluded must be a boolean" }, 400);
  }

  try {
    systemService.updateSystemUpgradeAllExclusion(id, body.excluded);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update system upgrade exclusion";
    return c.json({ error: message }, 400);
  }

  return c.json({ status: "ok" });
});

// Update system
systems.put("/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  const tokenFieldDenial = getApiTokenFieldDenial(c, body);
  if (tokenFieldDenial) return c.json({ error: tokenFieldDenial }, 403);
  // A token may make a system read-only, but lifting that would let it change the host again.
  if (isApiTokenRequest(c) && body.readOnly === false && systemService.isSystemReadOnly(id)) {
    return c.json({ error: "API tokens cannot turn off read-only mode" }, 403);
  }
  const validationError = validateSystemInput(body);
  if (validationError) return c.json({ error: validationError }, 400);
  const parsedConfig = parseConnectionConfig(body, id);
  if (!parsedConfig.config) {
    return c.json({ error: parsedConfig.error || "Invalid connection config" }, 400);
  }
  const validatedConfig =
    typeof body.validatedConfigToken === "string"
      ? getValidatedConfig(
          body.validatedConfigToken,
          parsedConfig.config,
          getValidationSubject(c)
        )
      : null;
  if (body.validatedConfigToken && !validatedConfig) {
    return c.json({ error: "The provided connection validation has expired. Test the connection again." }, 400);
  }

  try {
    const name = body.name as string;
    const sudoPassword = typeof body.sudoPassword === "string" ? body.sudoPassword : undefined;
    const disabledPkgManagers = Array.isArray(body.disabledPkgManagers)
      ? body.disabledPkgManagers as string[]
      : undefined;
    const detectedPkgManagers = Array.isArray(body.detectedPkgManagers)
      ? body.detectedPkgManagers as string[]
      : undefined;
    let pkgManagerConfigs =
      body.pkgManagerConfigs !== undefined
        ? normalizePackageManagerConfigs(body.pkgManagerConfigs, scriptService.listPackageManagerDefinitions())
        : undefined;
    let pkgManagerSecretRefs =
      body.pkgManagerSecretRefs !== undefined
        ? normalizePackageManagerSecretRefs(body.pkgManagerSecretRefs, scriptService.listPackageManagerDefinitions())
        : undefined;
    // The field replaces all assignments. A token cannot send registry logins, so keep them.
    if (isApiTokenRequest(c) && pkgManagerSecretRefs !== undefined) {
      const registries = filterRegistryRefs(getSystemSecretRefs(systemService.getSystem(id)), true);
      const merged: PackageManagerSecretRefs = { ...pkgManagerSecretRefs };
      for (const [manager, refs] of Object.entries(registries)) merged[manager] = { ...merged[manager], ...refs };
      pkgManagerSecretRefs = merged;
    }
    const existing = systemService.getSystem(id);
    const approvedTargetHostKey = existing && isStoredTarget(existing, parsedConfig.config)
      ? undefined
      : validatedConfig?.approvedTargetHostKey;
    const credentialDenial = existing && getApiTokenCredentialDenial(c, listCredentialIdsForUpdate(
      existing, parsedConfig.config, pkgManagerSecretRefs, !!approvedTargetHostKey,
    ));
    if (credentialDenial) return c.json({ error: credentialDenial }, 403);
    const autoHideKeptBackUpdates =
      typeof body.autoHideKeptBackUpdates === "boolean" ? body.autoHideKeptBackUpdates : undefined;
    if (autoHideKeptBackUpdates !== undefined && pkgManagerConfigs !== undefined) {
      pkgManagerConfigs = mergeLegacyAutoHideKeptBackUpdates(
        pkgManagerConfigs,
        autoHideKeptBackUpdates,
        scriptService.listPackageManagerDefinitions(),
      );
    } else if (autoHideKeptBackUpdates !== undefined && existing) {
      // Sent on its own, it changes that one setting and leaves the others as they are.
      const stored = mergeLegacyAutoHideKeptBackUpdates(
        parsePackageManagerConfigs(existing.pkgManagerConfigs, scriptService.listPackageManagerDefinitions()),
        existing.autoHideKeptBackUpdates,
        scriptService.listPackageManagerDefinitions(),
      );
      if ((getAptAutoHideKeptBackUpdates(stored) ?? false) !== autoHideKeptBackUpdates) {
        pkgManagerConfigs = { ...stored, apt: { ...stored?.apt, autoHideKeptBackUpdates } };
      }
    }
    // The legacy column is read when APT's setting is missing, so configs sent
    // without it turn it off rather than leaving an older value in force.
    const effectiveAutoHideKeptBackUpdates =
      getAptAutoHideKeptBackUpdates(pkgManagerConfigs) ??
      autoHideKeptBackUpdates ??
      (pkgManagerConfigs !== undefined ? false : undefined);
    const excludeFromUpgradeAll =
      typeof body.excludeFromUpgradeAll === "boolean" ? body.excludeFromUpgradeAll : undefined;
    const hidden = typeof body.hidden === "boolean" ? body.hidden : undefined;
    const repositorySourceEditingEnabled =
      typeof body.repositorySourceEditingEnabled === "boolean" ? body.repositorySourceEditingEnabled : undefined;
    const serviceRestartEnabled =
      typeof body.serviceRestartEnabled === "boolean" ? body.serviceRestartEnabled : undefined;
    const serviceRestartNeedrestart =
      typeof body.serviceRestartNeedrestart === "boolean" ? body.serviceRestartNeedrestart : undefined;
    const readOnly = typeof body.readOnly === "boolean" ? body.readOnly : undefined;

    const managersWithoutOverrides = systemService.updateSystem(id, {
      name,
      hostname: parsedConfig.config.hostname,
      port: parsedConfig.config.port,
      credentialId: parsedConfig.config.credentialId,
      proxyJumpSystemId: parsedConfig.config.proxyJumpSystemId,
      hostKeyVerificationEnabled: parsedConfig.config.hostKeyVerificationEnabled,
      sudoPassword,
      disabledPkgManagers,
      detectedPkgManagers,
      detectionRevision: typeof body.detectionRevision === "string" ? body.detectionRevision : undefined,
      redetectPkgManagers: body.redetectPkgManagers === true,
      pkgManagerConfigs,
      pkgManagerSecretRefs,
      removedPkgManagers: body.removedPkgManagers as string[] | undefined,
      keepScriptOverrides: isApiTokenRequest(c),
      autoHideKeptBackUpdates: effectiveAutoHideKeptBackUpdates,
      excludeFromUpgradeAll,
      hidden,
      repositorySourceEditingEnabled,
      serviceRestartEnabled,
      serviceRestartNeedrestart,
      readOnly,
      trustedHostKeyData: approvedTargetHostKey,
    });
    // The host, credential, or jump host may have changed, for this system or for
    // systems that connect through it, so no cached package details can be trusted.
    clearPackageInfoCache();
    if (body.scriptOverrides !== undefined) {
      // Those of managers removed or turned off by this request were just dropped, so
      // sending them along does not bring them back.
      scriptService.replaceSystemOverrides(
        id,
        withoutManagers(body.scriptOverrides as ScriptOverrides, managersWithoutOverrides),
      );
    }
    applyScriptAndLinkChanges(id, body, managersWithoutOverrides);
  } catch (error) {
    const response = getSystemWriteErrorResponse(error);
    if (response) return response;
    throw error;
  }

  logApiTokenSystemChange(c, "system updated", id);

  hiddenUpdateService.reconcileCachedKeptBackAutoHide(id);

  await notificationRuntime.syncSystemState(id);

  return c.json({ status: "ok" });
});

// Reboot system
systems.post("/:id/reboot", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (systemService.isSystemReadOnly(id)) {
    return c.json({ error: systemService.READ_ONLY_SYSTEM_MESSAGE, readOnly: true }, 409);
  }
  // Its message can quote the command's output. Held, so it is masked with the
  // password the reboot sent even if the credentials changed meanwhile.
  const result = await withHeldSystemSecrets([id], async () =>
    maskSystemsValue([id], await updateService.rebootSystem(id)));
  if (result.blocked) {
    return c.json({ error: result.message, success: false, message: result.message, blocked: true }, 409);
  }
  if (!result.success) {
    return c.json({ ...result, error: result.message }, result.busy ? 409 : 500);
  }
  return c.json(result);
});

// Restart services that still run replaced binaries or libraries
systems.post("/:id/restart-services", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  if (systemService.isSystemReadOnly(id)) {
    return c.json({ error: systemService.READ_ONLY_SYSTEM_MESSAGE, readOnly: true }, 409);
  }
  const body = asObject(await c.req.json().catch(() => null));
  try {
    // Its message can quote what a failed restart printed; held as for a reboot.
    const result = await withHeldSystemSecrets([id], async () =>
      maskSystemsValue([id], await updateService.restartServices(id, body?.services)));
    if (!result.success && result.status === "failed") {
      return c.json({ ...result, error: result.message }, 500);
    }
    return c.json(result);
  } catch (error) {
    if (error instanceof updateService.RestartServicesRequestError) {
      return c.json({ error: error.message }, 400);
    }
    throw error;
  }
});

// Turns the scan for services that need a restart on or off.
systems.put("/:id/service-restart", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body || typeof body.enabled !== "boolean") {
    return c.json({ error: "enabled must be a boolean" }, 400);
  }
  systemService.setServiceRestartEnabled(id, body.enabled);
  logApiTokenSystemChange(c, body.enabled ? "service restart detection enabled" : "service restart detection disabled", id);
  await notificationRuntime.syncSystemState(id);
  return c.json({ enabled: body.enabled });
});

// Names the problem the user saw, so a different one that appeared meanwhile still warns.
systems.post("/:id/dismiss-service-restart-warning", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  const body = asObject(await c.req.json().catch(() => null));
  if (!isServiceRestartScanProblem(body?.problem)) {
    return c.json({ error: "problem must be partial, denied, unsupported, or filtered" }, 400);
  }
  systemService.dismissServiceRestartWarning(id, body.problem);
  return c.json({ status: "ok" });
});

systems.post("/:id/dismiss-service-restart-banner", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  systemService.dismissServiceRestartBanner(id);
  return c.json({ status: "ok" });
});

// Services listed but not restarted by default; null restores the defaults.
systems.put("/:id/service-restart-skip-patterns", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body || !("patterns" in body)) return c.json({ error: "patterns is required" }, 400);
  let patterns: string[] | null = null;
  if (body.patterns !== null) {
    const normalized = normalizeServiceSkipPatterns(body.patterns);
    if ("error" in normalized) return c.json({ error: normalized.error }, 400);
    patterns = normalized.patterns;
  }
  systemService.setServiceRestartSkipPatterns(id, patterns);
  await notificationRuntime.syncSystemState(id);
  return c.json({ patterns });
});

systems.put("/:id/script-overrides", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (isApiTokenRequest(c)) {
    return c.json({ error: "API tokens cannot modify script overrides" }, 403);
  }
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body || !asObject(body.scriptOverrides)) {
    return c.json({ error: "scriptOverrides must be an object" }, 400);
  }
  try {
    const scriptOverrides = scriptService.setSystemOverrides(
      id,
      body.scriptOverrides as Record<string, string | null | undefined>,
    );
    return c.json({ scriptOverrides });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to update script overrides" }, 400);
  }
});

// Which package managers a system uses, and their settings, with changes to its scripts and
// custom links if there are any. A field left out stays as it is.
systems.put("/:id/package-managers", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (isApiTokenRequest(c)) {
    return c.json({ error: "API tokens cannot modify package manager settings" }, 403);
  }
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const validationError = validatePackageManagerInput(body) ?? validateScriptAndLinkChanges(body);
  if (validationError) return c.json({ error: validationError }, 400);

  const definitions = scriptService.listPackageManagerDefinitions();
  const managersWithoutOverrides = systemService.updateSystemPackageManagers(id, {
    disabledPkgManagers: body.disabledPkgManagers as string[] | undefined,
    detectedPkgManagers: body.detectedPkgManagers as string[] | undefined,
    detectionRevision: body.detectionRevision as string | undefined,
    redetectPkgManagers: body.redetectPkgManagers === true,
    pkgManagerConfigs: body.pkgManagerConfigs !== undefined
      ? normalizePackageManagerConfigs(body.pkgManagerConfigs, definitions)
      : undefined,
    pkgManagerSecretRefs: body.pkgManagerSecretRefs !== undefined
      ? normalizePackageManagerSecretRefs(body.pkgManagerSecretRefs, definitions)
      : undefined,
    removedPkgManagers: body.removedPkgManagers as string[] | undefined,
  });
  applyScriptAndLinkChanges(id, body, managersWithoutOverrides);
  hiddenUpdateService.reconcileCachedKeptBackAutoHide(id);
  // Secrets reach the lookup on stdin, outside the cache key, so a changed
  // assignment or setting must not serve details read with the old ones.
  invalidatePackageInfoCache(id);
  await notificationRuntime.syncSystemState(id);
  return c.json({ status: "ok" });
});

// Detects the system's package managers again, so ones added or changed since show up.
// Nothing is saved: the caller sends the result back to keep it.
systems.post("/:id/detect-package-managers", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (isApiTokenRequest(c)) {
    return c.json({ error: "API tokens cannot modify package manager settings" }, 403);
  }
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);

  const rawBody = await c.req.text();
  let configs = system.pkgManagerConfigs;
  if (rawBody) {
    let draft;
    try {
      draft = asObject(JSON.parse(rawBody));
    } catch {
      return c.json({ error: "Invalid request body" }, 400);
    }
    if (!draft) return c.json({ error: "Invalid request body" }, 400);
    if (draft.pkgManagerConfigs !== undefined) {
      const definitions = scriptService.listPackageManagerDefinitions();
      const error = validatePackageManagerConfigsInput(draft.pkgManagerConfigs, definitions);
      if (error) return c.json({ error }, 400);
      configs = serializePackageManagerConfigs(draft.pkgManagerConfigs as PackageManagerConfigs, definitions);
    }
  }
  const detectionRevision = systemService.getDetectionRevision(system, configs, system);

  const sshManager = getSSHManager();
  let conn: Awaited<ReturnType<typeof sshManager.connect>> | null = null;
  try {
    // A failed connection is an error, never an empty list that would drop every manager.
    conn = await sshManager.connect(system as Record<string, unknown>, { systemId: id });
    const { detected, unanswered, detectionWarnings } = await scriptService.detectPackageManagersWithScripts(
      id,
      sshManager,
      conn,
      systemService.previouslyDetectedManagers(system),
      configs,
    );
    // Saving an incomplete result would settle the system on it, and a manager whose
    // detection timed out would not be looked for again.
    if (unanswered.length > 0) {
      logger.warn("Package manager detection did not finish", { systemId: id, unanswered });
      return c.json({
        error: `Detection did not finish for ${unanswered.join(", ")}. Nothing was changed; try again.`,
        unanswered,
      }, 502);
    }
    return c.json({ detected, detectionRevision, detectionWarnings });
  } catch (error) {
    const message = sanitizeOutput(error instanceof Error ? error.message : String(error));
    logger.warn("Failed to detect package managers", { systemId: id, error: message });
    return c.json({ error: message }, 502);
  } finally {
    if (conn) sshManager.disconnect(conn);
  }
});

// Every custom link in the order the system lists them, for choosing its links.
systems.get("/:id/custom-links", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  return c.json(customLinkService.getSystemCustomLinkOrder(id));
});

// Which custom links the system offers: the IDs replace its earlier choices.
// `order` sets the system's own order of the links, and null clears it.
systems.put("/:id/custom-links", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);
  const body = asObject(await c.req.json().catch(() => null));
  const validationError = validateCustomLinkChoices(body);
  if (validationError) return c.json({ error: validationError }, 400);
  const { linkIds, order } = body as unknown as CustomLinkChoices;
  customLinkService.setSystemCustomLinks(id, linkIds, order);
  // The choices are kept while the feature is off, but no link is handed out.
  return c.json({
    customLinks: isCustomLinksEnabled() ? customLinkService.listSystemCustomLinks(system) : [],
  });
});

systems.post("/:id/dismiss-needs-reboot", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);

  try {
    systemService.dismissNeedsReboot(id);
  } catch (error) {
    const response = getSystemWriteErrorResponse(error);
    if (response) return response;
    throw error;
  }

  await notificationRuntime.syncSystemState(id);
  return c.json({ status: "ok" });
});

systems.post("/:id/dismiss-post-upgrade-pending", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  if (!systemService.getSystem(id)) return c.json({ error: "System not found" }, 404);
  systemService.setPostUpgradePending(id, false);
  return c.json({ status: "ok" });
});

systems.post("/:id/dismiss-root-user-banner", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);

  systemService.dismissRootUserBanner(id);
  return c.json({ status: "ok" });
});

systems.post("/:id/dismiss-os-lifecycle-warning", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);

  systemService.dismissOsLifecycleWarning(id);
  return c.json({ status: "ok" });
});

systems.post("/:id/revoke-host-key", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const system = systemService.getSystem(id);
  if (!system) return c.json({ error: "System not found" }, 404);
  systemService.clearTrustedHostKey(id);
  return c.json({ status: "ok" });
});

// Delete system
systems.delete("/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  try {
    systemService.deleteSystem(id);
    // Only once it is gone: a refused delete keeps the output of the operation that blocked it.
    outputStream.removeStream(id);
    clearPackageInfoCache();
  } catch (error) {
    const response = getSystemWriteErrorResponse(error);
    if (response) return response;
    throw error;
  }
  logApiTokenSystemChange(c, "system deleted", id);
  await notificationRuntime.syncSystemState(id);
  return c.json({ status: "ok" });
});

// Test connection with provided credentials
systems.post("/test-connection", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  const systemId =
    body.systemId === undefined || body.systemId === null
      ? null
      : parseId(String(body.systemId));
  if (body.systemId !== undefined && body.systemId !== null && !systemId) {
    return c.json({ error: "systemId must be a positive integer" }, 400);
  }
  const sourceSystemId =
    body.sourceSystemId === undefined || body.sourceSystemId === null
      ? null
      : parseId(String(body.sourceSystemId));
  if (body.sourceSystemId !== undefined && body.sourceSystemId !== null && !sourceSystemId) {
    return c.json({ error: "sourceSystemId must be a positive integer" }, 400);
  }
  // Unsaved settings to detect the package managers with.
  let draftConfigs: string | null | undefined;
  if (body.pkgManagerConfigs !== undefined) {
    if (isApiTokenRequest(c)) return c.json({ error: "API tokens cannot set pkgManagerConfigs" }, 403);
    const definitions = scriptService.listPackageManagerDefinitions();
    const configError = validatePackageManagerConfigsInput(body.pkgManagerConfigs, definitions);
    if (configError) return c.json({ error: configError }, 400);
    draftConfigs = serializePackageManagerConfigs(body.pkgManagerConfigs as PackageManagerConfigs, definitions);
  }
  const parsedConfig = parseConnectionConfig(body, systemId ?? undefined);
  if (!parsedConfig.config) {
    return c.json({ error: parsedConfig.error || "Invalid connection config" }, 400);
  }
  try {
    systemService.validateProxyJumpConfiguration(
      parsedConfig.config.proxyJumpSystemId ?? null,
      systemId ?? undefined
    );
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Invalid ProxyJump configuration" }, 400);
  }

  const credential = resolveSystemCredential(parsedConfig.config.credentialId);
  if (!credential) {
    return c.json({ error: "Selected credential is not valid for system SSH access" }, 400);
  }
  const hostKeySourceSystemId = sourceSystemId ?? systemId;
  const existingSystem = hostKeySourceSystemId
    ? systemService.getSystem(hostKeySourceSystemId)
    : null;
  const approvedHostKeys = parseApprovedHostKeys(body.approvedHostKeys);
  if (!approvedHostKeys) {
    return c.json({ error: "approvedHostKeys must be an array of host-key approvals" }, 400);
  }
  // A token that may only add systems must not touch the trust of existing ones.
  if (
    isApiTokenRequest(c) &&
    !c.get("apiTokenPermissions")?.includes("systems:edit") &&
    (systemId || approvedHostKeys.some((approval) => approval.systemId))
  ) {
    return c.json({ error: "This token needs the systems:edit permission for existing systems" }, 403);
  }
  // Trusting a new key for a system decides where that system's credentials go.
  const credentialDenial = getApiTokenCredentialDenial(c, [
    parsedConfig.config.credentialId,
    ...listProxyJumpCredentialIds(parsedConfig.config.proxyJumpSystemId),
    ...approvedHostKeys.flatMap((approval) => {
      const approved = approval.systemId ? systemService.getSystem(approval.systemId) : null;
      return approved
        ? [...listSystemCredentialIds(approved), ...listRouteCredentialIds(approved.id, approved.proxyJumpSystemId)]
        : [];
    }),
  ]);
  if (credentialDenial) return c.json({ error: credentialDenial }, 403);

  // A key approved for a system that is not saved yet is only in the token of the test
  // it was approved in. Testing again with that token does not ask for it again.
  if (body.validatedConfigToken !== undefined && typeof body.validatedConfigToken !== "string") {
    return c.json({ error: "validatedConfigToken must be a string" }, 400);
  }
  // A saved system's own address is only trusted by the key stored for it, which can have
  // been revoked or replaced since.
  const savedSystem = systemId ? systemService.getSystem(systemId) : undefined;
  const testsStoredTarget = !!savedSystem && isStoredTarget(savedSystem, parsedConfig.config);
  const alreadyApprovedKey = body.validatedConfigToken && !testsStoredTarget
    ? getValidatedConfig(body.validatedConfigToken, parsedConfig.config, getValidationSubject(c))?.approvedTargetHostKey
    : undefined;

  const system: Record<string, unknown> = {
    hostname: parsedConfig.config.hostname,
    port: parsedConfig.config.port,
    credentialId: parsedConfig.config.credentialId,
    proxyJumpSystemId: parsedConfig.config.proxyJumpSystemId,
    hostKeyVerificationEnabled: parsedConfig.config.hostKeyVerificationEnabled,
    username: credential.username,
    authType: credential.authType,
    trustedHostKey: alreadyApprovedKey?.rawKey ?? (
      existingSystem &&
      existingSystem.hostname === parsedConfig.config.hostname &&
      existingSystem.port === parsedConfig.config.port
        ? existingSystem.trustedHostKey
        : null
    ),
  };

  if (body.trustChallengeToken !== undefined && typeof body.trustChallengeToken !== "string") {
    return c.json({ error: "trustChallengeToken must be a string" }, 400);
  }

  if (body.trustChallengeToken) {
    const challenges = getTrustChallenge(
      String(body.trustChallengeToken),
      parsedConfig.config,
      getValidationSubject(c)
    );
    if (!challenges) {
      return c.json({ error: "Host-key approval session expired. Test the connection again." }, 400);
    }
    if (!approvalsMatchChallenges(challenges, approvedHostKeys)) {
      return c.json({ error: "Host-key approvals do not match the requested trust challenge." }, 400);
    }
    for (const approval of approvedHostKeys) {
      // One for an address that is not saved yet waits in the token below: the system may
      // never be saved with it.
      if (approval.systemId && (approval.role === "jump" || testsStoredTarget)) {
        systemService.persistTrustedHostKey(approval.systemId, approval);
      }
    }
    clearTrustChallenge(String(body.trustChallengeToken));
  } else if (approvedHostKeys.length > 0) {
    return c.json({ error: "approvedHostKeys require a trustChallengeToken" }, 400);
  }

  const sshManager = getSSHManager();
  const { proxyJumpSystemId, proxyJumpRoute } = parsedConfig.config;
  const context = {
    systemId: systemId ?? undefined,
    approvedHostKeys,
    // Nothing keeps a jump host from being moved while these unsaved settings wait to be
    // tested. Their login must not follow it, and a key seen there is not from this route.
    beforeConnect: () => {
      if (describeProxyJumpRoute(proxyJumpSystemId) !== proxyJumpRoute) throw new ConnectionSettingsChangedError();
    },
  };
  const approvedTarget = approvedHostKeys.find((approval) => approval.role === "target");
  const unsavedHostKey = testsStoredTarget ? undefined : approvedTarget ?? alreadyApprovedKey;
  const result = {
    ...await sshManager.testConnection(system, context),
    ...(approvedTarget && testsStoredTarget ? { hostKeyApproval: "stored" as const } : {}),
  };

  if (result.hostKeyChallenges?.length) {
    return c.json({
      ...result,
      trustChallengeToken: issueTrustChallengeToken(
        parsedConfig.config,
        result.hostKeyChallenges,
        getValidationSubject(c)
      ),
    });
  }

  // On successful connection, also detect available package managers
  if (result.success) {
    const validatedConfigToken = issueValidatedConfigToken(
      parsedConfig.config,
      getValidationSubject(c),
      unsavedHostKey,
    );
    const tested = { ...result, ...(unsavedHostKey ? { hostKeyApproval: "pending" as const } : {}), validatedConfigToken };
    try {
      const conn = await sshManager.connect(system, context);
      try {
        const detectionSystem = systemId ? systemService.getSystem(systemId) : undefined;
        const configs = draftConfigs !== undefined ? draftConfigs : detectionSystem?.pkgManagerConfigs ?? null;
        const detectionRevision = systemService.getDetectionRevision(detectionSystem, configs, parsedConfig.config);
        // Managers known from this same machine count as found before. After a change of
        // address, login, or host key they may belong to another one.
        const sameTarget = detectionSystem
          && !approvedHostKeys.some((approval) => approval.role === "target")
          && systemService.connectionTargetKey(detectionSystem) === systemService.connectionTargetKey({
            hostname: parsedConfig.config.hostname,
            port: parsedConfig.config.port,
            username: credential.username,
            proxyJumpSystemId: parsedConfig.config.proxyJumpSystemId,
            trustedHostKeyFingerprintSha256: detectionSystem.trustedHostKeyFingerprintSha256,
          });
        const previous = sameTarget ? systemService.previouslyDetectedManagers(detectionSystem) : [];
        const { detected, unanswered, detectionWarnings } = await scriptService.detectPackageManagersWithScripts(
          systemId ?? 0, sshManager, conn, previous, configs,
        );
        // An incomplete detection is left out like a failed one, so saving the form
        // cannot replace the managers a system has with a partial list.
        if (unanswered.length > 0) {
          logger.warn("Package manager detection did not finish during connection test", {
            systemId,
            unanswered,
          });
          return c.json({ ...tested, detectionWarnings });
        }
        return c.json({ ...tested, detectedManagers: detected, detectionRevision, detectionWarnings });
      } finally {
        sshManager.disconnect(conn);
      }
    } catch {
      // Detection failed but connection test succeeded. Leaving the managers out tells
      // this apart from a detection that found none, so the form keeps the ones it has.
      return c.json(tested);
    }
  }

  return c.json(result);
});

// Get cached updates for system
systems.get("/:id/updates", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const updates = cacheService.getCachedUpdates(id);
  return c.json({ updates });
});

// Get history for system
systems.get("/:id/history", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid system ID" }, 400);
  const history = updateService.getHistory(id).map((h) => ({
    ...h,
    packagesList: h.packages ? JSON.parse(h.packages) : [],
    steps: parseJsonField(h.steps),
  }));
  return c.json({ history });
});

export default systems;
