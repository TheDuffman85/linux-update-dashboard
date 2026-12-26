import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import type { System } from "./systems";
import { getActiveManagers } from "./upgrade-mode";

export type ScheduleType =
  | "refresh"
  | "update"
  | "autoremove"
  | "reboot"
  | "custom_action"
  | "notification_digest";
export type ScheduleRunStatus = "success" | "warning" | "failed";

export interface RefreshScheduleConfig {
  cron: string;
  cacheDurationHours: number;
  /** Checks only the updates of these managers. Left out for all of them. */
  pkgManagers?: string[];
}

export interface UpdateScheduleConfig {
  cron: string;
  /** Upgrades only the packages of these managers. Left out for all of them. */
  pkgManagers?: string[];
}

export interface AutoremoveScheduleConfig {
  cron: string;
  /** Removes only unused packages of these managers. Left out for all of them. */
  pkgManagers?: string[];
}

export interface RebootScheduleConfig {
  cron: string;
  onlyIfRequired: boolean;
}

export interface CustomActionScheduleConfig {
  cron: string;
  /** The custom action script, as `custom:<id>`. */
  scriptId: string;
}

export interface NotificationScheduleConfig {
  cron: string;
  notificationIds: number[];
}

export type ScheduleConfig =
  | RefreshScheduleConfig
  | UpdateScheduleConfig
  | AutoremoveScheduleConfig
  | RebootScheduleConfig
  | CustomActionScheduleConfig
  | NotificationScheduleConfig;

export interface Schedule {
  id: number;
  name: string;
  type: ScheduleType;
  enabled: boolean;
  systemIds: number[] | null;
  config: ScheduleConfig;
  /** The stored configuration is damaged, and `config` holds stand-in values. */
  configUnreadable: boolean;
  lastStartedAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: ScheduleRunStatus | string | null;
  lastRunMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export function isRefreshConfig(config: ScheduleConfig): config is RefreshScheduleConfig {
  return "cron" in config && "cacheDurationHours" in config;
}

export function isUpdateConfig(config: ScheduleConfig): config is UpdateScheduleConfig {
  return "cron" in config &&
    !("cacheDurationHours" in config) &&
    !("notificationIds" in config) &&
    !("scriptId" in config);
}

export function isAutoremoveConfig(config: ScheduleConfig): config is AutoremoveScheduleConfig {
  return isUpdateConfig(config);
}

export function isRebootConfig(config: ScheduleConfig): config is RebootScheduleConfig {
  return isUpdateConfig(config) && "onlyIfRequired" in config;
}

export function isCustomActionScheduleConfig(
  config: ScheduleConfig,
): config is CustomActionScheduleConfig {
  return "cron" in config && "scriptId" in config;
}

export function isNotificationScheduleConfig(
  config: ScheduleConfig,
): config is NotificationScheduleConfig {
  return "cron" in config && "notificationIds" in config;
}

/** The schedule types that can be limited to some package managers. */
export type ManagerScheduleType = "refresh" | "update" | "autoremove";

export function isManagerScheduleType(type: ScheduleType): type is ManagerScheduleType {
  return type === "refresh" || type === "update" || type === "autoremove";
}

/**
 * The package managers a schedule can be limited to: the active ones of the systems in its
 * scope, for Autoremove only those that support it, and any other in `chosen`, as those still
 * apply once a system has them again.
 */
export function getSelectableManagers(
  type: ManagerScheduleType,
  systems: Pick<System, "id" | "pkgManager" | "detectedPkgManagers" | "disabledPkgManagers" | "autoremoveSupport">[],
  systemIds: number[] | null,
  chosen: readonly string[],
): string[] {
  const inScope = systemIds === null ? systems : systems.filter((system) => systemIds.includes(system.id));
  const available = inScope.flatMap((system) =>
    type === "autoremove" ? system.autoremoveSupport?.supportedManagers ?? [] : getActiveManagers(system));
  return [...new Set([...available, ...chosen])].toSorted();
}

export function useSchedules() {
  return useQuery({
    queryKey: ["schedules"],
    queryFn: () =>
      apiFetch<{ schedules: Schedule[] }>("/schedules").then((r) => r.schedules),
  });
}

export function useCreateSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      name: string;
      type: ScheduleType;
      enabled?: boolean;
      systemIds?: number[] | null;
      config: ScheduleConfig;
    }) =>
      apiFetch<{ id: number }>("/schedules", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["schedules"] });
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export function useUpdateSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...data
    }: {
      id: number;
      name?: string;
      type?: ScheduleType;
      enabled?: boolean;
      systemIds?: number[] | null;
      config?: ScheduleConfig;
    }) =>
      apiFetch(`/schedules/${id}`, {
        method: "PUT",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["schedules"] });
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export function useReorderSchedules() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (scheduleIds: number[]) =>
      apiFetch("/schedules/reorder", {
        method: "PUT",
        body: JSON.stringify({ scheduleIds }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["schedules"] });
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export function useDeleteSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/schedules/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["schedules"] });
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}
