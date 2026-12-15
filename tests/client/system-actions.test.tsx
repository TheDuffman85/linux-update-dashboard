import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

const {
  mockUseCreateSystem,
  mockUseUpdateSystem,
  mockUseDeleteSystem,
  mockUseSudoersPreview,
  mockUseSettings,
  mockUseToast,
  mockUseAuth,
  menuState,
  formState,
} = vi.hoisted(() => ({
  mockUseCreateSystem: vi.fn(),
  mockUseUpdateSystem: vi.fn(),
  mockUseDeleteSystem: vi.fn(),
  mockUseSudoersPreview: vi.fn(),
  mockUseSettings: vi.fn(),
  mockUseToast: vi.fn(),
  mockUseAuth: vi.fn(),
  menuState: { open: false },
  formState: { onSubmit: undefined as ((data: unknown) => void) | undefined },
}));

// Static markup cannot be submitted either: keep the form's handler to call it.
vi.mock("../../client/components/systems/SystemForm", () => ({
  SystemForm: ({ onSubmit }: { onSubmit: (data: unknown) => void }) => {
    formState.onSubmit = onSubmit;
    return null;
  },
}));

vi.mock("../../client/lib/systems", () => ({
  useCreateSystem: mockUseCreateSystem,
  useUpdateSystem: mockUseUpdateSystem,
  useUpdateSystemPackageManagers: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateSystemScriptOverrides: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteSystem: mockUseDeleteSystem,
  useSudoersPreview: mockUseSudoersPreview,
}));

vi.mock("../../client/lib/settings", () => ({
  useSettings: mockUseSettings,
}));

vi.mock("../../client/context/ToastContext", () => ({
  useToast: mockUseToast,
}));

vi.mock("../../client/context/AuthContext", () => ({
  useAuth: mockUseAuth,
}));

// Rendered to static markup, the menu cannot be clicked open: open it here instead.
vi.mock("../../client/hooks/useMenuButton", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/hooks/useMenuButton")>();
  return {
    useMenuButton: () => ({ ...actual.useMenuButton(), open: menuState.open }),
  };
});

vi.mock("../../client/lib/custom-links", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/custom-links")>(),
  useCustomLinks: () => ({ data: [], isLoading: false }),
  useSetSystemCustomLinks: () => ({ mutate: vi.fn(), isPending: false }),
  useSystemCustomLinkOrder: () => ({ data: { linkIds: [], ownOrder: false }, isLoading: false }),
}));

import type { System } from "../../client/lib/systems";
import {
  SystemActionModals,
  SystemActionsMenu,
  getDuplicateSystemFormInitial,
  getSystemFormInitial,
  type SystemAction,
} from "../../client/components/systems/SystemActions";

const system = {
  id: 7,
  name: "Alpha",
  hostname: "alpha.local",
  port: 2222,
  credentialId: 3,
  proxyJumpSystemId: 2,
  hostKeyVerificationEnabled: 1,
  approvedHostKey: "ssh-ed25519 AAAA",
  trustedHostKeyFingerprintSha256: "SHA256:abc",
  hostKeyStatus: "verified",
  detectedPkgManagers: ["apt"],
  disabledPkgManagers: null,
  pkgManagerConfigs: null,
  pkgManagerSecretRefs: null,
  autoHideKeptBackUpdates: 1,
  hidden: 1,
  repositorySourceEditingEnabled: 0,
  readOnly: 0,
  serviceRestartEnabled: 1,
  serviceRestartNeedrestart: 1,
  scriptOverrides: { check_updates: "custom" },
} as unknown as System;

describe("system form values", () => {
  test("map a stored system to the edit form", () => {
    expect(getSystemFormInitial(system)).toEqual({
      name: "Alpha",
      hostname: "alpha.local",
      port: 2222,
      credentialId: 3,
      proxyJumpSystemId: 2,
      hostKeyVerificationEnabled: true,
      approvedHostKey: "ssh-ed25519 AAAA",
      trustedHostKeyFingerprintSha256: "SHA256:abc",
      detectedPkgManagers: ["apt"],
      disabledPkgManagers: undefined,
      pkgManagerConfigs: undefined,
      pkgManagerSecretRefs: null,
      autoHideKeptBackUpdates: 1,
      hidden: true,
      repositorySourceEditingEnabled: false,
      readOnly: false,
      serviceRestartEnabled: true,
      serviceRestartNeedrestart: true,
      hostKeyStatus: "verified",
      scriptOverrides: { check_updates: "custom" },
    });
    expect(getSystemFormInitial({ ...system, credentialId: null } as unknown as System).credentialId)
      .toBeUndefined();
  });

  test("rename a duplicate and leave needrestart off for the new host", () => {
    const initial = getDuplicateSystemFormInitial(system, "Alpha (Copy)");
    expect(initial.name).toBe("Alpha (Copy)");
    expect(initial.serviceRestartNeedrestart).toBe(false);
    expect(initial.serviceRestartEnabled).toBe(true);
    expect(initial.hostname).toBe("alpha.local");
  });
});

describe("SystemActionsMenu", () => {
  beforeEach(() => {
    menuState.open = false;
    mockUseSettings.mockReturnValue({ data: {} });
  });

  test("offers an edit button and a closed menu to admins", () => {
    mockUseAuth.mockReturnValue({ isReadOnly: false });
    const html = renderToStaticMarkup(<SystemActionsMenu system={system} onSelect={vi.fn()} />);
    expect(html).toContain('aria-label="Edit system"');
    expect(html).toContain('aria-label="More system actions"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('role="menu"');
  });

  test("leaves the edit button out for read-only users", () => {
    mockUseAuth.mockReturnValue({ isReadOnly: true });
    const html = renderToStaticMarkup(<SystemActionsMenu system={system} onSelect={vi.fn()} />);
    expect(html).not.toContain("Edit system");
    expect(html).toContain('aria-label="More system actions"');
  });

  test("lets admins edit the system's custom links from the menu, but not read-only users", () => {
    menuState.open = true;
    mockUseAuth.mockReturnValue({ isReadOnly: false });
    expect(renderToStaticMarkup(<SystemActionsMenu system={system} onSelect={vi.fn()} />))
      .toContain("Custom links");
    mockUseAuth.mockReturnValue({ isReadOnly: true });
    expect(renderToStaticMarkup(<SystemActionsMenu system={system} onSelect={vi.fn()} />))
      .not.toContain("Custom links");
  });

  test("lets admins edit package managers and scripts from the menu, but not read-only users", () => {
    menuState.open = true;
    mockUseAuth.mockReturnValue({ isReadOnly: false });
    const html = renderToStaticMarkup(<SystemActionsMenu system={system} onSelect={vi.fn()} />);
    expect(html).toContain("Package managers");
    expect(html).toContain("Scripts");
    mockUseAuth.mockReturnValue({ isReadOnly: true });
    const readOnlyHtml = renderToStaticMarkup(<SystemActionsMenu system={system} onSelect={vi.fn()} />);
    expect(readOnlyHtml).not.toContain("Package managers");
    expect(readOnlyHtml).not.toContain("Scripts");
  });

  test("leaves custom links out of the menu while the feature is turned off", () => {
    menuState.open = true;
    mockUseAuth.mockReturnValue({ isReadOnly: false });
    mockUseSettings.mockReturnValue({ data: { custom_links_enabled: "false" } });
    const html = renderToStaticMarkup(<SystemActionsMenu system={system} onSelect={vi.fn()} />);
    expect(html).not.toContain("Custom links");
    expect(html).toContain("Duplicate system");
  });
});

describe("SystemActionModals", () => {
  beforeEach(() => {
    mockUseCreateSystem.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mockUseUpdateSystem.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mockUseDeleteSystem.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mockUseSudoersPreview.mockReturnValue({ data: undefined, isLoading: false });
    mockUseSettings.mockReturnValue({ data: { enable_root_user_check: "true" } });
    mockUseToast.mockReturnValue({ addToast: vi.fn() });
    mockUseAuth.mockReturnValue({ isReadOnly: false });
  });

  test("renders nothing while no action is open", () => {
    const html = renderToStaticMarkup(<SystemActionModals action={null} onActionChange={vi.fn()} />);
    expect(html).toBe("");
    expect(mockUseSudoersPreview).toHaveBeenCalledWith(0, { enabled: false });
  });

  test("names the group a new system is added to", () => {
    const render = (action: SystemAction) => renderToStaticMarkup(
      <SystemActionModals action={action} onActionChange={vi.fn()} />,
    );
    expect(render({ kind: "add", group: { id: 4, name: "Production" } })).toContain("Add system to Production");
    expect(render({ kind: "add" })).not.toContain("Add system to");
  });

  test("sends the group of a new system with the request", () => {
    const mutate = vi.fn();
    mockUseCreateSystem.mockReturnValue({ mutate, isPending: false });
    const submit = (action: SystemAction) => {
      renderToStaticMarkup(<SystemActionModals action={action} onActionChange={vi.fn()} />);
      formState.onSubmit?.({ name: "New" });
      return mutate.mock.lastCall?.[0];
    };
    expect(submit({ kind: "add", group: { id: 4, name: "Production" } })).toEqual({ name: "New", dashboardGroupId: 4 });
    expect(submit({ kind: "add" }).dashboardGroupId).toBeUndefined();
    expect(submit({ kind: "duplicate", system }).dashboardGroupId).toBeUndefined();
  });

  test("asks before deleting a system", () => {
    const html = renderToStaticMarkup(
      <SystemActionModals action={{ kind: "delete", system }} onActionChange={vi.fn()} />,
    );
    expect(html).toContain("Delete System");
    expect(html).toContain("Are you sure you want to delete the system &quot;Alpha&quot;?");
  });

  test("never opens a managing dialog for read-only users", () => {
    mockUseAuth.mockReturnValue({ isReadOnly: true });
    for (const kind of ["delete", "edit", "duplicate", "customLinks"] as const) {
      const html = renderToStaticMarkup(
        <SystemActionModals action={{ kind, system }} onActionChange={vi.fn()} />,
      );
      expect(html, kind).toBe("");
    }
  });

  test("opens the system's custom links to choose from", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SystemActionModals action={{ kind: "customLinks", system }} onActionChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(html).toContain("Custom links for Alpha");
    expect(html).toContain("No custom links yet.");
  });

  test("loads the sudoers setup only for the system it is opened for", () => {
    mockUseAuth.mockReturnValue({ isReadOnly: true });
    const html = renderToStaticMarkup(
      <SystemActionModals action={{ kind: "sudoers", system }} onActionChange={vi.fn()} />,
    );
    expect(mockUseSudoersPreview).toHaveBeenCalledWith(7, { enabled: true });
    expect(html).toContain("Sudoers Setup for Alpha");
    expect(html).toContain("Unable to load sudoers setup for this system right now.");
  });
});
