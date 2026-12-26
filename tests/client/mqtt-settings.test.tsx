import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { ReactNode } from "react";
import type { HomeAssistantSetup, MqttConnection, MqttSettings } from "../../shared/mqtt";

const { state, mutation } = vi.hoisted(() => ({
  state: { settings: undefined as unknown },
  mutation: () => ({ isPending: false, mutate: vi.fn() }),
}));

vi.mock("../../client/lib/mqtt", () => ({
  useMqttSettings: () => ({ data: state.settings }),
  useSaveMqttSettings: mutation,
  useRemoveMqttConnection: mutation,
  useToggleMqtt: mutation,
  useTestMqttConnection: mutation,
}));
vi.mock("../../client/lib/systems", () => ({ useVisibleSystems: () => ({ data: [{ id: 1, name: "web", hostname: "web.lan" }] }) }));
vi.mock("../../client/context/ToastContext", () => ({ useToast: () => ({ addToast: vi.fn() }) }));
vi.mock("../../client/lib/branding", () => ({ useBranding: () => ({ appName: "Patch Center" }) }));

import { MqttIntegrationSettings } from "../../client/components/MqttIntegrationSettings";
import { restoreHiddenFields } from "../../client/lib/mqtt-form";
import { MqttTopicField } from "../../client/components/MqttTopicField";

const render = (node: ReactNode) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);

const CONNECTION: MqttConnection = {
  enabled: true,
  url: "mqtt://broker.lan:1883",
  username: "ops",
  passwordStored: true,
  clientId: "",
  keepaliveSeconds: 60,
  connectTimeoutMs: 10_000,
  qos: 1,
  status: "connected",
  error: null,
};
const PUBLISHING = {
  enabled: true,
  baseTopic: "ludash",
  publishApp: true,
  systemIds: [1],
  publishPackages: true,
  publishConnectionDetails: false,
  commandsEnabled: false,
  payloadInstall: "install",
  commandTopic: "ludash/channels/1/system_<ID>/command",
};
const HOME_ASSISTANT: HomeAssistantSetup = { enabled: true, name: "Servers", discoveryPrefix: "homeassistant" };
const SETTINGS: MqttSettings = { connection: CONNECTION, publishing: PUBLISHING, homeAssistant: HOME_ASSISTANT };

beforeEach(() => {
  state.settings = SETTINGS;
});

describe("MQTT settings", () => {
  test("are only a switch that is off until there is a connection", () => {
    state.settings = { connection: null, publishing: null, homeAssistant: null };
    const html = render(<MqttIntegrationSettings />);
    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="MQTT"/);
    expect(html).not.toContain('id="mqtt-url"');
    // There is nothing to keep yet.
    expect(html).not.toContain("The settings are kept.");
  });

  test("show the switch, and keep everything when it is off", () => {
    expect(render(<MqttIntegrationSettings />)).toMatch(/role="switch" aria-checked="true" aria-label="MQTT"/);
    state.settings = { ...SETTINGS, connection: { ...CONNECTION, enabled: false, status: "idle" } };
    const html = render(<MqttIntegrationSettings />);
    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="MQTT"/);
    expect(html).toContain("The settings are kept.");
    expect(html).toContain('value="mqtt://broker.lan:1883"');
    expect(html).toContain('value="Servers"');
  });

  test("show the connection, but not the password", () => {
    const html = render(<MqttIntegrationSettings />);
    expect(html).toContain('value="mqtt://broker.lan:1883"');
    expect(html).toContain('value="ops"');
    expect(html).toContain('placeholder="(unchanged)"');
    expect(html).toContain("Connected");
    expect(html).toContain("Remove connection");
  });

  test("say what is wrong", () => {
    state.settings = { ...SETTINGS, connection: { ...CONNECTION, status: "disconnected", error: "Not authorized" } };
    const html = render(<MqttIntegrationSettings />);
    expect(html).toContain("Not connected");
    expect(html).toContain("Not authorized");
  });

  test("show what is published", () => {
    const html = render(<MqttIntegrationSettings />);
    expect(html).toContain('value="Servers"');
    expect(html).toContain("Include updates of Patch Center");
    expect(html).toContain("web.lan");
    // Publishing, one system, packages, dashboard updates and Home Assistant.
    expect(html.match(/checked=""/g)).toHaveLength(5);
    expect(html).not.toContain("Anyone who can publish");
  });

  test("hide what does not matter while nothing is published", () => {
    state.settings = {
      ...SETTINGS,
      publishing: { ...PUBLISHING, enabled: false, commandsEnabled: true },
      homeAssistant: { ...HOME_ASSISTANT, enabled: false },
    };
    const html = render(<MqttIntegrationSettings />);
    // Publishing and Home Assistant, which cannot be turned on without it.
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html.match(/type="checkbox"[^>]*disabled=""/g)).toHaveLength(1);
    expect(html).toContain("Turn on “Publish systems” first.");
    expect(html).not.toContain('id="ha-name"');
    expect(html).not.toContain("Anyone who can publish");
  });

  test("allow installing updates without Home Assistant, and warn about who can do it", () => {
    state.settings = {
      ...SETTINGS,
      publishing: { ...PUBLISHING, commandsEnabled: true },
      homeAssistant: { ...HOME_ASSISTANT, enabled: false },
    };
    const html = render(<MqttIntegrationSettings />);
    expect(html).toContain("Anyone who can publish to this MQTT broker can then install updates.");
    expect(html).toContain("ludash/channels/1/system_&lt;ID&gt;/command");
    expect(html).toContain('id="mqtt-payload"');
    expect(html).not.toContain('id="ha-name"');
    expect(html).not.toMatch(/type="checkbox"[^>]*disabled=""/);
    // There is one list of systems.
    expect(html.match(/web\.lan/g)).toHaveLength(1);
  });
});

describe("saving MQTT settings", () => {
  const stored = { publishing: { ...PUBLISHING, commandsEnabled: true }, homeAssistant: HOME_ASSISTANT };
  const edited = {
    publishing: { ...stored.publishing, baseTopic: "", payloadInstall: "", publishApp: false },
    homeAssistant: { ...HOME_ASSISTANT, name: "", discoveryPrefix: "" },
  };

  test("keeps every field that is shown, so that mistakes are reported", () => {
    expect(restoreHiddenFields(edited, stored)).toEqual(edited);
  });

  test("restores the fields of Home Assistant when it is turned off", () => {
    const homeAssistant = { ...edited.homeAssistant, enabled: false };
    expect(restoreHiddenFields({ ...edited, homeAssistant }, stored))
      .toEqual({ publishing: edited.publishing, homeAssistant: { ...HOME_ASSISTANT, enabled: false } });
  });

  test("restores the install command when commands are turned off", () => {
    const publishing = { ...edited.publishing, commandsEnabled: false };
    expect(restoreHiddenFields({ ...edited, publishing }, stored).publishing)
      .toEqual({ ...publishing, payloadInstall: "install" });
  });

  test("restores all text fields when nothing is published, even if commands are still allowed", () => {
    const publishing = { ...edited.publishing, enabled: false };
    expect(restoreHiddenFields({ ...edited, publishing }, stored).publishing)
      .toEqual({ ...publishing, baseTopic: "ludash", payloadInstall: "install" });
  });
});

describe("MQTT notifications", () => {
  const field = () =>
    render(<MqttTopicField value={{ topic: "ludash/events", retainEvents: false }} onChange={() => {}} />);

  test("only have a topic", () => {
    expect(field()).toContain('value="ludash/events"');
    expect(field()).not.toContain("<select");
    expect(field()).toContain('href="/settings?tab=integrations"');
    expect(field()).not.toContain("No MQTT broker is set up yet.");
  });

  test("lead to Settings when MQTT is turned off", () => {
    state.settings = { ...SETTINGS, connection: { ...CONNECTION, enabled: false } };
    expect(field()).toContain("MQTT is turned off.");
    expect(field()).toContain('href="/settings?tab=integrations"');
  });

  test("lead to Settings when there is no connection", () => {
    state.settings = { connection: null, publishing: null, homeAssistant: null };
    expect(field()).toContain("No MQTT broker is set up yet.");
    expect(field()).toContain('href="/settings?tab=integrations"');
  });
});
