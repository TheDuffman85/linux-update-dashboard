import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { menuState } = vi.hoisted(() => ({
  menuState: { open: false },
}));

// Rendered to static markup, the menu cannot be clicked open: open it here instead.
vi.mock("../../client/hooks/useMenuButton", () => ({
  useMenuButton: () => ({
    open: menuState.open,
    setOpen: vi.fn(),
    containerRef: { current: null },
    triggerRef: { current: null },
    listRef: { current: null },
    closeAndFocusTrigger: vi.fn(),
    handleMenuKeyDown: vi.fn(),
    handleTriggerKeyDown: vi.fn(),
  }),
}));

import { CustomLinksMenu } from "../../client/components/systems/CustomLinksMenu";
import { translateCustomLinkError } from "../../client/lib/custom-links";
import { ApiError } from "../../client/lib/client";
import { translateForLanguage, type TranslationValues } from "../../client/lib/i18n";
import { getCustomLinkError } from "../../shared/custom-links";

const links = [
  { id: 1, name: "Grafana", description: "Host dashboard", url: "https://grafana/d?host=alpha&org=1" },
  { id: 2, name: "SSH", description: null, url: "ssh://deploy@alpha:22" },
];
const system = { id: 7, name: "Alpha", customLinks: links };

describe("CustomLinksMenu", () => {
  beforeEach(() => {
    menuState.open = false;
  });

  test("leaves a card without links alone", () => {
    expect(renderToStaticMarkup(<CustomLinksMenu system={{ ...system, customLinks: [] }} size="compact" />)).toBe("");
  });

  test("names the system on a card, with the menu closed", () => {
    const html = renderToStaticMarkup(<CustomLinksMenu system={system} size="compact" />);
    expect(html).toContain('aria-label="Custom links for Alpha"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).not.toContain('role="menu"');
  });

  test("opens each link in a new tab, without access to this page", () => {
    menuState.open = true;
    const html = renderToStaticMarkup(<CustomLinksMenu system={system} size="compact" />);
    expect(html).toContain('href="https://grafana/d?host=alpha&amp;org=1"');
    expect(html).toContain('href="ssh://deploy@alpha:22"');
    expect(html.match(/target="_blank"/g)).toHaveLength(2);
    expect(html.match(/rel="noopener noreferrer"/g)).toHaveLength(2);
    expect(html.match(/role="menuitem"/g)).toHaveLength(2);
    expect(html).toContain('title="Host dashboard"');
  });

  test("is one button on the system page that only lists the links", () => {
    menuState.open = true;
    const html = renderToStaticMarkup(<CustomLinksMenu system={system} />);
    expect(html).toContain('aria-label="Custom links"');
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>Links<\/span>/);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html.match(/role="menuitem"/g)).toHaveLength(2);
  });

  test("shows a single link on the system page as the button itself", () => {
    const html = renderToStaticMarkup(<CustomLinksMenu system={{ ...system, customLinks: [links[0]] }} />);
    expect(html).not.toContain("<button");
    expect(html).not.toContain('aria-haspopup="menu"');
    expect(html).toContain('href="https://grafana/d?host=alpha&amp;org=1"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(">Grafana</span>");
  });

  test("opens a single link directly from a card", () => {
    const html = renderToStaticMarkup(
      <CustomLinksMenu system={{ ...system, customLinks: [links[0]] }} size="compact" />,
    );
    expect(html).not.toContain("<button");
    expect(html).not.toContain('aria-haspopup="menu"');
    expect(html).toContain('href="https://grafana/d?host=alpha&amp;org=1"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Alpha: Grafana"');
  });

  test("is left out on the system page when the system offers no links", () => {
    expect(renderToStaticMarkup(<CustomLinksMenu system={{ ...system, customLinks: [] }} />)).toBe("");
  });
});

describe("custom link errors", () => {
  const de = (key: string, values?: TranslationValues) => translateForLanguage("de", key, values);

  test("translates a check made in the browser", () => {
    expect(translateCustomLinkError(getCustomLinkError({ name: "A", url: "https://x/{{password}}" }), de))
      .toBe("Unbekannter Platzhalter {{password}}");
    expect(translateCustomLinkError(getCustomLinkError({ name: "", url: "https://x" }), de))
      .toBe("Gib einen Namen ein");
  });

  test("translates the server's answer from its code", () => {
    const error = new ApiError(400, "javascript: links are not allowed", {
      code: "schemeNotAllowed",
      values: { scheme: "javascript" },
    });
    expect(translateCustomLinkError(error, de)).toBe("javascript:-Links sind nicht erlaubt");
    expect(translateCustomLinkError(new ApiError(404, "Custom link not found"), de)).toBe("Custom link not found");
  });
});
