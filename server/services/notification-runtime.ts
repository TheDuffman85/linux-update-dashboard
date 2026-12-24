import * as mqttRuntime from "./mqtt/runtime";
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

/** Takes the types a notification had and has now, before and after it was added, changed or deleted. */
export function notificationChanged(...types: Array<string | undefined>): void {
  if (types.includes("telegram")) telegramBot.requestSync();
}

/** Tells integrations that a system or its updates changed. */
export async function syncSystemState(_systemId?: number): Promise<void> {
  await mqttRuntime.syncSystemState();
}

/** Tells integrations that the version of the dashboard, or the one available, changed. */
export async function syncAppUpdateState(): Promise<void> {
  await mqttRuntime.syncSystemState();
}

/** Pushes a changed branding logo to integrations that mirror it. */
export async function syncBranding(): Promise<void> {
  await Promise.all([
    telegramBot.syncBrandingProfilePhotos(),
    mqttRuntime.syncSystemState(),
  ]);
}
