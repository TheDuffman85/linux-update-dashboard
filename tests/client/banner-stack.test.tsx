import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BannerContent,
  BannerStack,
  getShownBannerIndex,
  type BannerSeverity,
  type StackedBanner,
} from "../../client/components/BannerStack";

const banner = (key: string, severity: BannerSeverity, dismiss?: () => void): StackedBanner => ({
  key,
  severity,
  content: <BannerContent icon="info"><p>{key}</p></BannerContent>,
  dismiss,
});

const render = (banners: StackedBanner[]) =>
  renderToStaticMarkup(<BannerStack banners={banners} onDismissAll={() => {}} />);

describe("BannerStack", () => {
  test("shows the most severe banner first and hides the others", () => {
    const html = render([banner("tip", "info"), banner("reboot", "warning"), banner("issue", "warning"), banner("failed", "danger")]);
    expect(html).toContain("1 of 4");
    expect(html.match(/<div hidden="">/g)).toHaveLength(3);
    expect(html.indexOf("<p>failed</p>")).toBeLessThan(html.indexOf('<div hidden="">'));
    expect(html.indexOf('<div hidden="">')).toBeLessThan(html.indexOf("<p>reboot</p>"));
    expect(html.indexOf("<p>reboot</p>")).toBeLessThan(html.indexOf("<p>issue</p>"));
    expect(html.indexOf("<p>issue</p>")).toBeLessThan(html.indexOf("<p>tip</p>"));
  });

  test("colors the box by the shown banner", () => {
    expect(render([banner("tip", "info"), banner("failed", "danger")])).toContain("bg-red-50");
    expect(render([banner("reboot", "warning")])).toContain("bg-amber-50");
    expect(render([banner("tip", "info")])).toContain("bg-blue-50");
    expect(render([{ ...banner("note", "info"), neutral: true }])).not.toContain("bg-blue-50");
  });

  test("a single banner has a dismiss button, but no navigation", () => {
    const html = render([banner("reboot", "warning", () => {})]);
    expect(html).toContain('aria-label="Dismiss"');
    expect(html).not.toContain("Previous banner");
    expect(html).not.toContain("Next banner");
    expect(html).not.toContain("Dismiss all");
    expect(render([banner("reboot", "warning")])).not.toContain("<button");
    expect(render([])).toBe("");
  });

  test("navigation comes before the banners, which each keep their own dismissal", () => {
    const html = render([banner("tip", "info", () => {}), banner("locked", "danger")]);
    expect(html.indexOf("Next banner")).toBeLessThan(html.indexOf("<p>locked</p>"));
    // Only the hidden tip can be dismissed.
    expect(html.match(/aria-label="Dismiss"/g)).toHaveLength(1);
    expect(html).toMatch(/<div hidden="">.*<p>tip<\/p>.*aria-label="Dismiss"/);
  });

  test("disables dismissal while it is not possible or under way", () => {
    const warning = banner("warning", "warning", () => {});
    expect(render([{ ...warning, dismissDisabled: true }])).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Dismiss"/);
    expect(render([{ ...warning, dismissing: true }])).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Dismissing/);
  });

  test("offers to dismiss all only when several banners can be dismissed", () => {
    const dismiss = () => {};
    expect(render([banner("a", "info", dismiss), banner("b", "info", dismiss), banner("c", "info")])).toContain("Dismiss all");
    expect(render([banner("a", "info", dismiss), banner("b", "info")])).not.toContain("Dismiss all");
  });

  test("keeps the chosen banner, and moves to the one in its place when it is gone", () => {
    expect(getShownBannerIndex(["a", "b", "c"], null)).toBe(0);
    expect(getShownBannerIndex(["x", "a", "b", "c"], { key: "b", index: 1 })).toBe(2);
    expect(getShownBannerIndex(["a", "c"], { key: "b", index: 1 })).toBe(1);
    expect(getShownBannerIndex(["a"], { key: "c", index: 2 })).toBe(0);
  });
});
