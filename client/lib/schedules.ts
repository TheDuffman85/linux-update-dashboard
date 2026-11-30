import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";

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
}

export interface UpdateScheduleConfig {
  cron: string;
}

export interface AutoremoveScheduleConfig {
  cron: string;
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
