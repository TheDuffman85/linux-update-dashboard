import { describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

// <Navigate> only acts in an effect, which static rendering skips, so show its target instead.
vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  Navigate: ({ to, replace }: { to: unknown; replace?: boolean }) => (
    <span data-to={JSON.stringify(to)} data-replace={String(Boolean(replace))} />
  ),
}));

import { SystemsRedirect } from "../../client/App";

const redirect = (url: string) => {
  const html = renderToStaticMarkup(
    <MemoryRouter initialEntries={[url]}>
      <SystemsRedirect />
    </MemoryRouter>,
  );
  return {
    html,
    target: JSON.parse(
      html.match(/data-to="([^"]*)"/)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"),
    ),
  };
};

describe("SystemsRedirect", () => {
  test("sends old Systems page links to the dashboard with their parameters", () => {
    const { html, target } = redirect("/systems?host=alpha.local&redirect=1#top");
    expect(target).toEqual({ pathname: "/dashboard", search: "?host=alpha.local&redirect=1", hash: "#top" });
    expect(html).toContain('data-replace="true"');
  });

  test("keeps an old search= as plain text", () => {
    const { target } = redirect("/systems?search=host%3Aprod+web&redirect=1");
    const params = new URLSearchParams(target.search);
    expect(params.get("search")).toBe('"host:prod" web');
    expect(params.get("redirect")).toBe("1");
    expect(redirect("/systems?search=web").target.search).toBe("?search=web");
  });
});
