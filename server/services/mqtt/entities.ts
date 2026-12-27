import { createHash } from "crypto";
import { systems, updateCache } from "../../db/schema";
import { getKnownPublicOrigin } from "../../request-security";
import { parsePackageManagerConfigs } from "../../package-manager-configs";
import { getActiveOperation } from "../active-operation-store";
import { withoutGloballyDisabledPkgManagers } from "../active-pkg-managers";
import { getAppUpdateStatus } from "../app-update-service";
import { getAppName, getPublicBranding } from "../branding-service";
import { getPkgManagerCheckedAt } from "../cache-service";
import * as hiddenUpdateService from "../hidden-update-service";
import * as systemService from "../system-service";
import { getLatestCompletedChecks, type LastCheckSummary } from "../update-service";
import { getDeviceSystemIds, type HomeAssistantDeviceRow } from "./home-assistant";

type SystemRow = typeof systems.$inferSelect;
type UpdateRow = typeof updateCache.$inferSelect;

// Home Assistant refuses a longer release summary.
const MAX_RELEASE_SUMMARY_LENGTH = 255;

/** How the last installation that was started over MQTT went. */
export interface InstallResult {
  status: "running" | "success" | "warning" | "failed" | "rejected";
  /** Never command output, which everybody who can read the broker would see. */
  message: string | null;
  at: string;
}

export interface EntityContext {
  device: HomeAssistantDeviceRow;
  qos: 0 | 1;
  /** The topic that says whether the dashboard itself is connected. */
  statusTopic: string;
  getInstallResult: (systemId: number) => InstallResult | undefined;
}

export interface Entity {
  /** The system it stands for; null for the dashboard itself. */
  systemId: number | null;
  /** Topic -> retained message, with the one that makes Home Assistant add the entity first. */
  messages: Array<{ topic: string; payload: string }>;
  /** Where to send commands. Null when it cannot be installed. */
  commandTopic: string | null;
}

type TopicSource = Pick<HomeAssistantDeviceRow, "id" | "baseTopic" | "discoveryPrefix">;

function entityBaseTopic(device: TopicSource, key: string): string {
  return `${device.baseTopic}/channels/${device.id}/${key}`;
}

export function getStatusTopic(device: HomeAssistantDeviceRow): string {
  return entityBaseTopic(device, "status");
}

/** Where to send commands for a system. */
export function getCommandTopic(device: HomeAssistantDeviceRow, systemId: number | "<ID>"): string {
  return `${entityBaseTopic(device, `system_${systemId}`)}/command`;
}

function getEntityTopics(device: TopicSource, key: string) {
  const base = entityBaseTopic(device, key);
  return {
    discovery: `${device.discoveryPrefix}/update/ludash_${device.id}_${key}/config`,
    state: `${base}/state`,
    attributes: `${base}/attributes`,
    availability: `${base}/availability`,
  };
}

/** Everything an earlier version may have left on the broker for a notification channel. */
export function getChannelTopics(device: TopicSource, systemIds: number[]): string[] {
  return [
    // Where a much earlier version announced all entities at once.
    `${device.discoveryPrefix}/device/ludash_${device.id}/config`,
    ...["app_update", ...systemIds.map((id) => `system_${id}`)]
      .flatMap((key) => Object.values(getEntityTopics(device, key))),
  ];
}

function formatHomeAssistantAppVersion(version: string | null, branch: string): string | null {
  if (!version) return null;

  const trimmed = version.trim();
  if (!trimmed) return null;

  if (branch === "dev") {
    if (/^dev-\d{12}$/.test(trimmed)) return trimmed;
    if (/^\d{12}$/.test(trimmed)) return `dev-${trimmed}`;
    return trimmed;
  }

  return trimmed.replace(/^v/i, "");
}

export function isMutatingOperation(type: string | undefined): boolean {
  return (
    type === "upgrade_all" ||
    type === "full_upgrade_all" ||
    type === "upgrade_package" ||
    type === "autoremove" ||
    type === "package_manager_repair" ||
    type === "restart_services" ||
    type === "post_upgrade" ||
    type === "group_pre_upgrade" ||
    type === "group_post_upgrade" ||
    type === "custom_action"
  );
}

function getUncheckedManagers(systemId: number): string[] {
  return Object.entries(getPkgManagerCheckedAt(systemId))
    .filter(([, checkedAt]) => checkedAt === null)
    .map(([name]) => name);
}

/** Without what went wrong, as the error can hold command output. */
function describeCheckIssue(lastCheck: LastCheckSummary | undefined): string {
  if (lastCheck?.status === "failed") return "The last check failed, see the dashboard for details.";
  if (lastCheck?.status === "warning") return "The last check had problems, see the dashboard for details.";
  return "";
}

/** Without known updates, a system is only up to date once all its package managers were checked without problems. */
function describeNoKnownUpdates(systemId: number, checkIssue: string): string {
  const unchecked = getUncheckedManagers(systemId);
  const activeCount = Object.keys(getPkgManagerCheckedAt(systemId)).length;
  if (!checkIssue && unchecked.length === 0) return "System up to date";
  if (!checkIssue && unchecked.length === activeCount) return "Not checked for updates yet";
  const partlyChecked = unchecked.length > 0 && unchecked.length < activeCount;
  return ["No known updates.", checkIssue, partlyChecked ? `Not checked yet: ${unchecked.join(", ")}` : ""]
    .filter(Boolean).join(" ");
}

function buildSystemReleaseSummary(
  systemId: number,
  updateCount: number,
  securityCount: number,
  keptBackCount: number,
  packageNames: string[],
  lastCheck: LastCheckSummary | undefined,
): string {
  const checkIssue = describeCheckIssue(lastCheck);
  if (updateCount === 0) return describeNoKnownUpdates(systemId, checkIssue);

  let summary = `${updateCount} update${updateCount === 1 ? "" : "s"}`;
  if (securityCount > 0) {
    summary += `, ${securityCount} security`;
  }
  if (keptBackCount > 0) {
    summary += `, ${keptBackCount} kept back`;
  }
  if (packageNames.length > 0) {
    summary += `: ${packageNames.join(", ")}`;
  }
  return checkIssue ? `${summary}. ${checkIssue}` : summary;
}

function buildSyntheticUpdateFingerprintVersion(
  updates: Array<{ packageName: string; isSecurity: number; isKeptBack: number; newVersion?: string | null }>,
): string {
  if (updates.length === 0) return "current";

  const raw = updates
    .map((entry) => `${entry.packageName}:${entry.newVersion || ""}:${entry.isSecurity}:${entry.isKeptBack}`)
    .sort((left, right) => left.localeCompare(right))
    .join("|");
  const hash = createHash("sha256").update(raw).digest("hex");
  return `pending-${hash.slice(0, 12)}`;
}

function parseJsonStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function getLogoUrl(): string {
  const logoPath = getPublicBranding().logoUrl ?? "/assets/logo.png";
  return new URL(logoPath, `${getKnownPublicOrigin()}/`).toString();
}

function buildEntity(
  { device, qos, statusTopic }: EntityContext,
  key: string,
  entity: {
    systemId: number | null;
    name: string;
    state: Record<string, unknown>;
    attributes: Record<string, unknown>;
    available: boolean;
    commandTopic: string | null;
  },
): Entity {
  const topics = getEntityTopics(device, key);
  const discovery = {
    device: {
      identifiers: [`ludash_channel_${device.id}`],
      name: device.name,
      manufacturer: getAppName(),
      model: "MQTT Update Channel",
    },
    origin: { name: "linux-update-dashboard", url: getKnownPublicOrigin() },
    unique_id: `ludash_${device.id}_${key}`,
    name: entity.name,
    default_entity_id: `update.ludash_${device.id}_${key}`,
    icon: "mdi:linux",
    entity_picture: getLogoUrl(),
    state_topic: topics.state,
    json_attributes_topic: topics.attributes,
    availability: [topics.availability, statusTopic].map((topic) => ({
      topic,
      payload_available: "online",
      payload_not_available: "offline",
    })),
    availability_mode: "all",
    qos,
    device_class: "firmware",
    ...(entity.commandTopic ? { command_topic: entity.commandTopic, payload_install: device.payloadInstall } : {}),
  };
  return {
    systemId: entity.systemId,
    messages: [
      ...(device.discoveryEnabled === 1 ? [{ topic: topics.discovery, payload: JSON.stringify(discovery) }] : []),
      { topic: topics.state, payload: JSON.stringify(entity.state) },
      {
        topic: topics.attributes,
        payload: JSON.stringify({
          channel_id: device.id,
          channel_name: device.channelName ?? device.name,
          device_name: device.name,
          ...entity.attributes,
        }),
      },
      { topic: topics.availability, payload: entity.available ? "online" : "offline" },
    ],
    commandTopic: entity.commandTopic,
  };
}

function buildAppEntity(context: EntityContext, status: Awaited<ReturnType<typeof getAppUpdateStatus>>): Entity {
  const appName = getAppName();
  const installedVersion =
    formatHomeAssistantAppVersion(status.currentVersion, status.currentBranch) || "unknown";
  const latestVersion = status.updateAvailable
    ? formatHomeAssistantAppVersion(status.remoteVersion, status.currentBranch) || installedVersion
    : installedVersion;
  const releaseUrl = status.releaseUrl || status.repoUrl;

  return buildEntity(context, "app_update", {
    systemId: null,
    name: `${appName} Update`,
    state: {
      installed_version: installedVersion,
      latest_version: latestVersion,
      title: appName,
      release_summary: status.updateAvailable
        ? `${appName}: ${installedVersion} -> ${latestVersion}`
        : `${appName} is up to date`,
      ...(releaseUrl ? { release_url: releaseUrl } : {}),
      in_progress: false,
    },
    attributes: {
      update_available: status.updateAvailable,
      current_branch: status.currentBranch,
      origin_url: getKnownPublicOrigin(),
      repository_url: status.repoUrl,
      check_reason: status.reason || null,
    },
    available: true,
    commandTopic: null,
  });
}

function buildSystemAttributes(
  device: HomeAssistantDeviceRow,
  system: SystemRow,
  updates: UpdateRow[],
  lastCheck: LastCheckSummary | undefined,
): Record<string, unknown> {
  const activeOperation = getActiveOperation(system.id);
  const { pkgManager, detectedPkgManagers } = withoutGloballyDisabledPkgManagers(system);

  return {
    update_count: updates.length,
    security_update_count: updates.filter((entry) => entry.isSecurity === 1).length,
    kept_back_update_count: updates.filter((entry) => entry.isKeptBack === 1).length,
    // Home Assistant cannot set a version back to unknown, so the state does not show these two.
    unchecked_pkg_managers: getUncheckedManagers(system.id),
    last_check_status: lastCheck?.status ?? null,
    needs_reboot: system.needsReboot === 1,
    services_needing_restart: system.serviceRestartCount ?? 0,
    reachable: system.isReachable === 1,
    read_only: system.readOnly === 1,
    active_operation: activeOperation
      ? {
          type: activeOperation.type,
          started_at: activeOperation.startedAt,
          ...(activeOperation.packageName && device.publishPackages === 1 ? { package_name: activeOperation.packageName } : {}),
        }
      : null,
    system: {
      id: system.id,
      name: system.name,
      ...(device.publishConnectionDetails === 1
        ? {
            hostname: system.hostname,
            port: system.port,
            username: system.username,
            proxy_jump_system_id: system.proxyJumpSystemId,
            hostname_remote: system.hostnameRemote,
            boot_id: system.bootId,
            pkg_manager_configs: parsePackageManagerConfigs(system.pkgManagerConfigs),
          }
        : {}),
      pkg_manager: pkgManager,
      detected_pkg_managers: parseJsonStringArray(detectedPkgManagers),
      disabled_pkg_managers: parseJsonStringArray(system.disabledPkgManagers),
      os_name: system.osName,
      os_version: system.osVersion,
      kernel: system.kernel,
      uptime: system.uptime,
      arch: system.arch,
      cpu_cores: system.cpuCores,
      memory: system.memory,
      disk: system.disk,
      exclude_from_upgrade_all: system.excludeFromUpgradeAll === 1,
      read_only: system.readOnly === 1,
      hidden: system.hidden === 1,
      needs_reboot: system.needsReboot === 1,
      is_reachable: system.isReachable === 1,
      last_seen_at: system.lastSeenAt,
      system_info_updated_at: system.systemInfoUpdatedAt,
      created_at: system.createdAt,
      updated_at: system.updatedAt,
    },
    ...(device.publishPackages === 1
      ? {
          packages: updates
            .slice()
            .sort((left, right) => left.packageName.localeCompare(right.packageName))
            .map((entry) => ({
              pkg_manager: entry.pkgManager,
              package_name: entry.packageName,
              current_version: entry.currentVersion,
              new_version: entry.newVersion,
              current_version_label: entry.currentVersionLabel,
              new_version_label: entry.newVersionLabel,
              architecture: entry.architecture,
              repository: entry.repository,
              is_security: entry.isSecurity === 1,
              is_kept_back: entry.isKeptBack === 1,
              cached_at: entry.cachedAt,
            })),
        }
      : {}),
  };
}

function describeInstallResult(result: InstallResult | undefined): string {
  if (result?.status !== "failed" && result?.status !== "rejected") return "";
  return `${result.message ?? "The last installation failed. See the dashboard for details."} `;
}

function buildSystemEntity(
  context: EntityContext,
  system: SystemRow,
  updates: UpdateRow[],
  lastCheck: LastCheckSummary | undefined,
): Entity {
  const { device } = context;
  const installResult = context.getInstallResult(system.id);
  const packageNames = device.publishPackages === 1
    ? updates.map((entry) => entry.packageName).sort((left, right) => left.localeCompare(right)).slice(0, 3)
    : [];
  const summary = buildSystemReleaseSummary(
    system.id,
    updates.length,
    updates.filter((entry) => entry.isSecurity === 1).length,
    updates.filter((entry) => entry.isKeptBack === 1).length,
    packageNames,
    lastCheck,
  );

  return buildEntity(context, `system_${system.id}`, {
    systemId: system.id,
    name: `${system.name} Package updates`,
    state: {
      installed_version: "current",
      latest_version: buildSyntheticUpdateFingerprintVersion(updates),
      title: "Package updates",
      // Once everything is installed, it does not matter any more that an attempt failed before.
      release_summary: `${updates.length > 0 ? describeInstallResult(installResult) : ""}${summary}`
        .slice(0, MAX_RELEASE_SUMMARY_LENGTH),
      in_progress: isMutatingOperation(getActiveOperation(system.id)?.type),
    },
    attributes: {
      ...buildSystemAttributes(device, system, updates, lastCheck),
      last_install: installResult ?? null,
    },
    available: system.isReachable === 1,
    // Without it, Home Assistant shows no install button.
    commandTopic: device.commandsEnabled === 1 && system.readOnly !== 1 ? getCommandTopic(device, system.id) : null,
  });
}

/** Everything that is published for a device. */
export async function buildEntities(context: EntityContext): Promise<Entity[]> {
  const { device } = context;
  const appStatus = device.publishApp === 1 ? await getAppUpdateStatus() : null;
  const systemIds = getDeviceSystemIds(device);
  const published = systemService
    .listVisibleSystems()
    .filter((system) => systemIds === null || systemIds.includes(system.id));
  const lastChecks = getLatestCompletedChecks(published.map((system) => system.id));
  return [
    ...(appStatus ? [buildAppEntity(context, appStatus)] : []),
    ...published.map((system) => buildSystemEntity(
      context, system, hiddenUpdateService.getVisibleCachedUpdates(system.id), lastChecks.get(system.id),
    )),
  ];
}
