import { Link } from "react-router";
import { useI18n } from "../lib/i18n";
import { useMqttSettings } from "../lib/mqtt";

const inputClass =
  "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
const labelClass =
  "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";

export interface MqttTopic {
  topic: string;
  retainEvents: boolean;
}

/** Picks the topic a notification goes to, on the broker from Settings. */
export function MqttTopicField({ value, onChange }: { value: MqttTopic; onChange: (value: MqttTopic) => void }) {
  const { t } = useI18n();
  const { data: settings } = useMqttSettings();
  const settingsLink = (
    <Link to="/settings?tab=integrations" className="underline underline-offset-2 hover:opacity-80">
      {t("components.telegram.chat.openSettings")}
    </Link>
  );

  return (
    <div className="space-y-4">
      {settings && !settings.connection?.enabled && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          {t(settings.connection ? "components.mqtt.turnedOff" : "components.mqtt.noBroker")} {settingsLink}
        </p>
      )}
      <div>
        <label htmlFor="mqtt-topic" className={labelClass}>{t("pages.notifications.eventTopic")}</label>
        <input
          id="mqtt-topic"
          value={value.topic}
          onChange={(e) => onChange({ ...value, topic: e.target.value })}
          className={inputClass}
          placeholder="ludash/events"
        />
      </div>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={value.retainEvents}
          onChange={(e) => onChange({ ...value, retainEvents: e.target.checked })}
        />
        <span className="text-sm">{t("pages.notifications.retainEventPayloads")}</span>
      </label>
      {settings?.connection?.enabled && (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {t("components.mqtt.homeAssistantHint")} {settingsLink}
        </p>
      )}
    </div>
  );
}
