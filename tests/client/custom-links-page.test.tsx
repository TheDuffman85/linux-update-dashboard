import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";

const { mockUseCustomLinks, mutation } = vi.hoisted(() => ({
  mockUseCustomLinks: vi.fn(),
  mutation: { mutate: vi.fn(), isPending: false },
}));

vi.mock("../../client/lib/custom-links", async () => ({
  ...await vi.importActual<typeof import("../../client/lib/custom-links")>("../../client/lib/custom-links"),
  useCustomLinks: mockUseCustomLinks,
  useCreateCustomLink: () => mutation,
  useUpdateCustomLink: () => mutation,
  useDeleteCustomLink: () => mutation,
  useReorderCustomLinks: () => mutation,
}));
vi.mock("../../client/context/ToastContext", () => ({ useToast: () => ({ addToast: vi.fn() }) }));
vi.mock("../../client/components/Layout", () => ({
  Layout: ({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) => (
    <div><h1>{title}</h1><div>{actions}</div>{children}</div>
  ),
}));
vi.mock("../../client/components/ConfirmDialog", () => ({ ConfirmDialog: () => null }));

import CustomLinks, { CustomLinkEditor } from "../../client/pages/CustomLinks";

const link = (overrides: Record<string, unknown>) => ({
  id: 1,
  name: "Grafana",
  url: "https://grafana/d?host={{hostname}}",
  description: null,
  isDefault: false,
  sortOrder: 0,
  createdAt: "",
  updatedAt: "",
  systems: [],
  unusableOn: [],
  ...overrides,
});

describe("Custom links page", () => {
  beforeEach(() => {
    mockUseCustomLinks.mockReturnValue({ data: [], isLoading: false });
  });

  test("invites the first link when there are none", () => {
    const html = renderToStaticMarkup(<CustomLinks />);
    expect(html).toContain("No custom links yet");
    expect(html).toContain("Add your first link");
  });

  test("stars links on all systems and counts the systems that offer each", () => {
    mockUseCustomLinks.mockReturnValue({
      isLoading: false,
      data: [
        link({ id: 1, isDefault: true, systems: [{ id: 1, name: "a" }, { id: 2, name: "b" }] }),
        link({ id: 2, name: "SSH", url: "ssh://{{hostname}}", systems: [{ id: 1, name: "a" }] }),
      ],
    });
    const html = renderToStaticMarkup(<CustomLinks />);
    expect(html).toContain("All systems");
    expect(html).toContain("2 systems");
    expect(html).toContain("1 system");
    expect(html).toContain('aria-label="Stop offering Grafana on all systems"');
    expect(html).toContain('aria-label="Offer SSH on all systems"');
    expect(html).toMatch(/aria-label="Stop offering Grafana on all systems" aria-pressed="true"/);
    expect(html).toMatch(/aria-label="Offer SSH on all systems" aria-pressed="false"/);
    expect(html).toContain("Offered on a, b");
  });

  test("lists links in the server's order, each with a handle to drag it", () => {
    mockUseCustomLinks.mockReturnValue({
      isLoading: false,
      data: [link({ id: 2, name: "Zabbix" }), link({ id: 1, name: "Grafana" })],
    });
    const html = renderToStaticMarkup(<CustomLinks />);
    expect(html.indexOf("Zabbix")).toBeLessThan(html.indexOf("Grafana"));
    expect(html).toContain('aria-label="Drag to reorder Zabbix"');
    expect(html).toContain('aria-label="Drag to reorder Grafana"');
    expect(html).not.toContain('aria-disabled="true"');
  });

  test("defaults to list view and restores the grid preference", () => {
    mockUseCustomLinks.mockReturnValue({
      isLoading: false,
      data: [link({ id: 1, description: "Host metrics" }), link({ id: 2, name: "Zabbix" })],
    });
    const list = renderToStaticMarkup(<CustomLinks />);
    expect(list).toContain('aria-label="List view" aria-pressed="true"');
    expect(list).toContain("<table");
    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => key === "ludash.customLinks.grid-view" ? "true" : null },
    });
    try {
      const grid = renderToStaticMarkup(<CustomLinks />);
      expect(grid).toContain('aria-label="Grid view" aria-pressed="true"');
      expect(grid).not.toContain("<table");
      expect(grid.match(/<article/g)).toHaveLength(2);
      expect(grid).toContain("Host metrics");
      expect(grid).toContain("https://grafana/d?host={{hostname}}");
      expect(grid).toContain('aria-label="Edit Zabbix"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("cannot drag a single link", () => {
    mockUseCustomLinks.mockReturnValue({ isLoading: false, data: [link({})] });
    const html = renderToStaticMarkup(<CustomLinks />);
    expect(html).toContain('aria-label="Drag to reorder Grafana"');
    expect(html).toContain('aria-disabled="true"');
  });
});

describe("CustomLinkEditor", () => {
  const render = (url: string) => renderToStaticMarkup(
    <CustomLinkEditor
      initial={{ name: "NMS", url, description: "" }}
      busy={false}
      onSave={vi.fn()}
      onCancel={vi.fn()}
    />,
  );

  test("previews the link filled in for an example system", () => {
    const html = render("https://nms/device/{{hostname}}");
    expect(html).toContain("https://nms/device/web-1.example.com");
    expect(html).not.toContain('aria-invalid="true"');
  });

  test("explains what is wrong with the URL", () => {
    const html = render("javascript:alert(1)");
    expect(html).toContain("javascript: links are not allowed");
    expect(html).toContain('aria-invalid="true"');
  });

  test("offers every placeholder to insert, and leaves all systems to the star", () => {
    const html = render("");
    expect(html).not.toContain('type="checkbox"');
    for (const name of ["id", "name", "hostname", "port", "username"]) {
      expect(html).toContain(`{{${name}}}`);
    }
  });
});
