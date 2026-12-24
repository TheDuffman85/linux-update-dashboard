import * as mqttRuntime from "./mqtt-runtime";
import * as telegramBot from "./telegram/bot";
import { registerNotificationRuntimeHandlers } from "./notification-runtime-events";

export async function start(): Promise<void> {
  registerNotificationRuntimeHandlers({
    syncSystemState,
    syncAppUpdateState,
  });

  await Promise.all([
    mqttRuntime.start(),
    telegramBot.start(),
  ]);
}

export async function stop(): Promise<void> {
  registerNotificationRuntimeHandlers({});
  await Promise.all([
    mqttRuntime.stop(),
    Promise.resolve().then(() => telegramBot.stop()),
  ]);
}

export async function reconcileNotificationChange(
  previousRow: Parameters<typeof mqttRuntime.reconcileNotificationChange>[0],
  currentRow: Parameters<typeof mqttRuntime.reconcileNotificationChange>[1],
): Promise<void> {
  if (previousRow?.type === "telegram" || currentRow?.type === "telegram") telegramBot.requestSync();
  await mqttRuntime.reconcileNotificationChange(previousRow, currentRow);
}

export async function syncSystemState(systemId?: number): Promise<void> {
  await mqttRuntime.syncSystemState(systemId);
}

export async function syncAppUpdateState(): Promise<void> {
  await mqttRuntime.syncAppUpdateState();
}

/** Pushes a changed branding logo to integrations that mirror it. */
export async function syncBranding(): Promise<void> {
  await Promise.all([
    telegramBot.syncBrandingProfilePhotos(),
    mqttRuntime.syncAppUpdateState(),
  ]);
}
