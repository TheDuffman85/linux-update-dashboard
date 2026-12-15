import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";

export type NotificationConfig = Record<string, unknown>;
export type EmailTlsMode = "plain" | "starttls" | "tls";

export function readEmailTlsMode(config: NotificationConfig): EmailTlsMode {
  if (config.smtpTlsMode === "plain" || config.smtpTlsMode === "starttls" || config.smtpTlsMode === "tls") {
    return config.smtpTlsMode;
  }

  if (config.smtpSecure === "false") {
    return "plain";
  }

  if (config.smtpSecure === "true") {
    return config.smtpPort === "465" ? "tls" : "starttls";
  }

  return "starttls";
}

export function readEmailAllowInsecureTls(config: NotificationConfig): boolean {
  return config.allowInsecureTls === "true";
}

export interface WebhookField {
  name: string;
  value: string;
  sensitive: boolean;
}

export type WebhookAuthConfig =
  | { mode: "none" }
  | { mode: "bearer"; token: string }
  | { mode: "basic"; username: string; password: string };

export type WebhookBodyConfig =
  | { mode: "text" | "json"; template: string }
  | { mode: "form"; fields: WebhookField[] };

export interface WebhookConfig extends NotificationConfig {
  preset: "custom" | "discord";
  method: "POST" | "PUT" | "PATCH";
  url: string;
  query: Array<{ name: string; value: string }>;
  headers: WebhookField[];
  auth: WebhookAuthConfig;
  body: WebhookBodyConfig;
  timeoutMs: number;
  retryAttempts: number;
  retryDelayMs: number;
  allowInsecureTls: boolean;
}

export interface TelegramConfig extends NotificationConfig {
  telegramBotToken?: string;
  botUsername?: string;
  chatId?: string;
  chatDisplayName?: string;
  chatBoundAt?: string;
  chatBindingStatus?: "unbound" | "pending" | "bound";
  commandsEnabled?: boolean;
  commandApiTokenEncrypted?: string;
  commandApiTokenId?: number;
  commandTokenStatus?: "not-required" | "pending" | "missing" | "expired" | "active";
  commandTokenName?: string;
  commandTokenCreatedAt?: string;
  commandTokenLastUsedAt?: string;
  commandTokenExpiresAt?: string;
  /** What Telegram last answered for the saved bot token. Missing until it was checked. */
  botStatus?: "ok" | "invalid-token" | "conflict" | "unreachable";
}

export interface MqttConfig extends NotificationConfig {
  brokerUrl: string;
  username?: string;
  password?: string;
  clientId?: string;
  keepaliveSeconds: number;
  connectTimeoutMs: number;
  qos: 0 | 1;
  publishEvents: boolean;
  topic: string;
  retainEvents: boolean;
  homeAssistantEnabled: boolean;
  deviceName: string;
  discoveryPrefix: string;
  baseTopic: string;
  publishAppEntity: boolean;
  commandsEnabled: boolean;
  payloadInstall: string;
}

export interface NotificationChannel {
  id: number;
  name: string;
  type: string;
  enabled: boolean;
  notifyOn: string[];
  systemIds: number[] | null;
  config: NotificationConfig;
  schedule: string | null;
  scheduleId: number | null;
  scheduleName: string | null;
  scheduleIds: number[];
  scheduleNames: string[];
  schedules: Array<{
    id: number;
    name: string;
    cron: string;
    enabled: boolean;
  }>;
  lastSentAt: string | null;
  lastAppVersionNotified?: string | null;
  lastDeliveryStatus?: string | null;
  lastDeliveryAt?: string | null;
  lastDeliveryCode?: number | null;
  lastDeliveryMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TelegramIssue = "missingToken" | "invalidToken" | "conflict" | "unreachable" | "notLinked";

/** The first thing to fix before an enabled Telegram channel can deliver. */
export function getTelegramIssue(
  channel: Pick<NotificationChannel, "type" | "enabled" | "config">,
): TelegramIssue | null {
  if (channel.type !== "telegram" || !channel.enabled) return null;
  const config = channel.config as TelegramConfig;
  if (!config.telegramBotToken) return "missingToken";
  if (config.botStatus === "invalid-token") return "invalidToken";
  if (config.botStatus === "conflict") return "conflict";
  if (config.botStatus === "unreachable") return "unreachable";
  return config.chatId ? null : "notLinked";
}

/**
 * A bot can fail, recover, or get its chat linked without any action on the page,
 * so enabled Telegram channels are always refreshed, and faster while one needs fixing.
 */
export function getNotificationsRefetchInterval(
  channels: Array<Pick<NotificationChannel, "type" | "enabled" | "config">> | undefined,
): number | false {
  const telegram = channels?.filter((channel) => channel.type === "telegram" && channel.enabled) ?? [];
  if (telegram.length === 0) return false;
  return telegram.some((channel) => getTelegramIssue(channel) !== null) ? 10_000 : 30_000;
}

export function useNotifications() {
  return useQuery({
    queryKey: ["notifications"],
    queryFn: () =>
      apiFetch<{ notifications: NotificationChannel[] }>("/notifications").then(
        (r) => r.notifications
      ),
    refetchInterval: (query) => getNotificationsRefetchInterval(query.state.data),
  });
}

export function useCreateNotification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      name: string;
      type: string;
      enabled?: boolean;
      notifyOn?: string[];
      systemIds?: number[] | null;
      config: NotificationConfig;
      schedule?: string | null;
      scheduleId?: number | null;
      scheduleIds?: number[];
      sourceNotificationId?: number;
    }) =>
      apiFetch<{ id: number }>("/notifications", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["notifications"] });
      qc.invalidateQueries({ queryKey: ["schedules"] });
    },
  });
}

export function useUpdateNotification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...data
    }: {
      id: number;
      name?: string;
      type?: string;
      enabled?: boolean;
      notifyOn?: string[];
      systemIds?: number[] | null;
      config?: NotificationConfig;
      schedule?: string | null;
      scheduleId?: number | null;
      scheduleIds?: number[];
    }) =>
      apiFetch(`/notifications/${id}`, {
        method: "PUT",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["notifications"] });
      qc.invalidateQueries({ queryKey: ["schedules"] });
    },
  });
}

export function useReorderNotifications() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (notificationIds: number[]) =>
      apiFetch("/notifications/reorder", {
        method: "PUT",
        body: JSON.stringify({ notificationIds }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["notifications"] });
      qc.invalidateQueries({ queryKey: ["schedules"] });
    },
  });
}

export function useDeleteNotification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/notifications/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["notifications"] });
      qc.invalidateQueries({ queryKey: ["schedules"] });
    },
  });
}

export function useResetNotificationUpdateDedupe() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ ok: true }>(`/notifications/${id}/reset-update-dedupe`, {
        method: "POST",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export function useTestNotification() {
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ success: boolean; error?: string }>(
        `/notifications/${id}/test`,
        { method: "POST" }
      ),
  });
}

export function useTestNotificationConfig() {
  return useMutation({
    mutationFn: (data: {
      type: string;
      config: NotificationConfig;
      name?: string;
      existingId?: number;
    }) =>
      apiFetch<{ success: boolean; error?: string }>(
        `/notifications/test`,
        { method: "POST", body: JSON.stringify(data) }
      ),
  });
}

export function useCreateTelegramLink() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ url: string; expiresAt: string }>(`/notifications/${id}/telegram/link`, {
        method: "POST",
      }),
    // A failed attempt can reveal that the bot token is invalid.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export function useUnlinkTelegramChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ status: string }>(`/notifications/${id}/telegram/unlink`, {
        method: "POST",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export function useReissueTelegramCommandToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ status: string }>(`/notifications/${id}/telegram/reissue-command-token`, {
        method: "POST",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}
