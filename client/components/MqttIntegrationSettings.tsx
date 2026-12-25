import { useState, type FormEvent, type InputHTMLAttributes } from "react";
import { Badge } from "./Badge";
import { ConfirmDialog } from "./ConfirmDialog";
import { FeatureToggle } from "./FeatureToggle";
import { IntegrationCard } from "./IntegrationCard";
import { Notice } from "./Notice";
import { SystemScopeField } from "./SystemScopeField";
import { useToast } from "../context/ToastContext";
import { useBranding } from "../lib/branding";
import { useI18n } from "../lib/i18n";
import { restoreHiddenFields } from "../lib/mqtt-form";
import {
  useMqttSettings,
  useRemoveMqttConnection,
  useSaveMqttSettings,
  useTestMqttConnection,
  useToggleMqtt,
} from "../lib/mqtt";
import {
  checkMqttBrokerUrl,
  checkMqttTopic,
  DEFAULT_HOME_ASSISTANT_SETUP,
  DEFAULT_MQTT_CONNECTION,
  DEFAULT_MQTT_PUBLISHING,
  MAX_MQTT_NAME_LENGTH,
  MQTT_CONNECT_TIMEOUT_RANGE,
  MQTT_KEEPALIVE_RANGE,
  type HomeAssistantSetup,
  type MqttConnectionInput,
  type MqttPublishing,
  type MqttSettings,
} from "../../shared/mqtt";

const inputClass =
  "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
const labelClass =
  "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";
const secondaryButtonClass =
  "px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50";

function TextField({ id, label, ...input }: { id: string; label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div>
      <label htmlFor={id} className={labelClass}>{label}</label>
      <input id={id} className={inputClass} {...input} />
    </div>
  );
}

function MqttForm({ connection, publishing: saved, homeAssistant }: MqttSettings) {
  const { t } = useI18n();
  const { appName } = useBranding();
  const { addToast } = useToast();
  const save = useSaveMqttSettings();
  const test = useTestMqttConnection();
  const remove = useRemoveMqttConnection();
  const [removeOpen, setRemoveOpen] = useState(false);
  // Only what was changed here, because the settings are loaded again every few seconds.
  const [connectionChanges, setConnectionChanges] = useState<Partial<MqttConnectionInput>>({});
  const [publishingChanges, setPublishingChanges] = useState<Partial<MqttPublishing>>({});
  const [homeAssistantChanges, setHomeAssistantChanges] = useState<Partial<HomeAssistantSetup>>({});

  const { url, username, clientId, keepaliveSeconds, connectTimeoutMs, qos } = connection ?? DEFAULT_MQTT_CONNECTION;
  const { password = "", ...broker }: MqttConnectionInput = {
    url, username, clientId, keepaliveSeconds, connectTimeoutMs, qos, ...connectionChanges,
  };
  const { commandTopic, ...stored } = saved ?? { ...DEFAULT_MQTT_PUBLISHING, commandTopic: null };
  const publishing: MqttPublishing = { ...stored, ...publishingChanges };
  const storedHa: HomeAssistantSetup = homeAssistant ?? { ...DEFAULT_HOME_ASSISTANT_SETUP, name: appName };
  const ha: HomeAssistantSetup = { ...storedHa, ...homeAssistantChanges };
  const setBroker = (values: Partial<MqttConnectionInput>) => setConnectionChanges((prev) => ({ ...prev, ...values }));
  // Home Assistant shows what is published, so it is never on without that.
  const setPublishing = (values: Partial<MqttPublishing>) => {
    setPublishingChanges((prev) => ({ ...prev, ...values }));
    if (values.enabled === false && ha.enabled) setHomeAssistantChanges((prev) => ({ ...prev, enabled: false }));
  };
  const setHa = (values: Partial<HomeAssistantSetup>) => setHomeAssistantChanges((prev) => ({ ...prev, ...values }));
  const publishingChanged = Object.keys(publishingChanges).length > 0;
  const homeAssistantChanged = Object.keys(homeAssistantChanges).length > 0;
  const changed = publishingChanged || homeAssistantChanged || Object.keys(connectionChanges).length > 0;
  const pending = save.isPending || remove.isPending;

  const forgetChanges = () => {
    setConnectionChanges({});
    setPublishingChanges({});
    setHomeAssistantChanges({});
  };
  const showError = (err: Error) => addToast(err.message, "danger");
  /** The connection to send, or null after saying what is wrong with it. */
  const readConnection = (): MqttConnectionInput | null => {
    const error = checkMqttBrokerUrl(broker.url);
    if (error) {
      addToast(error, "danger");
      return null;
    }
    // An empty field keeps the stored password, unless the login was removed.
    const keepsPassword = !password && !!connection?.passwordStored && !!broker.username.trim();
    return { ...broker, ...(keepsPassword ? {} : { password }) };
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const input = readConnection();
    if (!input) return;
    const values = restoreHiddenFields({ publishing, homeAssistant: ha }, { publishing: stored, homeAssistant: storedHa });
    const topicError =
      checkMqttTopic(values.homeAssistant.discoveryPrefix, t("components.homeAssistant.discoveryPrefix")) ??
      checkMqttTopic(values.publishing.baseTopic, t("components.mqtt.baseTopic"));
    if (topicError) {
      addToast(topicError, "danger");
      return;
    }
    save.mutate({
      connection: input,
      ...(publishingChanged ? { publishing: values.publishing } : {}),
      ...(homeAssistantChanged ? { homeAssistant: values.homeAssistant } : {}),
    }, {
      onSuccess: () => {
        forgetChanges();
        addToast(t("components.mqtt.saved"), "success");
      },
      onError: showError,
    });
  };

  const handleTest = () => {
    const input = readConnection();
    if (!input) return;
    test.mutate(input, {
      onSuccess: (result) =>
        result.success
          ? addToast(t("components.mqtt.testOk"), "success")
          : addToast(t("components.mqtt.testFailed", { error: result.error ?? "" }), "danger"),
      onError: showError,
    });
  };

  return (
    <>
      <form onSubmit={handleSubmit}>
        <fieldset disabled={pending} className="space-y-5 min-w-0">
          {connection?.error && <Notice variant="warning">{connection.error}</Notice>}
          <div className="space-y-4">
            <TextField
              id="mqtt-url"
              label={t("components.mqtt.url")}
              value={broker.url}
              onChange={(e) => setBroker({ url: e.target.value })}
              placeholder="mqtt://broker.example.com:1883"
              required
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <TextField
                id="mqtt-username"
                label={t("common.username")}
                value={broker.username}
                onChange={(e) => setBroker({ username: e.target.value })}
                autoComplete="off"
                placeholder={t("pages.notifications.optional")}
              />
              <TextField
                id="mqtt-password"
                label={t("common.password")}
                type="password"
                value={password}
                onChange={(e) => setBroker({ password: e.target.value })}
                autoComplete="new-password"
                placeholder={connection?.passwordStored ? t("common.unchanged") : t("pages.notifications.optional")}
              />
            </div>
          </div>

          <details className="text-sm">
            <summary className="cursor-pointer select-none">{t("components.mqtt.advanced")}</summary>
            <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <TextField
                id="mqtt-client-id"
                label={t("components.mqtt.clientId")}
                value={broker.clientId}
                onChange={(e) => setBroker({ clientId: e.target.value })}
                placeholder={t("pages.notifications.optional")}
              />
              <div>
                <label htmlFor="mqtt-qos" className={labelClass}>{t("components.mqtt.qos")}</label>
                <select
                  id="mqtt-qos"
                  value={broker.qos}
                  onChange={(e) => setBroker({ qos: e.target.value === "0" ? 0 : 1 })}
                  className={inputClass}
                >
                  <option value={0}>0</option>
                  <option value={1}>1</option>
                </select>
              </div>
              <TextField
                id="mqtt-keepalive"
                label={t("components.mqtt.keepalive")}
                type="number"
                min={MQTT_KEEPALIVE_RANGE[0]}
                max={MQTT_KEEPALIVE_RANGE[1]}
                value={broker.keepaliveSeconds}
                onChange={(e) => setBroker({ keepaliveSeconds: Number(e.target.value) })}
              />
              <TextField
                id="mqtt-timeout"
                label={t("components.mqtt.connectTimeout")}
                type="number"
                min={MQTT_CONNECT_TIMEOUT_RANGE[0]}
                max={MQTT_CONNECT_TIMEOUT_RANGE[1]}
                value={broker.connectTimeoutMs}
                onChange={(e) => setBroker({ connectTimeoutMs: Number(e.target.value) })}
              />
            </div>
          </details>

          <div className="space-y-4 border-t border-border pt-4">
            <FeatureToggle
              checked={publishing.enabled}
              onChange={(enabled) => setPublishing({ enabled })}
              label={t("components.mqtt.publish")}
              description={t("components.mqtt.publishHelp")}
            />
            {publishing.enabled && (
              <div className="space-y-4 pl-6">
                <div>
                  <span className={labelClass}>{t("pages.notifications.systems")}</span>
                  <SystemScopeField value={publishing.systemIds} onChange={(systemIds) => setPublishing({ systemIds })} />
                </div>
                <TextField
                  id="mqtt-base"
                  label={t("components.mqtt.baseTopic")}
                  value={publishing.baseTopic}
                  onChange={(e) => setPublishing({ baseTopic: e.target.value })}
                  required
                />
                <FeatureToggle
                  checked={publishing.publishPackages}
                  onChange={(publishPackages) => setPublishing({ publishPackages })}
                  label={t("components.mqtt.packages")}
                  description={t("components.mqtt.packagesHelp")}
                />
                <FeatureToggle
                  checked={publishing.publishConnectionDetails}
                  onChange={(publishConnectionDetails) => setPublishing({ publishConnectionDetails })}
                  label={t("components.mqtt.connectionDetails")}
                  description={t("components.mqtt.connectionDetailsHelp")}
                />
                <FeatureToggle
                  checked={publishing.publishApp}
                  onChange={(publishApp) => setPublishing({ publishApp })}
                  label={t("components.mqtt.publishApp", { appName })}
                  description={t("components.mqtt.publishAppHelp")}
                />
                <FeatureToggle
                  checked={publishing.commandsEnabled}
                  onChange={(commandsEnabled) => setPublishing({ commandsEnabled })}
                  label={t("components.mqtt.commands")}
                  description={t("components.mqtt.commandsHelp")}
                />
                {publishing.commandsEnabled && (
                  <div className="space-y-4 pl-6">
                    <Notice variant="warning">{t("components.mqtt.risk")}</Notice>
                    <TextField
                      id="mqtt-payload"
                      label={t("components.mqtt.payloadInstall")}
                      value={publishing.payloadInstall}
                      onChange={(e) => setPublishing({ payloadInstall: e.target.value })}
                      required
                    />
                    {/* The topic has an ID that exists only once it is saved. */}
                    {commandTopic && publishingChanges.baseTopic === undefined && (
                      <div>
                        <span className={labelClass}>{t("components.mqtt.commandTopic")}</span>
                        <code className="text-xs break-all">{commandTopic}</code>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-4 border-t border-border pt-4">
            <FeatureToggle
              checked={ha.enabled}
              onChange={(enabled) => setHa({ enabled })}
              disabled={!publishing.enabled}
              label="Home Assistant"
              description={publishing.enabled
                ? t("components.homeAssistant.description")
                : t("components.homeAssistant.needsPublishing", { option: t("components.mqtt.publish") })}
            />
            {ha.enabled && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pl-6">
                <TextField
                  id="ha-name"
                  label={t("components.homeAssistant.name")}
                  value={ha.name}
                  onChange={(e) => setHa({ name: e.target.value })}
                  maxLength={MAX_MQTT_NAME_LENGTH}
                  required
                />
                <TextField
                  id="ha-prefix"
                  label={t("components.homeAssistant.discoveryPrefix")}
                  value={ha.discoveryPrefix}
                  onChange={(e) => setHa({ discoveryPrefix: e.target.value })}
                  required
                />
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={!changed}
              className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
            >
              {save.isPending ? <span className="spinner spinner-sm" /> : t("common.save")}
            </button>
            <button
              type="button"
              disabled={!broker.url.trim() || test.isPending}
              onClick={handleTest}
              className={secondaryButtonClass}
            >
              {test.isPending ? <span className="spinner spinner-sm" /> : t("components.mqtt.test")}
            </button>
            {connection && (
              <button type="button" onClick={() => setRemoveOpen(true)} className={secondaryButtonClass}>
                {t("components.mqtt.remove")}
              </button>
            )}
          </div>
        </fieldset>
      </form>

      <ConfirmDialog
        open={removeOpen}
        onClose={() => setRemoveOpen(false)}
        onConfirm={() =>
          remove.mutate(undefined, {
            onSuccess: () => {
              forgetChanges();
              addToast(t("components.mqtt.saved"), "success");
            },
            onError: showError,
            onSettled: () => setRemoveOpen(false),
          })
        }
        title={t("components.mqtt.remove")}
        message={t("components.mqtt.removeMessage")}
        confirmLabel={t("components.mqtt.remove")}
        danger
        loading={remove.isPending}
      />
    </>
  );
}

/** The MQTT connection of this instance, what it publishes about the systems, and Home Assistant. */
export function MqttIntegrationSettings() {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { data: settings } = useMqttSettings();
  const toggle = useToggleMqtt();
  const connection = settings?.connection;
  const status = connection?.status;

  return (
    <IntegrationCard
      title="MQTT"
      description={t("components.mqtt.description")}
      badge={status && status !== "idle" && (
        <Badge variant={status === "connected" ? "success" : "warning"} small>
          {t(`components.mqtt.${status}`)}
        </Badge>
      )}
      state={settings && { configured: !!connection, enabled: !!connection?.enabled }}
      busy={toggle.isPending}
      onToggle={(enabled) =>
        toggle.mutate(enabled, {
          onSuccess: () => addToast(t("components.mqtt.saved"), "success"),
          onError: (err) => addToast(err.message, "danger"),
        })
      }
    >
      {settings && <MqttForm {...settings} />}
    </IntegrationCard>
  );
}
