import type { HomeAssistantSetup, MqttPublishing } from "../../shared/mqtt";

interface MqttFormValues {
  publishing: MqttPublishing;
  homeAssistant: HomeAssistantSetup;
}

/**
 * The values to save, with the text fields that are hidden as they were in `stored`: nobody could
 * correct what is wrong with them.
 */
export function restoreHiddenFields({ publishing, homeAssistant }: MqttFormValues, stored: MqttFormValues): MqttFormValues {
  return {
    publishing: {
      ...publishing,
      ...(publishing.enabled ? {} : { baseTopic: stored.publishing.baseTopic }),
      ...(publishing.enabled && publishing.commandsEnabled ? {} : { payloadInstall: stored.publishing.payloadInstall }),
    },
    homeAssistant: homeAssistant.enabled ? homeAssistant : { ...stored.homeAssistant, enabled: false },
  };
}
