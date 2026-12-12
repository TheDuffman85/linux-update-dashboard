import { describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

vi.stubGlobal("__APP_VERSION__", "");
vi.stubGlobal("__APP_BRANCH__", "");
vi.stubGlobal("__APP_COMMIT_HASH__", "");
vi.stubGlobal("__APP_BUILD_DATE__", "");
vi.stubGlobal("__APP_REPO_URL__", "");

vi.mock("../../client/context/AuthContext", () => ({
  useAuth: () => ({ user: { username: "admin" }, logout: vi.fn(), isReadOnly: false }),
}));
vi.mock("../../client/lib/branding", () => ({ useBranding: () => ({ appName: "Linux Update Dashboard" }) }));
vi.mock("../../client/lib/custom-links", () => ({ useCustomLinksEnabled: () => true }));
vi.mock("../../client/components/AppLogo", () => ({ AppLogo: () => null }));

import { Sidebar } from "../../client/components/Sidebar";

function renderSidebar(collapsed: boolean) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <Sidebar open={false} onToggle={vi.fn()} collapsed={collapsed} onToggleCollapsed={vi.fn()} />
    </MemoryRouter>,
  );
}

describe("Sidebar collapse button", () => {
  test("offers to collapse the expanded sidebar", () => {
    const html = renderSidebar(false);
    expect(html).toContain('aria-label="Collapse sidebar"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain("md:sr-only");
  });

  test("offers to expand the collapsed sidebar and keeps the labels for screen readers", () => {
    const html = renderSidebar(true);
    expect(html).toContain('aria-label="Expand sidebar"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('<span class="md:sr-only">Dashboard</span>');
    expect(html).toContain('title="Settings"');
  });
});
