import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { getSafeHomepage, getVisibleRefreshError, PackageInfoContent } from "../../client/components/systems/PackageInfoModal";
import {
  buildPackageSummaryMap,
  packageInfoQueryKey,
  packageSummaryKey,
  type PackageInfo,
} from "../../client/lib/systems";

function info(details: Partial<PackageInfo["details"]>, raw = ""): PackageInfo {
  return {
    pkgManager: "apt",
    packageName: "curl",
    details: {
      name: "curl",
      version: null,
      architecture: null,
      summary: null,
      description: null,
      homepage: null,
      license: null,
      maintainer: null,
      installedSize: null,
      downloadSize: null,
      repository: null,
      ...details,
    },
    raw,
    fetchedAt: "2026-11-29T12:00:00.000Z",
  };
}

describe("package info content", () => {
  test("renders the description as plain text and links an http(s) homepage", () => {
    const html = renderToStaticMarkup(
      <PackageInfoContent
        info={info({
          summary: "command line tool",
          description: "<img src=x onerror=alert(1)>\nsecond line",
          homepage: "https://curl.se/",
          version: "8.5.0",
          license: "curl",
        }, "Package: curl\n")}
      />,
    );

    expect(html).toContain("command line tool");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img");
    expect(html).toContain('href="https://curl.se/"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("8.5.0");
    expect(html).toContain("Raw output");
  });

  test("never links non-http homepages", () => {
    const html = renderToStaticMarkup(<PackageInfoContent info={info({ homepage: "javascript:alert(1)" })} />);
    expect(html).not.toContain("href=");
    expect(getSafeHomepage("javascript:alert(1)")).toBeNull();
    expect(getSafeHomepage("http://example.org")).toBe("http://example.org/");
  });

  test("shows unparsed output from a custom manager as the content", () => {
    const html = renderToStaticMarkup(
      <PackageInfoContent info={info({}, "==> wget: stable 1.24.5\nInternet file retriever\n")} />,
    );
    expect(html).toMatch(/<details[^>]* open/);
    expect(html).toContain("Internet file retriever");
    expect(html).not.toContain("No description available.");

    // With parsed details, the raw output stays collapsed.
    const parsed = renderToStaticMarkup(<PackageInfoContent info={info({ version: "1.0" }, "raw text")} />);
    expect(parsed).not.toMatch(/<details[^>]* open/);
  });

  test("falls back to the inventory summary, then to a no-description note", () => {
    expect(renderToStaticMarkup(<PackageInfoContent info={info({})} summaryFallback="from inventory" />))
      .toContain("from inventory");
    expect(renderToStaticMarkup(<PackageInfoContent info={info({})} />))
      .toContain("No description available.");
  });
});

describe("package summary helpers", () => {
  test("keys summaries by manager and name and skips empty ones", () => {
    const base = { id: 1, systemId: 1, currentVersion: "1", architecture: null, repository: null, cachedAt: "" };
    const summaries = buildPackageSummaryMap([
      { ...base, pkgManager: "apt", packageName: "curl", summary: "first" },
      { ...base, id: 2, pkgManager: "apt", packageName: "curl", summary: "second arch" },
      { ...base, id: 3, pkgManager: "dnf", packageName: "curl", summary: null },
    ]);
    expect(summaries.get(packageSummaryKey("apt", "curl"))).toBe("first");
    expect(summaries.has(packageSummaryKey("dnf", "curl"))).toBe(false);
  });
});

describe("package details freshness", () => {
  test("keys details by the server's details version", () => {
    // A new version after a check, upgrade, or connection edit gives a new key, so
    // details cached in the browser are not reused.
    const target = { pkgManager: "apt", packageName: "curl" };
    expect(packageInfoQueryKey(1, target, "abc.0.1")).not.toEqual(packageInfoQueryKey(1, target, "abc.0.2"));
    expect(packageInfoQueryKey(1, target, "abc.0.1").slice(0, 2)).toEqual(["package-info", 1]);
  });

  test("shows a failed refresh only for the package it was for", () => {
    const curl = packageSummaryKey("apt", "curl");
    const bash = packageSummaryKey("apt", "bash");
    const error = { key: curl, message: "ssh: connection refused" };
    expect(getVisibleRefreshError(error, curl)).toBe("ssh: connection refused");
    expect(getVisibleRefreshError(error, bash)).toBeNull();
    expect(getVisibleRefreshError(error, null)).toBeNull();
    expect(getVisibleRefreshError(null, curl)).toBeNull();
  });
});
