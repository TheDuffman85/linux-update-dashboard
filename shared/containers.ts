export type ContainerEngine = "docker" | "podman";

export interface ContainerDetectionWarning {
  engine: ContainerEngine;
  reason: "permission_denied" | "unavailable";
}

export interface ContainerConfig {
  watchtowerEnabled?: boolean;
  /** Days since an image was built before its update is offered. Unset for no minimum. */
  watchtowerMinImageAgeDays?: number;
}

export const MAX_IMAGE_AGE_DAYS = 3650;

/** Whole days. 0 means no minimum. */
export function isImageAgeDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_IMAGE_AGE_DAYS;
}

export function isContainerEngine(value: unknown): value is ContainerEngine {
  return value === "docker" || value === "podman";
}

export function containerConfig(value: unknown): ContainerConfig {
  const { watchtowerEnabled, watchtowerMinImageAgeDays } = (value ?? {}) as ContainerConfig;
  return {
    ...(typeof watchtowerEnabled === "boolean" ? { watchtowerEnabled } : {}),
    ...(isImageAgeDays(watchtowerMinImageAgeDays) && watchtowerMinImageAgeDays > 0 ? { watchtowerMinImageAgeDays } : {}),
  };
}
