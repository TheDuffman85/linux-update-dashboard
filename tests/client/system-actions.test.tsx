import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const {
  mockUseCreateSystem,
  mockUseUpdateSystem,
  mockUseDeleteSystem,
  mockUseSudoersPreview,
  mockUseSettings,
  mockUseToast,
  mockUseAuth,
} = vi.hoisted(() => ({
  mockUseCreateSystem: vi.fn(),
  mockUseUpdateSystem: vi.fn(),
  mockUseDeleteSystem: vi.fn(),
  mockUseSudoersPreview: vi.fn(),
  mockUseSettings: vi.fn(),
  mockUseToast: vi.fn(),
  mockUseAuth: vi.fn(),
}));

vi.mock("../../client/lib/systems", () => ({
  useCreateSystem: mockUseCreateSystem,
  useUpdateSystem: mockUseUpdateSystem,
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

import type { System } from "../../client/lib/systems";
import {
  SystemActionModals,
  SystemActionsMenu,
  getDuplicateSystemFormInitial,
  getSystemFormInitial,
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
    mockUseSettings.mockReturnValue({ data: undefined });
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

  test("asks before deleting a system", () => {
    const html = renderToStaticMarkup(
      <SystemActionModals action={{ kind: "delete", system }} onActionChange={vi.fn()} />,
    );
    expect(html).toContain("Delete System");
    expect(html).toContain("Are you sure you want to delete the system &quot;Alpha&quot;?");
  });

  test("never opens a managing dialog for read-only users", () => {
    mockUseAuth.mockReturnValue({ isReadOnly: true });
    for (const kind of ["delete", "edit", "duplicate"] as const) {
      const html = renderToStaticMarkup(
        <SystemActionModals action={{ kind, system }} onActionChange={vi.fn()} />,
      );
      expect(html, kind).toBe("");
    }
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
