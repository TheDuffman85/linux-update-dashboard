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
} = vi.hoisted(() => ({
  mockUseCreateCredential: vi.fn(),
  mockUseCredentials: vi.fn(),
  mockUseRevokeHostKey: vi.fn(),
  mockUseSystems: vi.fn(),
  mockUseTestConnection: vi.fn(),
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
import { SystemPackageManagersForm } from "../../client/components/systems/SystemPackageManagersForm";
import { getScriptOverrideChanges, SystemScriptsForm } from "../../client/components/systems/SystemScriptsForm";
import type { ScriptOperation } from "../../client/lib/scripts";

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
