export type ContainerEngine = "docker" | "podman";

export interface ContainerDetectionWarning {
  engine: ContainerEngine;
  reason: "permission_denied" | "unavailable";
}

export interface ContainerConfig {
  watchtowerEnabled?: boolean;
}

export function isContainerEngine(value: unknown): value is ContainerEngine {
  return value === "docker" || value === "podman";
}

export function containerConfig(value: unknown): ContainerConfig {
  const { watchtowerEnabled } = (value ?? {}) as ContainerConfig;
  return typeof watchtowerEnabled === "boolean" ? { watchtowerEnabled } : {};
}
