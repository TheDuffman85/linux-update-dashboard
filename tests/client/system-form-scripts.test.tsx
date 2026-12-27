import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";

const {
  mockUseCreateCredential,
  mockUseCredentials,
  mockUseRevokeHostKey,
  mockUseSystems,
  mockUseTestConnection,
  mockUseScripts,
  mockUseToast,
  mockUseSettings,
} = vi.hoisted(() => ({
  mockUseCreateCredential: vi.fn(),
  mockUseCredentials: vi.fn(),
  mockUseRevokeHostKey: vi.fn(),
  mockUseSystems: vi.fn(),
  mockUseTestConnection: vi.fn(),
  mockUseScripts: vi.fn(),
  mockUseToast: vi.fn(),
  mockUseSettings: vi.fn(),
}));

vi.mock("../../client/lib/credentials", () => ({
  useCreateCredential: mockUseCreateCredential,
  useCredentials: mockUseCredentials,
}));

vi.mock("../../client/lib/systems", () => ({
  useRevokeHostKey: mockUseRevokeHostKey,
  useSystems: mockUseSystems,
  useTestConnection: mockUseTestConnection,
}));

vi.mock("../../client/lib/settings", () => ({
  useSettings: mockUseSettings,
  useSettingsResponse: () => ({ data: { watchtowerImage: "registry.example.com/watchtower:1.2.3" } }),
}));

vi.mock("../../client/lib/scripts", async () => {
  const actual = await vi.importActual<typeof import("../../client/lib/scripts")>(
    "../../client/lib/scripts",
  );
  return {
    ...actual,
    useScripts: mockUseScripts,
  };
});

vi.mock("../../client/lib/custom-links", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/custom-links")>(),
  useCustomLinks: () => ({ data: [], isLoading: false, error: null }),
  useSystemCustomLinkOrder: () => ({ data: undefined, isLoading: false, error: null }),
}));

vi.mock("../../client/context/ToastContext", () => ({
  useToast: mockUseToast,
}));

vi.mock("../../client/components/Modal", () => ({
  Modal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../client/components/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));

vi.mock("../../client/components/credentials/CredentialForm", () => ({
  CredentialForm: () => null,
}));

vi.mock("../../client/components/Badge", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

import { SystemForm } from "../../client/components/systems/SystemForm";
import { ContainerDetectionWarnings } from "../../client/components/systems/ContainerDetectionWarnings";
import type { System } from "../../client/lib/systems";
import { normalizePackageManagerConfigs, normalizePackageManagerSecretRefs, withoutCustomManagerDefaults } from "../../client/lib/package-manager-configs";
import { isInvalidRegistryRow, registryLogins, withRegistryLogins } from "../../client/components/systems/RegistryCredentials";
import { getScriptOverrideChanges } from "../../client/hooks/useScriptOverridesDraft";
import type { ScriptOperation } from "../../client/lib/scripts";
import {
  compareDetectedPackageManagers,
  getChangedPackageManagerFields,
  getDetectionSettings,
  getDetectionToSave,
  managersChangedSinceDetection,
  keepsConnectionAndOptions,
} from "../../client/lib/system-package-managers";

/** The part of the system form's markup in one of its tabs. */
function tabOf(html: string, tab: "connection" | "packageManagers" | "scripts" | "customLinks" | "options"): string {
  const panels = html.split(/(?=<div role="tabpanel")/).slice(1);
  return panels.find((panel) => panel.includes(`-panel-${tab}"`))!;
}

/** The form for editing a system, whose tabs are all in the page. */
function EditSystem({ system }: { system: Partial<System> }) {
  return (
    <SystemForm
      initial={{
        name: "Debian", hostname: "debian.local", port: 22, credentialId: 1, hostKeyVerificationEnabled: false,
        detectedPkgManagers: system.detectedPkgManagers ?? undefined,
        pkgManagersDetectionStale: system.pkgManagersDetectionStale,
        disabledPkgManagers: system.disabledPkgManagers ?? undefined,
        pkgManagerConfigs: system.pkgManagerConfigs,
        pkgManagerSecretRefs: system.pkgManagerSecretRefs,
        autoHideKeptBackUpdates: system.autoHideKeptBackUpdates,
        scriptOverrides: system.scriptOverrides,
      }}
      systemId={1}
      onSubmit={vi.fn()}
      onCancel={vi.fn()}
    />
  );
}

const packageManagersTab = (system: Partial<System>) =>
  tabOf(renderToStaticMarkup(<EditSystem system={system} />), "packageManagers");
const scriptsTab = (system: Partial<System>) =>
  tabOf(renderToStaticMarkup(<EditSystem system={system} />), "scripts");

const customAptOperations: ScriptOperation[] = [
  "detect",
  "check_updates",
  "list_installed_packages",
  "repair_issue",
  "upgrade_all",
  "full_upgrade_all",
  "upgrade_selected",
];

describe("system form", () => {
  beforeEach(() => {
    mockUseSettings.mockReturnValue({ data: {} });
    mockUseCreateCredential.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mockUseCredentials.mockReturnValue({
      data: [
        {
          id: 1,
          name: "SSH credential",
          kind: "usernamePassword",
        },
      ],
    });
    mockUseRevokeHostKey.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mockUseSystems.mockReturnValue({ data: [] });
    mockUseTestConnection.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mockUseToast.mockReturnValue({ addToast: vi.fn() });
    mockUseScripts.mockReturnValue({
      data: {
        packageManagers: [
          {
            id: 1,
            name: "custom-apt",
            label: "Custom APT",
            parserConfig: null,
            configEntries: [],
            builtin: false,
          },
        ],
        scripts: customAptOperations.map((operation) => ({
          id: `custom:${operation}`,
          readonly: false,
          name: `Custom APT ${operation}`,
          description: null,
          type: "package_manager",
          operation,
          pkgManager: "custom-apt",
          steps: [{ label: "Run", command: "apt-get --version" }],
          parserConfig: null,
          systemInfoConfig: null,
          sourceScriptId: `builtin:apt:${operation}`,
        })),
        placeholders: [],
      },
    });
  });

  const managers = (overrides: {
    id?: number;
    pkgManagersDetectionStale?: number;
    detectedPkgManagers?: string[];
    disabledPkgManagers?: string[];
    pkgManagerConfigs?: Record<string, unknown>;
    scriptOverrides?: Record<string, string>;
  } = {}) => ({
    detectedPkgManagers: ["apt"],
    disabledPkgManagers: [],
    pkgManagerConfigs: null,
    pkgManagerSecretRefs: null,
    autoHideKeptBackUpdates: 0,
    scriptOverrides: {},
    ...overrides,
  }) as unknown as System;

  test.each(["docker", "podman"])("explains the opt-in Watchtower checkbox for %s", engine => {
    const form = (config = {}) => packageManagersTab(managers({ detectedPkgManagers: [engine], pkgManagerConfigs: { [engine]: config } }));
    const disabled = form();
    expect(disabled).toContain("Use Watchtower");
    expect(disabled).toContain("Required to check for and install container updates");
    expect(disabled).toContain("update checks and upgrades don’t work");
    expect(disabled).toContain("pulled from its registry");
    expect(disabled).toContain("registry.example.com/watchtower:1.2.3");
    expect(disabled).not.toContain("engine socket");
    expect(disabled).not.toContain("Minimum image age");
    expect(disabled).not.toContain("Include stopped containers");
    expect(disabled).not.toContain("Add registry");
    const enabled = form({ watchtowerEnabled: true });
    expect(enabled).toContain("Add registry");
    expect(enabled).toContain("engine socket");
    expect(enabled).toContain("Minimum image age (hours)");
    expect(enabled).toMatch(/<input[^>]*type="number"[^>]*value=""/);
    expect(form({ watchtowerEnabled: true, watchtowerMinImageAgeHours: 36 })).toMatch(/<input[^>]*type="number"[^>]*value="36"/);
    expect(enabled).toContain("registry.example.com/watchtower:1.2.3");
    expect(enabled).not.toContain("update checks and upgrades don’t work");
    const checked = (html: string) => html.match(/<input[^>]*type="checkbox"[^>]*checked=""/g)?.length ?? 0;
    expect(checked(enabled)).toBe(checked(disabled) + 1);
    expect(enabled).toContain("Include stopped containers");
    expect(checked(form({ watchtowerEnabled: true, watchtowerIncludeStopped: true }))).toBe(checked(enabled) + 1);
  });

  test("shows the additional Watchtower options only with Watchtower, with the default they follow", () => {
    mockUseScripts.mockReturnValue({
      data: {
        packageManagers: [{
          id: -1, name: "docker", label: "Docker", parserConfig: null, builtin: true,
          configEntries: [{ key: "watchtowerArgs", defaultValue: "--cleanup", builtin: true }],
        }],
        scripts: [],
        placeholders: [],
      },
    });
    const form = (config: Record<string, unknown>) =>
      packageManagersTab(managers({ detectedPkgManagers: ["docker"], pkgManagerConfigs: { docker: config } }));
    expect(form({})).not.toContain("Additional Watchtower options");
    const following = form({ watchtowerEnabled: true });
    expect(following.match(/value="--cleanup"/g)).toHaveLength(1);
    expect(following).not.toContain("Reset to default");
    const own = form({ watchtowerEnabled: true, watchtowerArgs: "--scope prod" });
    expect(own).toContain('value="--scope prod"');
    expect(own).toContain("Set for this system. Default: --cleanup");
    expect(own).toContain("Reset to default");
    // Also a value that equals the default, which it keeps when the default changes.
    const same = form({ watchtowerEnabled: true, watchtowerArgs: "--cleanup" });
    expect(same).toContain("Set for this system. Default: --cleanup");
    expect(same).toContain("Reset to default");
  });

  test("edits registry assignments separately from custom secrets", () => {
    const refs = { token: 1, "registry:docker.io": 2 };
    const rows = registryLogins("docker", refs);
    expect(rows).toEqual([{ host: "docker.io", credentialId: 2 }]);
    expect(withRegistryLogins(refs, [])).toEqual({ token: 1 });
    expect(withRegistryLogins(refs, [...rows, ...rows])).toBeNull();
    expect(withRegistryLogins(refs, [{ host: "https://ghcr.io", credentialId: 3 }])).toBeNull();
    const edited = withRegistryLogins(refs, [...rows, { host: "registry.local:5000", credentialId: 3 }])!;
    expect(normalizePackageManagerSecretRefs({ docker: edited })).toEqual({
      docker: { "registry:docker.io": 2, "registry:registry.local:5000": 3 },
    });
  });

  test("points at the registry hosts that cannot be saved", () => {
    const rows = ["ghcr.io", "https://quay.io", "ghcr.io", "", ""].map((host) => ({ host, credentialId: 1 }));
    // An empty one is already asked for as a required field.
    expect(rows.map((_, index) => isInvalidRegistryRow(rows, index))).toEqual([false, true, true, false, false]);
  });

  test("shows assigned registry credentials and filters out SSH keys", () => {
    mockUseCredentials.mockReturnValue({ data: [
      { id: 1, name: "SSH login", kind: "usernamePassword" },
      { id: 2, name: "SSH key", kind: "sshKey" },
      { id: 3, name: "Secret value", kind: "secret" },
      { id: 4, name: "Robot token", kind: "usernamePassword" },
    ] });
    // The connection tab lists credentials too, so only look at this one.
    const form = (refs: Record<string, number>) => tabOf(renderToStaticMarkup(<EditSystem
      system={{ ...managers({ detectedPkgManagers: ["podman"], pkgManagerConfigs: { podman: { watchtowerEnabled: true } } }),
        pkgManagerSecretRefs: { podman: refs } }}
    />), "packageManagers");
    const html = form({ "registry:ghcr.io": 4 });
    expect(html).toContain('value="ghcr.io"');
    expect(html).toMatch(/<option[^>]*selected[^>]*>Robot token/);
    expect(html).toContain("New Credential");
    expect(html).not.toContain("SSH key");
    expect(form({ "registry:ghcr.io": 3 })).toMatch(/<option[^>]*selected[^>]*>Secret value/);
    expect(form({ "registry:ghcr.io": 3 })).not.toContain("Docker Hub needs a username");
    const hub = form({ "registry:docker.io": 3 });
    expect(hub).toMatch(/<option[^>]*disabled[^>]*>Secret value/);
    expect(hub).toContain("Docker Hub needs a username");
  });

  test("shows engine-specific access guidance only for failed probes", () => {
    expect(renderToStaticMarkup(<ContainerDetectionWarnings />)).toBe("");
    const denied = renderToStaticMarkup(<ContainerDetectionWarnings warnings={[
      { engine: "docker", reason: "permission_denied" },
      { engine: "podman", reason: "permission_denied" },
    ]} />);
    expect(denied).toContain("docker group");
    expect(denied).toContain("root-level access");
    expect(denied).toContain("user who owns them");
    const offline = renderToStaticMarkup(<ContainerDetectionWarnings warnings={[
      { engine: "docker", reason: "unavailable" },
    ]} />);
    expect(offline).toContain("docker ps failed");
    expect(offline).not.toContain("docker group");
  });

  test("tells a manager that is off for all systems from one that was not detected", () => {
    const definition = { parserConfig: null, configEntries: [], builtin: true };
    mockUseScripts.mockReturnValue({ data: {
      packageManagers: [
        { ...definition, id: 1, name: "docker", label: "Docker", enabled: false },
        { ...definition, id: 2, name: "snap", label: "Snap", enabled: true },
      ],
      scripts: [],
      placeholders: [],
    } });
    const dialogs = (disabledPkgManagers: string[], scriptOverrides: Record<string, string>) => {
      const system = managers({ disabledPkgManagers, scriptOverrides });
      return [
        packageManagersTab(system),
        scriptsTab(system),
      ];
    };

    const [form, scriptsForm] = dialogs([], { "docker/check_updates": "custom:1" });
    expect(form).toContain("Disabled for all systems on the Scripts page: Docker");
    for (const html of [form, scriptsForm]) {
      expect(html).toMatch(/>Disabled for all systems</);
      expect(html).not.toContain("Not detected");
    }

    for (const html of dialogs([], { "snap/check_updates": "custom:1" })) {
      expect(html).toContain("Not detected");
      expect(html).not.toMatch(/>Disabled for all systems</);
    }
  });

  test("locks the settings of a manager that is off for all systems, but it can be removed", () => {
    const form = (enabled: boolean) => {
      mockUseScripts.mockReturnValue({ data: {
        packageManagers: [{ id: 1, name: "docker", label: "Docker", parserConfig: null, configEntries: [], builtin: true, enabled }],
        scripts: [],
        placeholders: [],
      } });
      return packageManagersTab(managers({ detectedPkgManagers: ["apt"], scriptOverrides: { "docker/check_updates": "custom:1" } }));
    };
    const locked = (html: string) => html.match(/<fieldset disabled="".*?<\/fieldset>/gs) ?? [];

    expect(locked(form(true))).toEqual([]);
    const html = form(false);
    // The settings of Docker, but not those of APT.
    expect(locked(html)).toHaveLength(1);
    expect(locked(html).join()).toContain("Watchtower");
    expect(locked(html).join()).not.toContain("kept-back");
    expect(html).toContain('aria-label="Remove Docker"');
    expect(locked(html).join()).not.toContain("Remove Docker");
  });

  test("cannot save the system while its package managers are being detected", () => {
    mockUseTestConnection.mockReturnValue({ mutate: vi.fn(), isPending: true });
    const html = renderToStaticMarkup(<EditSystem system={managers()} />);
    expect(html).toContain("Detecting...");
    expect(html).toMatch(/<button type="submit"[^>]* disabled=""/);
  });

  test("points to detecting again from the scripts tab", () => {
    const html = scriptsTab(managers());
    expect(html).toContain("Detect it again under Package managers.");
  });

  test("tells which package managers detecting again added and removed", () => {
    expect(compareDetectedPackageManagers(["apt", "snap"], ["apt", "flatpak", "brewlinux"])).toEqual({
      added: ["flatpak", "brewlinux"],
      removed: ["snap"],
    });
    expect(compareDetectedPackageManagers(["apt"], ["apt"])).toEqual({ added: [], removed: [] });
    expect(compareDetectedPackageManagers(["apt"], [])).toEqual({ added: [], removed: ["apt"] });
  });

  const systemForm = (
    initial: Partial<Parameters<typeof SystemForm>[0]["initial"]> = {},
    ids: { systemId?: number; sourceSystemId?: number } = { systemId: 1 },
  ) => renderToStaticMarkup(
    <SystemForm
      initial={{ name: "Debian", hostname: "debian.local", port: 22, credentialId: 1, ...initial }}
      {...ids}
      onSubmit={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  const switchOf = (html: string, name: string) =>
    html.match(new RegExp(`<button[^>]*aria-label="Use ${name} on this system"[^>]*>`))?.[0];

  test("lists the package managers in the system form, with a switch and folded settings each", () => {
    const html = systemForm({
      detectedPkgManagers: ["apt", "custom-apt"],
      disabledPkgManagers: ["custom-apt"],
      pkgManagerConfigs: { flatpak: { refreshAppstreamOnCheck: false } },
      scriptOverrides: {},
    });

    expect(switchOf(html, "APT")).toContain('aria-checked="true"');
    expect(switchOf(html, "Custom APT")).toContain('aria-checked="false"');
    expect(html).toMatch(/<div id="[^"]*" hidden=""[^>]*><fieldset.*?Auto-hide kept-back packages/s);
    // Nothing to set, so nothing to unfold.
    expect(html).toContain('aria-label="Settings for APT"');
    expect(html).not.toContain('aria-label="Settings for Custom APT"');
    // Flatpak only has settings left.
    expect(html).toContain("Not detected");
    expect(html).toContain('aria-label="Remove Flatpak"');
    expect(html).not.toContain('aria-label="Remove APT"');
  });

  test("shows one tab of the system form at a time and keeps the others in the page", () => {
    const html = systemForm({ detectedPkgManagers: ["apt", "snap"] });
    const tabs = ["connection", "packageManagers", "scripts", "customLinks", "options"] as const;
    expect(tabs.filter((tab) => !/^<div[^>]* hidden=""/.test(tabOf(html, tab)))).toEqual(["connection"]);
    // How many were detected shows without opening the tab.
    expect(html).toMatch(/role="tab"[^>]*>Package managers<span[^>]*>2</);
    expect(tabOf(html, "connection")).toContain("Test Connection");
    expect(tabOf(html, "scripts")).toContain("System Operations");
    expect(tabOf(html, "customLinks")).toContain("No custom links yet.");
    expect(tabOf(html, "options")).toContain("Read-only system");
    // Saving covers all tabs.
    expect(html.match(/type="submit"/g)).toHaveLength(1);
  });

  test("has the same tabs for a new system, without custom links while they are turned off", () => {
    const tabs = () => [...systemForm({}, {}).matchAll(/role="tab"[^>]*>([^<]*)/g)].map((match) => match[1]);
    expect(tabs()).toEqual(["Connection", "Package managers", "Scripts", "Custom links", "Options"]);
    mockUseSettings.mockReturnValue({ data: { custom_links_enabled: "false" } });
    expect(tabs()).toEqual(["Connection", "Package managers", "Scripts", "Options"]);
  });

  test("locks a package manager in the system form that is off for all systems", () => {
    mockUseScripts.mockReturnValue({ data: {
      packageManagers: [{ id: 1, name: "docker", label: "Docker", parserConfig: null, configEntries: [], builtin: true, enabled: false }],
      scripts: [],
      placeholders: [],
    } });
    const html = systemForm({ detectedPkgManagers: ["apt"], pkgManagerConfigs: { docker: {} } });
    expect(switchOf(html, "Docker")).toMatch(/aria-checked="false".* disabled=""/);
    expect(switchOf(html, "APT")).not.toContain(` disabled=""`);
    expect(html).toMatch(/>Disabled for all systems</);
    // Its warning about Watchtower would ask for something that has no effect.
    expect(html.match(/update checks and upgrades don’t work/g)).toHaveLength(1);
  });

  test("says without unfolding that a container engine is not set up", () => {
    const visible = (html: string) => html.replace(/<div id="[^"]*" hidden="".*?<\/fieldset><\/div>/gs, "");
    const form = (values: Parameters<typeof systemForm>[0]) =>
      visible(systemForm({ detectedPkgManagers: ["docker"], ...values }));
    expect(form({})).toContain("update checks and upgrades don’t work");
    expect(form({ disabledPkgManagers: ["docker"] })).not.toContain("update checks and upgrades don’t work");
    expect(form({ pkgManagerConfigs: { docker: { watchtowerEnabled: true } } }))
      .not.toContain("update checks and upgrades don’t work");
  });

  test("tells in the system form where its package managers come from", () => {
    const blocked = systemForm({}, {});
    expect(blocked).toContain("Detecting needs the hostname, a credential and an approved host key.");
    expect(blocked).toContain("Go to Connection");
    expect(blocked).not.toContain("Not detected yet.");
    const empty = systemForm({ hostKeyVerificationEnabled: false }, {});
    expect(empty).toContain("Not detected yet.");
    expect(empty).toMatch(/>Detect</);
    expect(empty).not.toContain("Go to Connection");

    const pending = { detectedPkgManagers: ["apt"], pkgManagersDetectionStale: 1 };
    expect(systemForm(pending)).toContain("at the next update check");
    expect(systemForm({ detectedPkgManagers: ["apt"] })).not.toContain("at the next update check");
    expect(systemForm({ detectedPkgManagers: ["apt"] })).not.toContain("from another connection");
    expect(systemForm({ detectedPkgManagers: ["apt"] }, { sourceSystemId: 1 })).toContain("from another connection");
  });

  test("shows but does not change package managers in the system form without the definitions", () => {
    mockUseScripts.mockReturnValue({ data: undefined, isError: true, isFetching: false, refetch: vi.fn() });
    const html = systemForm({ detectedPkgManagers: ["apt"] });
    expect(switchOf(html, "APT")).toContain(` disabled=""`);
    expect(html).not.toContain("Settings for APT");
    expect(html).toContain("Package managers and scripts cannot be changed right now.");
    expect(html).toMatch(/<button type="submit"(?![^>]* disabled="")/);
  });

  test("saves only the package manager settings of an existing system that changed", () => {
    const draft = {
      changed: { disabled: false, configs: false, secretRefs: false },
      disabledManagers: new Set(["snap"]),
      draftConfigs: { apt: { autoHideKeptBackUpdates: true } },
      managersToRemove: new Set<string>(),
    };
    expect(getChangedPackageManagerFields(draft, {}, { "deb-get": { token: 1 } })).toEqual({});
    expect(getChangedPackageManagerFields(draft, { detectedPkgManagers: [], detectionRevision: "r" }, {}))
      .toEqual({ detectedPkgManagers: [], detectionRevision: "r" });
    expect(getChangedPackageManagerFields({
      ...draft,
      changed: { disabled: true, configs: true, secretRefs: true },
      managersToRemove: new Set(["dnf"]),
    }, {}, { "deb-get": { token: 1 } })).toEqual({
      disabledPkgManagers: ["snap"],
      pkgManagerConfigs: { apt: { autoHideKeptBackUpdates: true } },
      pkgManagerSecretRefs: { "deb-get": { token: 1 } },
      removedPkgManagers: ["dnf"],
    });
  });

  test("tells which managers were looked for with other settings", () => {
    const definition = { id: 1, label: "", parserConfig: null, configEntries: [], enabled: true };
    const definitions = [
      { ...definition, name: "docker", builtin: true },
      { ...definition, name: "compose", builtin: false },
    ];
    const builtinDetection = { readonly: true, operation: "detect" as const, pkgManager: "docker" };
    const settings = (compose: Record<string, string>, watchtowerEnabled = false, scripts = [builtinDetection]) =>
      getDetectionSettings({ compose, docker: { watchtowerEnabled } }, definitions, scripts);
    const before = settings({ path: "/a", user: "x" });
    const changed = (now: Record<string, string>, removed: string[] = []) =>
      managersChangedSinceDetection(before, now, new Set(removed));

    expect(changed(settings({ user: "x", path: "/a" }))).toEqual([]);
    // Docker is found the same way whatever its settings are.
    expect(changed(settings({ path: "/a", user: "x" }, true))).toEqual([]);
    expect(changed(settings({ path: "/b", user: "x" }))).toEqual(["compose"]);
    expect(changed({})).toEqual(["compose"]);
    expect(changed({}, ["compose"])).toEqual([]);

    // Unless it has a detection script of its own, which can use them.
    const own = [builtinDetection, { ...builtinDetection, readonly: false }];
    expect(managersChangedSinceDetection(settings({}, false, own), settings({}, true, own), new Set())).toEqual(["docker"]);
  });

  test("saves a detection as current only if it finished with the settings that are saved", () => {
    const detection = { managers: ["apt", "compose"], revision: "r" };
    const base = { detection, changed: [], incomplete: false, saved: ["apt", "snap"] };
    const found = { detectedPkgManagers: ["apt", "compose"], detectionRevision: "r" };
    expect(getDetectionToSave(base)).toEqual(found);

    // Nothing was detected here, so what an update check stored meanwhile stays.
    expect(getDetectionToSave({ ...base, detection: null })).toEqual({});
    expect(getDetectionToSave({ ...base, detection: null, incomplete: true })).toEqual({ redetectPkgManagers: true });
    expect(getDetectionToSave({ ...base, incomplete: true })).toEqual({ ...found, redetectPkgManagers: true });

    // A manager whose settings changed keeps the answer it had before.
    expect(getDetectionToSave({ ...base, changed: ["compose"] }))
      .toEqual({ detectedPkgManagers: ["apt"], detectionRevision: "r", redetectPkgManagers: true });
    expect(getDetectionToSave({ ...base, changed: ["compose"], saved: ["compose"] }).detectedPkgManagers)
      .toEqual(["apt", "compose"]);
  });

  test("saves package managers on their own only while nothing else is to be saved", () => {
    const form = { initial: "a", entered: "a", sudoPassword: "", hostKeyApprovalUnsaved: false };
    expect(keepsConnectionAndOptions(form)).toBe(true);
    expect(keepsConnectionAndOptions({ ...form, entered: "b" })).toBe(false);
    expect(keepsConnectionAndOptions({ ...form, sudoPassword: "secret" })).toBe(false);
    expect(keepsConnectionAndOptions({ ...form, hostKeyApprovalUnsaved: true })).toBe(false);
  });

  test("lets package managers be saved while the credentials are missing", () => {
    mockUseCredentials.mockReturnValue({ data: undefined });
    const form = (onSubmitWithoutConnection?: () => void) => tabOf(renderToStaticMarkup(<SystemForm
      initial={{ name: "Debian", hostname: "debian.local", port: 22, credentialId: 1 }}
      systemId={1}
      onSubmit={vi.fn()}
      onSubmitWithoutConnection={onSubmitWithoutConnection}
      onCancel={vi.fn()}
    />), "connection").match(/<select[^>]*>/)![0];
    expect(form(vi.fn())).not.toContain("required");
    expect(form()).toContain("required");
  });

  test("offers to leave the first check for later only when adding a system", () => {
    const form = (systemId?: number) => renderToStaticMarkup(
      <SystemForm
        initial={{ name: "Debian", hostname: "debian.local", port: 22, credentialId: 1 }}
        systemId={systemId}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(form()).toContain("Check for updates after saving");
    expect(form(1)).not.toContain("Check for updates after saving");
  });

  test("offers no scripts until the definitions are loaded, while the rest can be saved", () => {
    const system = managers({ scriptOverrides: { "system/reboot": "custom:1" } });
    const saveButton = () =>
      renderToStaticMarkup(<EditSystem system={system} />).match(/<button type="submit"[^>]*>/)![0];

    mockUseScripts.mockReturnValue({ data: undefined, isError: false, isFetching: true, refetch: vi.fn() });
    expect(scriptsTab(system)).not.toContain("<select");
    expect(scriptsTab(system)).toContain("spinner");
    expect(saveButton()).not.toContain(` disabled=""`);

    mockUseScripts.mockReturnValue({ data: undefined, isError: true, isFetching: false, refetch: vi.fn() });
    expect(scriptsTab(system)).not.toContain("<select");
    expect(scriptsTab(system)).toContain("Package managers and scripts cannot be changed right now.");
    expect(scriptsTab(system)).toContain("Try again");
    expect(saveButton()).not.toContain(` disabled=""`);
  });

  test("cannot save a duplicate until the definitions are loaded, which a new system needs not", () => {
    const saveButton = (html: string) => html.match(/<button type="submit"[^>]*>/)?.[0] ?? "";
    const form = (sourceSystemId?: number) => renderToStaticMarkup(
      <SystemForm
        initial={{ name: "Debian copy", hostname: "debian.local", port: 22, credentialId: 1 }}
        sourceSystemId={sourceSystemId}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(saveButton(form(1))).not.toContain(` disabled=""`);

    mockUseScripts.mockReturnValue({ data: undefined, isError: true, isFetching: false, refetch: vi.fn() });
    expect(saveButton(form(1))).toContain(` disabled=""`);
    expect(form(1)).toContain("could not be loaded, so this cannot be saved yet.");
    expect(saveButton(form())).not.toContain(` disabled=""`);
    expect(form()).not.toContain("could not be loaded");
  });

  test("stores only the custom entries a system set away from their default", () => {
    const debGet = {
      name: "deb-get",
      configEntries: [{ key: "githubToken", secret: true, envVar: "GITHUB_TOKEN", defaultValue: "" }],
    };
    const custom = {
      name: "custom-apt",
      configEntries: [
        { key: "mirror", defaultValue: "https://mirror" },
        { key: "channel", defaultValue: "stable" },
      ],
    };
    const stored = withoutCustomManagerDefaults(
      {
        "deb-get": { autoHideKeptBackUpdates: false },
        // channel differs from its default; mirror was filled in with it by older versions.
        "custom-apt": { channel: "beta", mirror: "https://mirror" },
      },
      [debGet, custom] as never,
    );
    expect(stored).toEqual({
      "deb-get": { autoHideKeptBackUpdates: false },
      "custom-apt": { channel: "beta" },
    });
    // A built-in entry was never filled in, so the user set it to the current default.
    for (const watchtowerArgs of ["", "--cleanup"]) {
      const docker = { name: "docker", configEntries: [{ key: "watchtowerArgs", defaultValue: watchtowerArgs, builtin: true }] };
      const configs = { docker: { watchtowerEnabled: true, watchtowerArgs } };
      expect(normalizePackageManagerConfigs(withoutCustomManagerDefaults(configs, [docker]), [docker] as never, false)).toEqual(configs);
      expect(withoutCustomManagerDefaults({ docker: { watchtowerEnabled: true } }, [docker])).toEqual({ docker: { watchtowerEnabled: true } });
    }
    // A manager left entirely at its defaults stores nothing, so it follows them.
    expect(withoutCustomManagerDefaults(
      { "custom-apt": { channel: "stable", mirror: "https://mirror" } },
      [custom] as never,
    )).toEqual({});
    // What the dialog sends keeps deb-get's pinned-update setting.
    expect(normalizePackageManagerConfigs(stored, [debGet, custom] as never, false)?.["deb-get"])
      .toEqual({ autoHideKeptBackUpdates: false });
  });

  test("hides custom package-manager controls until the manager is detected", () => {
    const html = packageManagersTab(managers());
    const scriptsHtml = scriptsTab(managers());

    expect(html).toContain("APT");
    expect(html).not.toContain("Custom APT");
    expect(html).not.toContain("Saved config is shown here even though this package manager is not currently detected.");
    expect(scriptsHtml).not.toContain("Custom APT");
  });

  test("keeps a missing configured manager and its detector accessible", () => {
    const system = managers({
      pkgManagerConfigs: { "custom-apt": { path: "/srv/packages" } },
      scriptOverrides: { "custom-apt/detect": "custom:detect" },
    });
    const settings = packageManagersTab(system);
    const scripts = scriptsTab(system);
    for (const html of [settings, scripts]) {
      expect(html).toContain("Custom APT");
      expect(html).toContain("Not detected");
    }
    expect(scripts).toContain("Custom APT detect");
    expect(scripts).not.toContain("Custom APT check_updates");
  });

  test("offers to remove a manager only while it is not detected", () => {
    const system = managers({
      pkgManagerConfigs: {
        apt: { autoHideKeptBackUpdates: false },
        "custom-apt": { path: "/srv/packages" },
      },
    });
    const html = packageManagersTab(system);

    expect(html).toContain('aria-label="Remove Custom APT"');
    expect(html).not.toContain('aria-label="Remove APT"');
  });

  test("shows saved script choices of a missing manager so they can be removed", () => {
    const system = managers({
      scriptOverrides: {
        "custom-apt/check_updates": "custom:check_updates",
        "apt/check_updates": "builtin:apt:check_updates",
      },
    });
    const html = scriptsTab(system);

    expect(html).toContain("Not detected");
    expect(html).toContain("Custom APT check_updates");
    // Operations without a saved choice stay hidden while the manager is missing.
    expect(html).not.toContain("Custom APT upgrade_all");
    expect(html).toContain('aria-label="Remove the script choices for Custom APT"');
    expect(html).not.toContain('aria-label="Remove the script choices for APT"');
  });

  test("folds the scripts of each group, naming those that are not the standard ones", () => {
    // What shows while every row is folded, as it is at first.
    const folded = (scriptOverrides: Record<string, string>) => {
      const html = scriptsTab(managers({ detectedPkgManagers: ["custom-apt"], scriptOverrides }));
      return html.split("<li").slice(1).map((row) => row.replace(/<div id="[^"]*" hidden="".*/s, ""));
    };
    const [system, actions, manager] = folded({});
    expect(system).toContain('aria-label="Scripts for System Operations"');
    expect(system).toContain(">Standard<");
    // There are none to choose from, so there is nothing to unfold.
    expect(actions).toContain("No custom actions yet.");
    expect(actions).not.toContain("<button");
    expect(manager).toContain('aria-label="Scripts for Custom APT"');
    expect(manager).toContain(">Standard<");

    const [changedSystem, , changedManager] = folded({
      "system/pre_upgrade": "none",
      "custom-apt/check_updates": "custom:check_updates",
    });
    expect(changedSystem).toContain("Pre-upgrade: None");
    expect(changedManager).toContain("Check updates: Custom APT check_updates");
    expect(changedManager).not.toContain(">Standard<");
  });

  test("offers no script removal for a missing manager without script choices", () => {
    const system = managers({ pkgManagerConfigs: { "custom-apt": { path: "/srv/packages" } } });
    const html = scriptsTab(system);

    expect(html).toContain("Custom APT");
    expect(html).not.toContain("Remove the script choices");
  });

  test("lists the script overrides of each enabled package manager", () => {
    const html = scriptsTab(managers({ detectedPkgManagers: ["apt", "custom-apt"] }));

    expect(html).toContain("Optional overrides; Standard uses the detected package manager defaults.");
    expect(html).toContain("System Operations");
    expect(html).toContain("Custom APT");
    for (const operation of customAptOperations) {
      expect(html).toContain(`Custom APT ${operation}`);
    }

    const disabledHtml = scriptsTab(managers({ detectedPkgManagers: ["apt", "custom-apt"], disabledPkgManagers: ["custom-apt"] }));
    expect(disabledHtml).not.toContain("Custom APT");
  });

  test("shows custom package-manager config entries when the manager is available", () => {
    mockUseScripts.mockReturnValue({
      data: {
        packageManagers: [
          {
            id: 1,
            name: "custom-apt",
            label: "Custom APT",
            parserConfig: null,
            builtin: false,
            configEntries: [
              { key: "channel", description: "Release channel", defaultValue: "stable" },
            ],
          },
        ],
        scripts: [],
        placeholders: [],
      },
    });

    const html = renderToStaticMarkup(
      <EditSystem
        system={managers({
          detectedPkgManagers: ["custom-apt"],
          pkgManagerConfigs: { "custom-apt": { channel: "edge" } },
        })}
      />,
    );

    expect(html).toContain("Custom APT");
    expect(html).toContain("channel");
    expect(html).toContain("Release channel");
    expect(html).toContain("edge");
    // A value of its own says so, and can go back to the default.
    expect(html).toContain("Set for this system. Default: stable");
    expect(html).toContain("Reset to default");

    const following = packageManagersTab(managers({ detectedPkgManagers: ["custom-apt"] }));
    expect(following).toContain("Uses the package manager&#x27;s default.");
    expect(following).not.toContain("Reset to default");
  });

  test("names the script Standard runs in the scripts tab", () => {
    const current = mockUseScripts.getMockImplementation()?.() ?? mockUseScripts();
    mockUseScripts.mockReturnValue({
      data: {
        ...current.data,
        standardScripts: {
          "custom-apt/check_updates": "custom:check_updates",
          "system/reboot": null,
        },
      },
    });

    const html = scriptsTab(managers({ detectedPkgManagers: ["custom-apt"] }));

    expect(html).toContain("Standard (Custom APT check_updates)");
  });

  test("hides configs for deleted custom package managers", () => {
    const html = renderToStaticMarkup(
      <EditSystem
        system={managers({
          pkgManagerConfigs: {
            apt: { autoHideKeptBackUpdates: true },
            hermes: { branch: "main" },
          },
        })}
      />,
    );

    expect(html).toContain("APT");
    expect(html).not.toContain("hermes");
    expect(html).not.toContain("branch");
  });

  test("sends only the script overrides that changed", () => {
    expect(getScriptOverrideChanges(
      { "apt/check_updates": "custom:1", "system/reboot": "custom:2", "system/pre_upgrade": "none" },
      { "apt/check_updates": "custom:3", "system/pre_upgrade": "none", "system/post_upgrade": "custom:4" },
    )).toEqual({
      "apt/check_updates": "custom:3",
      "system/reboot": null,
      "system/post_upgrade": "custom:4",
    });
    expect(getScriptOverrideChanges({ "system/reboot": "custom:2" }, { "system/reboot": "custom:2" })).toEqual({});
  });
});
