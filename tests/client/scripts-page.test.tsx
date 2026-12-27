import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";

const {
  mockUseCreatePackageManager,
  mockUseCreateScript,
  mockUseDeletePackageManager,
  mockUseDeleteScript,
  mockUseImportPackageManagerBundle,
  mockUseScripts,
  mockUseToast,
  mockUseUpdatePackageManager,
  mockUseUpdateScript,
} = vi.hoisted(() => ({
  mockUseCreatePackageManager: vi.fn(),
  mockUseCreateScript: vi.fn(),
  mockUseDeletePackageManager: vi.fn(),
  mockUseDeleteScript: vi.fn(),
  mockUseImportPackageManagerBundle: vi.fn(),
  mockUseScripts: vi.fn(),
  mockUseToast: vi.fn(),
  mockUseUpdatePackageManager: vi.fn(),
  mockUseUpdateScript: vi.fn(),
}));

vi.mock("../../client/lib/scripts", async () => {
  const actual = await vi.importActual<typeof import("../../client/lib/scripts")>(
    "../../client/lib/scripts",
  );
  return {
    ...actual,
    useCreatePackageManager: mockUseCreatePackageManager,
    useCreateScript: mockUseCreateScript,
    useDeletePackageManager: mockUseDeletePackageManager,
    useDeleteScript: mockUseDeleteScript,
    useImportPackageManagerBundle: mockUseImportPackageManagerBundle,
    useScripts: mockUseScripts,
    useSetPackageManagerEnabled: () => ({ mutate: vi.fn(), isPending: false }),
    useSwitchSystemsToDefault: () => ({ mutate: vi.fn(), isPending: false }),
    useUpdatePackageManager: mockUseUpdatePackageManager,
    useUpdateScript: mockUseUpdateScript,
  };
});

vi.mock("../../client/context/ToastContext", () => ({
  useToast: mockUseToast,
  useOptionalToast: mockUseToast,
}));

vi.mock("../../client/components/Layout", () => ({
  Layout: ({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) => (
    <div>
      <h1>{title}</h1>
      <div>{actions}</div>
      <div>{children}</div>
    </div>
  ),
}));

vi.mock("../../client/components/Modal", () => ({
  Modal: ({ open, children }: { open: boolean; children: ReactNode }) => open ? <div>{children}</div> : null,
}));

vi.mock("../../client/components/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));

import Scripts, { PackageManagerEditor, ScriptEditor } from "../../client/pages/Scripts";
import { ScriptCommands } from "../../client/components/scripts/ScriptRow";
import type { CustomPackageManagerConfigEntry } from "../../client/lib/package-manager-configs";
import type { CustomPackageManagerBundle, ScriptDefinition } from "../../client/lib/scripts";

function renderEditor(script: ScriptDefinition): string {
  return renderToStaticMarkup(
    <ScriptEditor
      script={script}
      packageManagers={[
        { name: "apt", label: "APT" },
        { name: "brewlinux", label: "Linuxbrew" },
      ]}
      placeholders={[]}
      onSave={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
}

function renderPackageManagerEditor(options: {
  importBundle?: CustomPackageManagerBundle | null;
  importKeyConflict?: "builtin" | "custom" | null;
  saveLabel?: string;
  configEntries?: CustomPackageManagerConfigEntry[];
} = {}): string {
  return renderToStaticMarkup(
    <PackageManagerEditor
      draft={{
        name: "npm-project",
        label: "npm project",
        parserConfig: null,
        configEntries: options.configEntries ?? [],
        builtin: false,
      }}
      setDraft={vi.fn()}
      onSave={vi.fn()}
      onCancel={vi.fn()}
      onImport={vi.fn()}
      onClearImport={vi.fn()}
      importBundle={options.importBundle}
      importFileName={options.importBundle ? "npm-project-package-manager.json" : null}
      saveLabel={options.saveLabel ?? (options.importBundle ? "Import" : "Save")}
      importKeyConflict={options.importKeyConflict}
    />,
  );
}

describe("Scripts page", () => {
  beforeEach(() => {
    vi.stubGlobal("__APP_REPO_URL__", "");
    const mutation = { mutate: vi.fn(), isPending: false };
    mockUseCreatePackageManager.mockReturnValue(mutation);
    mockUseCreateScript.mockReturnValue(mutation);
    mockUseDeletePackageManager.mockReturnValue(mutation);
    mockUseDeleteScript.mockReturnValue(mutation);
    mockUseImportPackageManagerBundle.mockReturnValue(mutation);
    mockUseUpdatePackageManager.mockReturnValue(mutation);
    mockUseUpdateScript.mockReturnValue(mutation);
    mockUseToast.mockReturnValue({ addToast: vi.fn() });
    mockUseScripts.mockReturnValue({
      data: {
        scripts: [],
        packageManagers: [],
        placeholders: [],
      },
      isLoading: false,
    });
  });

  test("offers package-manager creation without the old built-in copy action", () => {
    const html = renderToStaticMarkup(<Scripts />);

    expect(html).toContain("New Package Manager");
    expect(html).not.toContain("Copy Built-In");
    expect(html).not.toContain("Placeholder Help");
  });

  test("keeps package-manager import action stable and shows example guidance", () => {
    vi.stubGlobal("__APP_REPO_URL__", "https://github.com/TheDuffman85/linux-update-dashboard");

    const html = renderPackageManagerEditor();

    expect(html).toContain("No support will be given for custom package managers.");
    expect(html).toContain("Import File");
    expect(html).toContain("The examples folder contains various custom package manager examples.");
    expect(html).toContain("https://github.com/TheDuffman85/linux-update-dashboard/tree/main/examples");
    expect(html).not.toContain("Load Import File");
    expect(html).not.toContain("Replace Import File");
    expect(html).not.toContain("Reload Import File");
  });

  test("hides package-manager import box after a file is loaded and offers unload", () => {
    const importBundle: CustomPackageManagerBundle = {
      format: "ludash.custom-package-manager.v1",
      exportedAt: "2026-06-07T00:00:00.000Z",
      packageManager: {
        name: "npm-project",
        label: "npm project",
        parserConfig: null,
        configEntries: [{ key: "projectPath", defaultValue: "~/project" }],
      },
      scripts: [
        {
          name: "Check npm project",
          description: null,
          type: "package_manager",
          operation: "check_updates",
          pkgManager: "npm-project",
          isDefault: true,
          steps: [{ label: "Check", command: "npm outdated" }],
          parserConfig: null,
          systemInfoConfig: null,
          sourceScriptId: null,
        },
      ],
    };

    const html = renderPackageManagerEditor({ importBundle });

    expect(html).toContain("Import Preview");
    expect(html).toContain("npm-project-package-manager.json");
    expect(html).toContain("Unload import file");
    expect(html).toContain("rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium");
    expect(html).not.toContain("Import File");
    expect(html).not.toContain("The examples folder contains various custom package manager examples.");
    expect(html).not.toContain("Load Import File");
    expect(html).not.toContain("Replace Import File");
    expect(html).not.toContain("Reload Import File");
  });

  test("warns and blocks package-manager imports for built-in manager keys", () => {
    const importBundle: CustomPackageManagerBundle = {
      format: "ludash.custom-package-manager.v1",
      exportedAt: "2026-06-07T00:00:00.000Z",
      packageManager: {
        name: "npm-project",
        label: "npm project",
        parserConfig: null,
        configEntries: [],
      },
      scripts: [
        {
          name: "Check npm project",
          description: null,
          type: "package_manager",
          operation: "check_updates",
          pkgManager: "npm-project",
          isDefault: true,
          steps: [{ label: "Check", command: "npm outdated" }],
          parserConfig: null,
          systemInfoConfig: null,
          sourceScriptId: null,
        },
      ],
    };

    const html = renderPackageManagerEditor({ importBundle, importKeyConflict: "builtin" });

    expect(html).toContain("This manager key already exists.");
    expect(html).toContain("Choose a different key.");
    expect(html).not.toContain("Choose a different key or unload the import file.");
    expect(html).toContain("disabled=\"\"");

    const replaceHtml = renderPackageManagerEditor({
      importBundle,
      importKeyConflict: "custom",
      saveLabel: "Replace",
    });

    expect(replaceHtml).toContain("A custom package manager with this key already exists. Importing replaces it.");
    expect(replaceHtml).not.toContain("This manager key already exists.");
    expect(replaceHtml).toContain(">Replace</button>");
    expect(replaceHtml).not.toMatch(/disabled=""[^>]*>Replace<\/button>/);
  });

  test("only lets the default of a built-in config entry be edited", () => {
    const own = renderPackageManagerEditor({ configEntries: [{ key: "channel", defaultValue: "stable" }] });
    expect(own).toContain("Remove config entry");
    expect(own).toContain('type="checkbox"');
    const builtin = renderPackageManagerEditor({
      configEntries: [{ key: "watchtowerArgs", defaultValue: "--cleanup", builtin: true }],
    });
    expect(builtin).toMatch(/<input[^>]*disabled=""[^>]*value="watchtowerArgs"/);
    expect(builtin).toMatch(/<input[^>]*disabled=""[^>]*value="Added to every check and upgrade/);
    expect(builtin).toMatch(/<input(?![^>]*disabled="")[^>]*value="--cleanup"/);
    expect(builtin).not.toContain("Remove config entry");
    expect(builtin).not.toContain('type="checkbox"');
  });

  test("omits package-manager examples link when repository URL is unavailable", () => {
    const html = renderPackageManagerEditor();

    expect(html).toContain("The examples folder contains various custom package manager examples.");
    expect(html).toContain("Import File");
    expect(html).not.toContain("View examples on GitHub");
  });

  test("shows sudo badges for scripts with sudo helpers", () => {
    mockUseScripts.mockReturnValue({
      data: {
        scripts: [
          {
            id: "builtin:apt:upgrade_all",
            readonly: true,
            name: "Upgrade all APT packages",
            description: "Installs updates.",
            type: "package_manager",
            operation: "upgrade_all",
            pkgManager: "apt",
            steps: [{ label: "Upgrade", command: "{{sudo:apt-get upgrade -y}}" }],
            parserConfig: null,
            systemInfoConfig: null,
            sourceScriptId: null,
          },
        ],
        packageManagers: [],
        placeholders: [],
      },
      isLoading: false,
    });

    const html = renderToStaticMarkup(<Scripts />);

    expect(html).toContain("sudo");
  });

  test("shows the script summary and actions without rendering commands on initial load", () => {
    mockUseScripts.mockReturnValue({
      data: {
        scripts: [
          {
            id: "builtin:system:system_info",
            readonly: true,
            name: "Collect system information",
            description: "Collects system details.",
            type: "system",
            operation: "system_info",
            pkgManager: null,
            steps: [{ label: "Collect system information", command: "echo OS" }],
            parserConfig: null,
            systemInfoConfig: null,
            sourceScriptId: null,
          },
        ],
        packageManagers: [],
        placeholders: [],
      },
      isLoading: false,
    });

    const html = renderToStaticMarkup(<Scripts />);

    expect(html).toContain("Scripts (1)");
    expect(html).toContain('aria-expanded="false" aria-label="Commands for Collect system information"');
    expect(html).toContain("Collects system details.");
    expect(html).toContain('title="Copy script"');
    expect(html).not.toContain('title="Edit script"');
    expect(html).not.toContain("script-code");
    expect(html).not.toContain("echo OS");
  });

  test("numbers expanded steps in order with scrollable, copyable command previews", () => {
    const html = renderToStaticMarkup(
      <ScriptCommands steps={[
        { label: "Collect", command: "uname -a" },
        { label: "Report", command: "uptime" },
      ]} />,
    );

    expect(html).toMatch(/Step 1: Collect.*uname.*Step 2: Report.*uptime/s);
    expect(html.match(/script-code max-h-64 overflow-x-auto overflow-y-auto/g)).toHaveLength(2);
    expect(html.match(/aria-label="Copy to clipboard"/g)).toHaveLength(2);
  });

  test("defaults to the list and restores the Scripts grid independently of the dashboard", () => {
    mockUseScripts.mockReturnValue({
      data: {
        scripts: [{
          id: "custom:1",
          name: "Stop cluster",
          description: "Pause the cluster.",
          type: "system",
          operation: "pre_upgrade",
          readonly: false,
          steps: [{ label: "Stop", command: "pause-cluster" }, { label: "Verify", command: "check-cluster" }],
        }],
        packageManagers: [],
        placeholders: [],
      },
    });
    const getItem = vi.fn((key: string) => key === "ludash.dashboard.grid-view" ? "true" : null);
    vi.stubGlobal("window", { localStorage: { getItem } });
    try {
      const list = renderToStaticMarkup(<Scripts />);
      expect(list).toContain('aria-label="List view" aria-pressed="true"');
      expect(list).toContain('aria-label="Grid view" aria-pressed="false"');

      getItem.mockImplementation((key) => key === "ludash.scripts.grid-view" ? "true" : null);
      const grid = renderToStaticMarkup(<Scripts />);
      expect(grid).toContain('aria-label="Grid view" aria-pressed="true"');
      expect(grid).toContain("grid-cols-1 xl:grid-cols-2");
      expect(grid).not.toContain('aria-label="Commands for Stop cluster"');
      expect(grid).toContain("Pre-upgrade · Pause the cluster.");
      expect(grid).toContain('aria-label="Set Stop cluster as default"');
      expect(grid).toContain('title="Edit script"');
      expect(grid).toMatch(/>Stop<.*pause-cluster.*>Verify<.*check-cluster/s);
      expect(grid.match(/script-code max-h-64/g)).toHaveLength(2);
      expect(grid.match(/aria-label="Copy to clipboard"/g)).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("lists upgrade scripts and offers to make them the default", () => {
    mockUseScripts.mockReturnValue({
      data: {
        scripts: [
          {
            id: "custom:1",
            readonly: false,
            name: "Stop cluster",
            description: null,
            type: "system",
            operation: "pre_upgrade",
            pkgManager: null,
            isDefault: false,
            steps: [{ label: "Stop", command: "true" }],
            parserConfig: null,
            systemInfoConfig: null,
            sourceScriptId: null,
          },
          {
            id: "custom:2",
            readonly: false,
            name: "Custom reboot",
            description: null,
            type: "system",
            operation: "reboot",
            pkgManager: null,
            isDefault: false,
            steps: [{ label: "Reboot", command: "true" }],
            parserConfig: null,
            systemInfoConfig: null,
            sourceScriptId: null,
          },
        ],
        packageManagers: [],
        placeholders: [],
        operationProfiles: [],
      },
      isLoading: false,
    });

    const html = renderToStaticMarkup(<Scripts />);

    expect(html).toContain("Stop cluster");
    expect(html).toContain("Pre-upgrade");
    expect(html).toContain('aria-label="Set Stop cluster as default"');
  });

  test("summarizes package manager management while collapsed by default", () => {
    mockUseScripts.mockReturnValue({
      data: {
        scripts: [
          {
            id: "custom:1",
            readonly: false,
            name: "Check Linuxbrew",
            description: null,
            type: "package_manager",
            operation: "check_updates",
            pkgManager: "brewlinux",
            steps: [{ label: "Check", command: "brew outdated" }],
            parserConfig: null,
            systemInfoConfig: null,
            sourceScriptId: null,
          },
        ],
        packageManagers: [
          {
            id: 1,
            name: "brewlinux",
            label: "Linuxbrew",
            parserConfig: null,
            configEntries: [],
            builtin: false,
          },
        ],
        placeholders: [],
      },
      isLoading: false,
    });

    const html = renderToStaticMarkup(<Scripts />);

    expect(html).toContain("Package Managers");
    expect(html).toContain("12 managers");
    expect(html).toContain("1 custom");
    expect(html).toContain("aria-expanded=\"false\"");
    expect(html).not.toContain("Edit package manager");
    expect(html).not.toContain("Focus");
  });

  test("shows a switch for each package manager and marks the ones that are off", () => {
    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => key === "scripts.packageManagersPanelOpen" ? "1" : null },
    });
    mockUseScripts.mockReturnValue({
      data: {
        scripts: [],
        packageManagers: [
          { id: 1, name: "docker", label: "Docker", parserConfig: null, configEntries: [], builtin: true, enabled: false },
          { id: 2, name: "brewlinux", label: "Linuxbrew", parserConfig: null, configEntries: [], builtin: false, enabled: true },
        ],
        placeholders: [],
      },
      isLoading: false,
    });

    let html: string;
    try {
      html = renderToStaticMarkup(<Scripts />);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(html).toMatch(/aria-checked="false" aria-label="Use Docker on all systems" title="Use Docker on all systems"/);
    expect(html).toMatch(/aria-checked="true" aria-label="Use Linuxbrew on all systems"/);
    // One the server says nothing about is on.
    expect(html).toMatch(/aria-checked="true" aria-label="Use APT on all systems"/);
    expect(html.match(/>Disabled</g)).toHaveLength(1);
  });

  test("shows where custom scripts are assigned", () => {
    mockUseScripts.mockReturnValue({
      data: {
        scripts: [
          {
            id: "custom:7",
            readonly: false,
            name: "Detect APT (Copy)",
            description: null,
            type: "package_manager",
            operation: "detect",
            pkgManager: "apt",
            steps: [{ label: "Detect APT", command: "command -v apt" }],
            parserConfig: null,
            systemInfoConfig: null,
            sourceScriptId: "builtin:apt:detect",
            usageCount: 1,
            usages: [
              {
                systemId: 42,
                systemName: "web-42",
                operationKey: "apt/detect",
              },
            ],
          },
        ],
        packageManagers: [],
        placeholders: [],
      },
      isLoading: false,
    });

    const html = renderToStaticMarkup(<Scripts />);

    expect(html).toContain("1 system");
    expect(html).toContain("Assigned to web-42");
    expect(html).toContain("web-42");
    expect(html).toContain("Detection");
  });

  test("explains built-in package-manager check runtime behavior", () => {
    const html = renderEditor({
      id: "builtin:apt:check_updates",
      readonly: true,
      name: "Check APT updates",
      description: null,
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "apt",
      steps: [{ label: "List updates", command: "apt list --upgradable" }],
      parserConfig: null,
      systemInfoConfig: null,
      sourceScriptId: null,
    });

    expect(html).toContain("Runtime behavior");
    expect(html).toContain("Steps, output, parser, and exit codes");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("parser input");
  });

  test("shows that an edited copy of a built-in installed-package script keeps the built-in parser", () => {
    const html = renderEditor({
      id: "custom:31",
      readonly: false,
      name: "Copy of List installed APT packages",
      description: null,
      type: "package_manager",
      operation: "list_installed_packages",
      pkgManager: "apt",
      steps: [
        { label: "Prepare", command: "true" },
        { label: "Inventory", command: "dpkg-query -W" },
      ],
      parserConfig: null,
      systemInfoConfig: null,
      sourceScriptId: "builtin:apt:list_installed_packages",
    });

    expect(html).toContain("APT installed-package output is read by the built-in parser from the last step.");
    expect(html).toContain("If you edit the commands, they must print the same output format.");
    expect(html).toContain("not used");
    expect(html).toContain("inventory parser input");
    expect(html).not.toContain("Installed Package Line Regex");
  });

  test("tells editors of copied built-in checks to keep the output format", () => {
    const html = renderEditor({
      id: "custom:32",
      readonly: false,
      name: "Copy of Check APT updates",
      description: null,
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "apt",
      steps: [{ label: "List updates", command: "apt list --upgradable" }],
      parserConfig: null,
      systemInfoConfig: null,
      sourceScriptId: "builtin:apt:check_updates",
    });

    expect(html).toContain("APT update output is parsed by the built-in parser.");
    expect(html).toContain("If you edit the commands, they must print the same output format.");
  });

  test("keeps detection scripts to one clear step", () => {
    const html = renderEditor({
      id: "custom:10",
      readonly: false,
      name: "Detect Linuxbrew",
      description: null,
      type: "package_manager",
      operation: "detect",
      pkgManager: "brewlinux",
      steps: [{ label: "Detect Linuxbrew", command: "command -v brew && echo found" }],
      parserConfig: null,
      systemInfoConfig: null,
      sourceScriptId: null,
    });

    expect(html).toContain("Detection scripts use one command");
    expect(html).toContain("Detection scripts use one step");
    expect(html).toContain("detection output");
  });

  test("shows custom parser output selection and step badges", () => {
    const html = renderEditor({
      id: "custom:11",
      readonly: false,
      name: "Check Linuxbrew",
      description: null,
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "brewlinux",
      steps: [
        { label: "Refresh metadata", command: "brew update" },
        { label: "List updates", command: "brew outdated" },
      ],
      parserConfig: {
        parseStep: 0,
        updateRegex: "^(?<packageName>\\S+)\\s+(?<newVersion>\\S+)$",
      },
      systemInfoConfig: null,
      sourceScriptId: null,
    });

    expect(html).toContain("Output to Parse");
    expect(html).toContain("Step 1: Refresh metadata");
    expect(html).toContain("Last step (List updates)");
    expect(html).toContain("parsed output");
    expect(html).toContain("streamed only");
  });

  test("shows issue detection rules on custom repair scripts", () => {
    const html = renderEditor({
      id: "custom:15",
      readonly: false,
      name: "Repair Linuxbrew",
      description: null,
      type: "package_manager",
      operation: "repair_issue",
      pkgManager: "brewlinux",
      steps: [{ label: "Repair", command: "brew repair" }],
      parserConfig: {
        issueRegex: "database needs repair",
        issueTitle: "Linuxbrew needs repair",
        issueMessage: "Run repair.",
      },
      systemInfoConfig: null,
      sourceScriptId: null,
    });

    expect(html).toContain("Issue Detection");
    expect(html).toContain("Issue Regex");
    expect(html).toContain("database needs repair");
    expect(html).not.toContain("Advanced parser rules");
  });

  test("shows output rules with their step on step-by-step operations", () => {
    const html = renderEditor({
      id: "custom:21",
      readonly: false,
      name: "Copy of Check APK updates",
      description: null,
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "apt",
      steps: [
        { label: "Listing available updates", command: "apk list -u" },
        { label: "Detecting kept-back packages", command: "apk upgrade --simulate" },
      ],
      parserConfig: null,
      systemInfoConfig: null,
      outputRules: [{
        step: "Detecting kept-back packages",
        match: "^\\d+ errors?;",
        notMatch: "^ERROR:",
        outcome: "success",
      }],
      sourceScriptId: "builtin:apt:check_updates",
    });

    expect(html).toContain("Output rules");
    expect(html).toContain("Rule 1");
    expect(html).toContain("Any step");
    expect(html).toMatch(/<option value="step:[^"]+" selected="">Step 2: Detecting kept-back packages<\/option>/);
    // Every rule field has a label that names it.
    for (const id of html.matchAll(/<label for="([^"]+)"/g)) {
      expect(html).toContain(`id="${id[1]}"`);
    }
    expect([...html.matchAll(/<label for="/g)].length).toBeGreaterThanOrEqual(9);
    expect(html).toContain("^\\d+ errors?;");
    expect(html).toContain("The parser still reads the output as usual.");
    expect(html).toContain("Try the rules");
  });

  test("offers output rules without a step choice where steps run as one command", () => {
    const html = renderEditor({
      id: "custom:22",
      readonly: false,
      name: "Upgrade",
      description: null,
      type: "package_manager",
      operation: "upgrade_all",
      pkgManager: "apt",
      steps: [{ label: "Upgrade", command: "apk upgrade" }],
      parserConfig: null,
      systemInfoConfig: null,
      outputRules: [{ match: "^\\d+ errors?;", outcome: "warning" }],
      sourceScriptId: null,
    });

    expect(html).toContain("the rules see the combined output");
    expect(html).not.toContain("Any step");
  });

  test("does not offer output rules for detection scripts", () => {
    const html = renderEditor({
      id: "custom:23",
      readonly: false,
      name: "Detect",
      description: null,
      type: "package_manager",
      operation: "detect",
      pkgManager: "apt",
      steps: [{ label: "Detect", command: "echo found" }],
      parserConfig: null,
      systemInfoConfig: null,
      sourceScriptId: null,
    });

    expect(html).not.toContain("Output rules");
  });

  test("warns when a saved parser output step no longer exists", () => {
    const html = renderEditor({
      id: "custom:12",
      readonly: false,
      name: "Broken custom check",
      description: null,
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "brewlinux",
      steps: [{ label: "List updates", command: "brew outdated" }],
      parserConfig: {
        parseStep: 3,
        updateRegex: "^(?<packageName>\\S+)\\s+(?<newVersion>\\S+)$",
      },
      systemInfoConfig: null,
      sourceScriptId: null,
    });

    expect(html).toContain("The saved parser step is outside the current step list.");
    expect(html).toContain("Missing step 4");
  });

  test("explains system-info and reboot step output behavior", () => {
    const systemInfoHtml = renderEditor({
      id: "custom:13",
      readonly: false,
      name: "System info",
      description: null,
      type: "system",
      operation: "system_info",
      pkgManager: null,
      steps: [{ label: "Collect", command: "echo OS" }],
      parserConfig: null,
      systemInfoConfig: { mode: "sectioned" },
      sourceScriptId: null,
    });
    const rebootHtml = renderEditor({
      id: "custom:14",
      readonly: false,
      name: "Reboot",
      description: null,
      type: "system",
      operation: "reboot",
      pkgManager: null,
      steps: [
        { label: "Safety check", command: "true" },
        { label: "Reboot", command: "reboot" },
      ],
      parserConfig: null,
      systemInfoConfig: null,
      sourceScriptId: null,
    });

    expect(systemInfoHtml).toContain("system fields");
    expect(systemInfoHtml).toContain("Advanced system-info mapping");
    expect(rebootHtml).toContain("reboot guard");
    expect(rebootHtml).toContain("reboot command");
    expect(rebootHtml).toContain("Steps, output, parser, and exit codes");
  });
});
