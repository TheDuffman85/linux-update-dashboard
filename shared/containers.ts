export type ContainerEngine = "docker" | "podman";

export interface ContainerDetectionWarning {
  engine: ContainerEngine;
  reason: "permission_denied" | "unavailable";
}

export interface ContainerConfig {
  watchtowerEnabled?: boolean;
  /** Also check and upgrade created and exited containers. They stay stopped. */
  watchtowerIncludeStopped?: boolean;
  /** Hours since an image was built before its update is offered. Unset for no minimum. */
  watchtowerMinImageAgeHours?: number;
}

export const MAX_IMAGE_AGE_HOURS = 3650 * 24;

/** Whole hours. 0 means no minimum. */
export function isImageAgeHours(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_IMAGE_AGE_HOURS;
}

export function isContainerEngine(value: unknown): value is ContainerEngine {
  return value === "docker" || value === "podman";
}

// Custom secret keys cannot contain a colon. Keep registry assignments in
// the same credential reference map without colliding with those keys.
export const REGISTRY_PREFIX = "registry:";

export function isRegistryHost(host: string): boolean {
  const [name, port, ...extra] = host.split(":");
  return extra.length === 0 && name.length <= 253
    && name.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && (port === undefined || (/^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535));
}

export function isRegistryRef(manager: string, key: string): boolean {
  return isContainerEngine(manager) && key.startsWith(REGISTRY_PREFIX)
    && isRegistryHost(key.slice(REGISTRY_PREFIX.length));
}

/** Docker Hub checks the account name, so a token alone cannot sign in there. */
export function registryNeedsUsername(host: string): boolean {
  return /(^|\.)docker\.io(:|$)/.test(host);
}

export function containerConfig(value: unknown): ContainerConfig {
  const { watchtowerEnabled, watchtowerIncludeStopped, watchtowerMinImageAgeHours, watchtowerMinImageAgeDays } =
    (value ?? {}) as ContainerConfig & { watchtowerMinImageAgeDays?: unknown };
  // The first dev builds with this setting stored whole days.
  const minAge = watchtowerMinImageAgeHours === undefined && Number.isInteger(watchtowerMinImageAgeDays)
    ? Number(watchtowerMinImageAgeDays) * 24
    : watchtowerMinImageAgeHours;
  return {
    ...(typeof watchtowerEnabled === "boolean" ? { watchtowerEnabled } : {}),
    ...(typeof watchtowerIncludeStopped === "boolean" ? { watchtowerIncludeStopped } : {}),
    ...(isImageAgeHours(minAge) && minAge > 0 ? { watchtowerMinImageAgeHours: minAge } : {}),
  };
}
