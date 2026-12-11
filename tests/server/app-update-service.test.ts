import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

let envSnapshot: NodeJS.ProcessEnv;
const originalFetch = globalThis.fetch;

async function importFreshAppUpdateService() {
  vi.resetModules();
  return await import("../../server/services/app-update-service.ts");
}

beforeEach(() => {
  envSnapshot = { ...process.env };
});

afterEach(() => {
  globalThis.fetch = originalFetch;

  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("app update service", () => {
  test("checks GitHub releases for prod builds", async () => {
    process.env.LUDASH_APP_REPOSITORY = "TheDuffman85/linux-update-dashboard";
    process.env.LUDASH_APP_BRANCH = "main";
    process.env.LUDASH_APP_VERSION = "2026.3.1";

    globalThis.fetch = (async (input) => {
      const url = String(input);
      expect(url).toContain("/releases/latest");
      return new Response(
        JSON.stringify({
          tag_name: "2026.3.2",
          html_url:
            "https://github.com/TheDuffman85/linux-update-dashboard/releases/tag/2026.3.2",
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const { getAppUpdateStatus } = await importFreshAppUpdateService();
    const result = await getAppUpdateStatus(true);

    expect(result.updateAvailable).toBe(true);
    expect(result.currentBranch).toBe("main");
    expect(result.currentVersion).toBe("2026.3.1");
    expect(result.remoteVersion).toBe("2026.3.2");
    expect(result.releaseUrl).toContain("/releases/tag/2026.3.2");
  });

  test("checks GHCR dev tags for dev builds", async () => {
    process.env.LUDASH_APP_REPOSITORY = "TheDuffman85/linux-update-dashboard";
    process.env.LUDASH_APP_BRANCH = "dev";
    process.env.LUDASH_APP_VERSION = "dev-202603010101";

    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.startsWith("https://ghcr.io/token")) {
        return new Response(JSON.stringify({ token: "ghcr-token" }), {
          status: 200,
        });
      }
      if (url.startsWith("https://ghcr.io/v2/")) {
        return new Response(
          JSON.stringify({
            tags: ["latest", "dev", "dev-202603020304"],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const { getAppUpdateStatus } = await importFreshAppUpdateService();
    const result = await getAppUpdateStatus(true);

    expect(result.updateAvailable).toBe(true);
    expect(result.currentBranch).toBe("dev");
    expect(result.currentVersion).toBe("dev-202603010101");
    expect(result.remoteVersion).toBe("202603020304");
    expect(result.releaseUrl).toBeNull();
  });

  function mockGhcrTags(tags: string[]) {
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.startsWith("https://ghcr.io/token")) {
        return new Response(JSON.stringify({ token: "ghcr-token" }), { status: 200 });
      }
      if (url.startsWith("https://ghcr.io/v2/")) {
        return new Response(JSON.stringify({ tags }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;
  }

  test("only considers dev builds of the regular image for the regular image", async () => {
    process.env.LUDASH_APP_REPOSITORY = "TheDuffman85/linux-update-dashboard";
    process.env.LUDASH_APP_BRANCH = "dev";
    process.env.LUDASH_APP_VERSION = "dev-202603010101";
    delete process.env.LUDASH_IMAGE_VARIANT;
    // "dev-rootless" sorts after every "dev-<timestamp>" tag.
    mockGhcrTags([
      "latest", "latest-rootless", "dev", "dev-rootless", "dev-202603020304",
      "dev-202603090000-rootless", "2026.3.1-rootless",
    ]);

    const { getAppUpdateStatus } = await importFreshAppUpdateService();
    const result = await getAppUpdateStatus(true);

    expect(result.updateAvailable).toBe(true);
    expect(result.remoteVersion).toBe("202603020304");
  });

  test("only announces a dev build to the rootless image once its rootless image is published", async () => {
    process.env.LUDASH_APP_REPOSITORY = "TheDuffman85/linux-update-dashboard";
    process.env.LUDASH_APP_BRANCH = "dev";
    process.env.LUDASH_APP_VERSION = "dev-202603010101";
    process.env.LUDASH_IMAGE_VARIANT = "rootless";

    // The regular image of a newer build is there, its rootless image is not.
    mockGhcrTags(["dev", "dev-rootless", "dev-202603010101", "dev-202603010101-rootless", "dev-202603020304"]);
    let { getAppUpdateStatus } = await importFreshAppUpdateService();
    let result = await getAppUpdateStatus(true);
    expect(result.updateAvailable).toBe(false);
    expect(result.remoteVersion).toBe("202603010101");

    mockGhcrTags([
      "dev", "dev-rootless", "dev-202603010101", "dev-202603010101-rootless",
      "dev-202603020304", "dev-202603020304-rootless",
    ]);
    ({ getAppUpdateStatus } = await importFreshAppUpdateService());
    result = await getAppUpdateStatus(true);
    expect(result.updateAvailable).toBe(true);
    expect(result.currentVersion).toBe("dev-202603010101");
    expect(result.remoteVersion).toBe("202603020304");
  });

  test("uses a local dev identifier when running on dev without an injected app version", async () => {
    process.env.LUDASH_APP_REPOSITORY = "TheDuffman85/linux-update-dashboard";
    process.env.LUDASH_APP_BRANCH = "dev";
    delete process.env.LUDASH_APP_VERSION;
    delete process.env.VITE_APP_VERSION;

    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.startsWith("https://ghcr.io/token")) {
        return new Response(JSON.stringify({ token: "ghcr-token" }), {
          status: 200,
        });
      }
      if (url.startsWith("https://ghcr.io/v2/")) {
        return new Response(
          JSON.stringify({
            tags: ["latest", "dev", "dev-200001010000"],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const { getAppUpdateStatus, getCurrentAppVersionInfo } = await importFreshAppUpdateService();
    const versionInfo = getCurrentAppVersionInfo();
    const result = await getAppUpdateStatus(true);

    expect(versionInfo.currentBranch).toBe("dev");
    expect(versionInfo.currentVersion).toMatch(/^dev-\d{12}$/);
    expect(result.currentVersion).toMatch(/^dev-\d{12}$/);
    expect(result.currentBranch).toBe("dev");
    expect(result.remoteVersion).toBe("200001010000");
    expect(result.updateAvailable).toBe(false);
  });

  test("still resolves release metadata when app version env is missing", async () => {
    process.env.LUDASH_APP_REPOSITORY = "TheDuffman85/linux-update-dashboard";
    process.env.LUDASH_APP_BRANCH = "main";
    delete process.env.LUDASH_APP_VERSION;
    delete process.env.VITE_APP_VERSION;

    globalThis.fetch = (async (input) => {
      const url = String(input);
      expect(url).toContain("/releases/latest");
      return new Response(
        JSON.stringify({
          tag_name: "2026.3.99",
          html_url:
            "https://github.com/TheDuffman85/linux-update-dashboard/releases/tag/2026.3.99",
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const { getAppUpdateStatus } = await importFreshAppUpdateService();
    const result = await getAppUpdateStatus(true);

    expect(result.currentVersion).toBeTruthy();
    expect(result.remoteVersion).toBe("2026.3.99");
    expect(result.releaseUrl).toContain("/releases/tag/2026.3.99");
  });
});
