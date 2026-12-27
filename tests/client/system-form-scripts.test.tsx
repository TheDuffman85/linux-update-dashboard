import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";

const {
  mockUseCreateCredential,
  mockUseCredentials,
  mockUseRevokeHostKey,
  mockUseSystems,
  mockUseTestConnection,
  mockUseDetectSystemPackageManagers,
  mockUseScripts,
  mockUseToast,
} = vi.hoisted(() => ({
  mockUseCreateCredential: vi.fn(),
  mockUseCredentials: vi.fn(),
  mockUseRevokeHostKey: vi.fn(),
  mockUseSystems: vi.fn(),
  mockUseTestConnection: vi.fn(),
  mockUseDetectSystemPackageManagers: vi.fn(),
  mockUseScripts: vi.fn(),
  mockUseToast: vi.fn(),
}));

vi.mock("../../client/lib/credentials", () => ({
  useCreateCredential: mockUseCreateCredential,
  useCredentials: mockUseCredentials,
}));

vi.mock("../../client/lib/systems", () => ({
  useRevokeHostKey: mockUseRevokeHostKey,
  useSystems: mockUseSystems,
  useTestConnection: mockUseTestConnection,
  useDetectSystemPackageManagers: mockUseDetectSystemPackageManagers,
}));

vi.mock("../../client/lib/settings", () => ({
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
import { SystemPackageManagersForm, withoutCustomManagerDefaults } from "../../client/components/systems/SystemPackageManagersForm";
import { normalizePackageManagerConfigs, normalizePackageManagerSecretRefs } from "../../client/lib/package-manager-configs";
import { registryLogins, withRegistryLogins } from "../../client/components/systems/RegistryCredentials";
import { getScriptOverrideChanges, SystemScriptsForm } from "../../client/components/systems/SystemScriptsForm";
import type { ScriptOperation } from "../../client/lib/scripts";
import { compareDetectedPackageManagers } from "../../client/lib/system-package-managers";

const customAptOperations: ScriptOperation[] = [
  "detect",
  "check_updates",
  "list_installed_packages",
  "repair_issue",
  "upgrade_all",
  "full_upgrade_all",
  "upgrade_selected",
];

describe("system package manager and script dialogs", () => {
  beforeEach(() => {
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
    mockUseDetectSystemPackageManagers.mockReturnValue({ mutate: vi.fn(), isPending: false });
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
  }) as Parameters<typeof SystemPackageManagersForm>[0]["system"];

  test.each(["docker", "podman"])("explains the opt-in Watchtower checkbox for %s", engine => {
    const form = (config = {}) => renderToStaticMarkup(
      <SystemPackageManagersForm
        system={managers({ detectedPkgManagers: [engine], pkgManagerConfigs: { [engine]: config } })}
        onSubmit={vi.fn()} onCancel={vi.fn()}
      />,
    );
    const disabled = form();
    expect(disabled).toContain("Use Watchtower");
    expect(disabled).toContain("Required to check for and install container updates");
    expect(disabled).toContain("update checks and upgrades don’t work");
    expect(disabled).toContain("pulled from its registry");
    expect(disabled).toContain("registry.example.com/watchtower:1.2.3");
    expect(disabled).not.toContain("engine socket");
    expect(disabled).not.toContain("Minimum image age");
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

  test("shows assigned registry credentials and filters out SSH keys", () => {
    mockUseCredentials.mockReturnValue({ data: [
      { id: 1, name: "Robot token", kind: "usernamePassword" },
      { id: 2, name: "SSH key", kind: "sshKey" },
      { id: 3, name: "Secret value", kind: "secret" },
    ] });
    const form = (refs: Record<string, number>) => renderToStaticMarkup(<SystemPackageManagersForm
      system={{ ...managers({ detectedPkgManagers: ["podman"], pkgManagerConfigs: { podman: { watchtowerEnabled: true } } }),
        pkgManagerSecretRefs: { podman: refs } }}
      onSubmit={vi.fn()} onCancel={vi.fn()}
    />);
    const html = form({ "registry:ghcr.io": 1 });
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
        renderToStaticMarkup(<SystemPackageManagersForm system={system} onSubmit={vi.fn()} onCancel={vi.fn()} />),
        renderToStaticMarkup(<SystemScriptsForm system={system} onSubmit={vi.fn()} onCancel={vi.fn()} />),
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
      return renderToStaticMarkup(
        <SystemPackageManagersForm
          system={managers({ detectedPkgManagers: ["apt"], scriptOverrides: { "docker/check_updates": "custom:1" } })}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
    };
    const locked = (html: string) => html.match(/<fieldset disabled="".*?<\/fieldset>/gs) ?? [];

    expect(locked(form(true))).toEqual([]);
    const html = form(false);
    // The checkbox and the settings of Docker, but not those of APT.
    expect(locked(html)).toHaveLength(2);
    expect(locked(html).join()).toContain("Watchtower");
    expect(locked(html).join()).not.toContain("kept-back");
    expect(html).toContain('aria-label="Remove Docker"');
    expect(locked(html).join()).not.toContain("Remove Docker");
    // The status says that it was not found, the label is the same for all.
    expect(html.match(/>Enabled</g)).toHaveLength(2);
  });

  test("offers to detect the package managers again", () => {
    const html = renderToStaticMarkup(
      <SystemPackageManagersForm system={managers()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(html).toContain("Detect again");
    expect(html).not.toContain("Detecting...");
    expect(html).toMatch(/<button type="submit"(?![^>]* disabled="")/);
  });

  test("says when at the next update check", () => {
    const pending = renderToStaticMarkup(
      <SystemPackageManagersForm
        system={managers({ pkgManagersDetectionStale: 1 })}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const settled = renderToStaticMarkup(
      <SystemPackageManagersForm system={managers()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(pending).toContain("at the next update check");
    expect(settled).not.toContain("at the next update check");
  });

  test("cannot save the package managers while they are being detected again", () => {
    mockUseDetectSystemPackageManagers.mockReturnValue({ mutate: vi.fn(), isPending: true });
    const html = renderToStaticMarkup(
      <SystemPackageManagersForm system={managers()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(html).toContain("Detecting...");
    expect(html).toMatch(/<button type="submit"[^>]* disabled=""/);
  });

  test("points to detecting again from the scripts dialog", () => {
    const html = renderToStaticMarkup(
      <SystemScriptsForm system={managers()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );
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

  test("leaves package managers and scripts out of the system form", () => {
    const html = renderToStaticMarkup(
      <SystemForm
        initial={{
          name: "Debian",
          hostname: "debian.local",
          port: 22,
          credentialId: 1,
          detectedPkgManagers: ["apt", "custom-apt"],
          disabledPkgManagers: [],
          scriptOverrides: {},
        }}
        systemId={1}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(html).toContain("Tests the connection and detects available package managers.");
    expect(html).not.toContain("Package Managers");
    expect(html).not.toContain("Optional overrides");
    expect(html).not.toContain("Custom APT");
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

  test("cannot save either dialog until the definitions are loaded", () => {
    const saveButton = (html: string) => html.match(/<button type="submit"[^>]*>/)?.[0] ?? "";
    const render = () => [
      renderToStaticMarkup(
        <SystemPackageManagersForm system={managers()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
      ),
      renderToStaticMarkup(
        <SystemScriptsForm system={managers()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
      ),
    ];

    for (const html of render()) expect(saveButton(html)).not.toContain(` disabled=""`);

    mockUseScripts.mockReturnValue({ data: undefined, isError: false, isFetching: true, refetch: vi.fn() });
    for (const html of render()) {
      expect(saveButton(html)).toContain(` disabled=""`);
      expect(html).not.toContain("could not be loaded");
    }

    mockUseScripts.mockReturnValue({ data: undefined, isError: true, isFetching: false, refetch: vi.fn() });
    for (const html of render()) {
      expect(saveButton(html)).toContain(` disabled=""`);
      expect(html).toContain("could not be loaded, so this cannot be saved yet.");
      expect(html).toContain("Try again");
    }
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
    const html = renderToStaticMarkup(
      <SystemPackageManagersForm system={managers()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );
    const scriptsHtml = renderToStaticMarkup(
      <SystemScriptsForm system={managers()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );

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
    const settings = renderToStaticMarkup(
      <SystemPackageManagersForm system={system} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );
    const scripts = renderToStaticMarkup(
      <SystemScriptsForm system={system} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );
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
    const html = renderToStaticMarkup(
      <SystemPackageManagersForm system={system} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );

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
    const html = renderToStaticMarkup(
      <SystemScriptsForm system={system} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );

    expect(html).toContain("Not detected");
    expect(html).toContain("Custom APT check_updates");
    // Operations without a saved choice stay hidden while the manager is missing.
    expect(html).not.toContain("Custom APT upgrade_all");
    expect(html).toContain('aria-label="Remove the script choices for Custom APT"');
    expect(html).not.toContain('aria-label="Remove the script choices for APT"');
  });

  test("offers no script removal for a missing manager without script choices", () => {
    const system = managers({ pkgManagerConfigs: { "custom-apt": { path: "/srv/packages" } } });
    const html = renderToStaticMarkup(
      <SystemScriptsForm system={system} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );

    expect(html).toContain("Custom APT");
    expect(html).not.toContain("Remove the script choices");
  });

  test("lists the script overrides of each enabled package manager", () => {
    const html = renderToStaticMarkup(
      <SystemScriptsForm
        system={managers({ detectedPkgManagers: ["apt", "custom-apt"] })}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(html).toContain("Optional overrides; Standard uses the detected package manager defaults.");
    expect(html).toContain("System Operations");
    expect(html).toContain("Custom APT");
    for (const operation of customAptOperations) {
      expect(html).toContain(`Custom APT ${operation}`);
    }

    const disabledHtml = renderToStaticMarkup(
      <SystemScriptsForm
        system={managers({ detectedPkgManagers: ["apt", "custom-apt"], disabledPkgManagers: ["custom-apt"] })}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(disabledHtml).not.toContain("Custom APT");
  });

  test("says when no package manager was detected yet", () => {
    const html = renderToStaticMarkup(
      <SystemPackageManagersForm
        system={managers({ detectedPkgManagers: [] })}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(html).toContain("No package managers detected yet.");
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
      <SystemPackageManagersForm
        system={managers({
          detectedPkgManagers: ["custom-apt"],
          pkgManagerConfigs: { "custom-apt": { channel: "edge" } },
        })}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(html).toContain("Custom APT");
    expect(html).toContain("channel");
    expect(html).toContain("Release channel");
    expect(html).toContain("edge");
    // A value of its own says so, and can go back to the default.
    expect(html).toContain("Set for this system. Default: stable");
    expect(html).toContain("Reset to default");

    const following = renderToStaticMarkup(
      <SystemPackageManagersForm
        system={managers({ detectedPkgManagers: ["custom-apt"] })}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(following).toContain("Uses the package manager&#x27;s default.");
    expect(following).not.toContain("Reset to default");
  });

  test("names the script Standard runs in the scripts dialog", () => {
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

    const html = renderToStaticMarkup(
      <SystemScriptsForm
        system={managers({ detectedPkgManagers: ["custom-apt"] })}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(html).toContain("Standard (Custom APT check_updates)");
  });

  test("hides configs for deleted custom package managers", () => {
    const html = renderToStaticMarkup(
      <SystemPackageManagersForm
        system={managers({
          pkgManagerConfigs: {
            apt: { autoHideKeptBackUpdates: true },
            hermes: { branch: "main" },
          },
        })}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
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
