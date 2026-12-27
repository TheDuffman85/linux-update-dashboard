import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { mockUseSystemCustomLinkOrder } = vi.hoisted(() => ({ mockUseSystemCustomLinkOrder: vi.fn() }));

const link = (id: number, name: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name,
  url: `https://${name.toLowerCase()}/{{id}}`,
  description: null,
  isDefault: false,
  sortOrder: id,
  createdAt: "",
  updatedAt: "",
  systems: [],
  unusableOn: [],
  ...overrides,
});

vi.mock("../../client/lib/custom-links", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/custom-links")>(),
  useCustomLinks: () => ({
    isLoading: false,
    data: [
      link(1, "Grafana", { isDefault: true }),
      link(2, "SSH", { systems: [{ id: 7, name: "web" }] }),
      link(3, "NMS"),
    ],
  }),
  useSystemCustomLinkOrder: mockUseSystemCustomLinkOrder,
}));

import { SystemFormCustomLinks } from "../../client/components/systems/SystemFormCustomLinks";
import { getCustomLinkChanges, useCustomLinksDraft } from "../../client/hooks/useCustomLinksDraft";

function CustomLinksTab({ systemId }: { systemId?: number }) {
  return <SystemFormCustomLinks draft={useCustomLinksDraft(systemId, { enabled: true })} />;
}
const render = (systemId?: number) => renderToStaticMarkup(<CustomLinksTab systemId={systemId} />);
const order = (html: string) =>
  ["Grafana", "SSH", "NMS"].sort((a, b) => html.indexOf(`>${a}<`) - html.indexOf(`>${b}<`));

describe("custom links in the system form", () => {
  beforeEach(() => {
    mockUseSystemCustomLinkOrder.mockReturnValue({
      isLoading: false,
      data: { linkIds: [1, 2, 3], ownOrder: false },
    });
  });

  test("offers a handle to drag each link, in the page's order", () => {
    const html = render(7);
    expect(order(html)).toEqual(["Grafana", "SSH", "NMS"]);
    expect(html).toContain("Drag the links to change the order this system lists them in.");
    expect(html).toContain('aria-label="Drag to reorder NMS"');
    expect(html).not.toContain('aria-disabled="true"');
    expect(html).not.toContain("Use default order");
  });

  test("lists the system's own order, and offers to go back to the page's", () => {
    mockUseSystemCustomLinkOrder.mockReturnValue({
      isLoading: false,
      data: { linkIds: [3, 1, 2], ownOrder: true },
    });
    const html = render(7);
    expect(order(html)).toEqual(["NMS", "Grafana", "SSH"]);
    expect(html).toContain("This system has its own order.");
    expect(html).toContain("Use default order");
  });

  test("starts a new system with only the links on all systems", () => {
    const turnedOn = (html: string) => html.match(/aria-checked="true"/g)?.length ?? 0;
    expect(turnedOn(render(7))).toBe(2);
    expect(turnedOn(render())).toBe(1);
    expect(mockUseSystemCustomLinkOrder).toHaveBeenLastCalledWith(0, { enabled: false });
  });

  test("saves the links only if they were changed", () => {
    const links = [{ id: 1, isDefault: true }, { id: 2, isDefault: false }, { id: 3, isDefault: false }];
    const form = { links, offered: new Set([1, 2]), chosen: new Set([1, 2]), changedOrder: null };
    expect(getCustomLinkChanges(form)).toBeUndefined();
    expect(getCustomLinkChanges({ ...form, chosen: new Set([1, 3]) })).toEqual({ linkIds: [1, 3] });
    // Going back to the page's order is a change of its own.
    expect(getCustomLinkChanges({ ...form, changedOrder: { ids: [1, 2, 3], own: false } }))
      .toEqual({ linkIds: [1, 2], order: null });
    // Link 9 was deleted meanwhile.
    expect(getCustomLinkChanges({ ...form, chosen: new Set([1, 2, 9]), changedOrder: { ids: [3, 9, 1, 2], own: true } }))
      .toEqual({ linkIds: [1, 2], order: [3, 1, 2] });
  });
});
