import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import type { HomeAssistantSetup, MqttConnectionInput, MqttPublishing, MqttSettings } from "../../shared/mqtt";

const SETTINGS_KEY = ["mqtt-settings"];

export function useMqttSettings() {
  return useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () => apiFetch<MqttSettings>("/mqtt"),
    // A broker can go away and come back without anybody doing something here.
    refetchInterval: (query) => {
      const settings = query.state.data;
      if (!settings?.connection?.enabled || !settings.publishing?.enabled) return false;
      return settings.connection.status === "connected" ? 30_000 : 5_000;
    },
  });
}

function useMqttChange<T>(mutationFn: (params: T) => Promise<MqttSettings>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (settings) => qc.setQueryData(SETTINGS_KEY, settings),
  });
}

interface MqttSettingsInput {
  connection: MqttConnectionInput;
  /** Left out to keep these settings as they are. */
  publishing?: MqttPublishing;
  homeAssistant?: HomeAssistantSetup;
}

export function useSaveMqttSettings() {
  return useMqttChange((input: MqttSettingsInput) =>
    apiFetch<MqttSettings>("/mqtt", { method: "PUT", body: JSON.stringify(input) }),
  );
}

/** Turns MQTT on or off without changing its settings. */
export function useToggleMqtt() {
  return useMqttChange((enabled: boolean) =>
    apiFetch<MqttSettings>("/mqtt", { method: "PATCH", body: JSON.stringify({ enabled }) }),
  );
}

export function useRemoveMqttConnection() {
  return useMqttChange((_: void) => apiFetch<MqttSettings>("/mqtt", { method: "DELETE" }));
}

export function useTestMqttConnection() {
  return useMutation({
    mutationFn: (input: MqttConnectionInput) =>
      apiFetch<{ success: boolean; error?: string }>("/mqtt/test", { method: "POST", body: JSON.stringify(input) }),
  });
}
