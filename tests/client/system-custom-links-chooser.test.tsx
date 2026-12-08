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
  useSetSystemCustomLinks: () => ({ mutate: vi.fn(), isPending: false }),
  useSystemCustomLinkOrder: mockUseSystemCustomLinkOrder,
}));
vi.mock("../../client/context/ToastContext", () => ({ useToast: () => ({ addToast: vi.fn() }) }));

import { SystemCustomLinksChooser } from "../../client/components/systems/SystemCustomLinksChooser";

const render = () => renderToStaticMarkup(<SystemCustomLinksChooser systemId={7} onDone={vi.fn()} />);
const order = (html: string) =>
  ["Grafana", "SSH", "NMS"].sort((a, b) => html.indexOf(`>${a}<`) - html.indexOf(`>${b}<`));

describe("SystemCustomLinksChooser", () => {
  beforeEach(() => {
    mockUseSystemCustomLinkOrder.mockReturnValue({
      isLoading: false,
      data: { linkIds: [1, 2, 3], ownOrder: false },
    });
  });

  test("offers a handle to drag each link, in the page's order", () => {
    const html = render();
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
    const html = render();
    expect(order(html)).toEqual(["NMS", "Grafana", "SSH"]);
    expect(html).toContain("This system has its own order.");
    expect(html).toContain("Use default order");
  });
});
