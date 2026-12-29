import { makeNotificationPayload } from "../helpers/notification-payload";
import { afterEach, describe, expect, test, vi } from "vitest";
import { __testing as requestSecurityTesting, rememberTrustedPublicOrigin } from "../../server/request-security";
import * as i18n from "../../server/services/i18n";
import { buildNtfyActionHeader, ntfyProvider, sanitizeNtfyActionLabel } from "../../server/services/notifications/ntfy";

describe("ntfy provider validation", () => {
  test("rejects invalid URL format", () => {
    const result = ntfyProvider.validateConfig({
      ntfyUrl: "not-a-url",
      ntfyTopic: "updates",
    });
    expect(result).toContain("Invalid URL");
  });

  test("rejects non-http(s) URL", () => {
    const result = ntfyProvider.validateConfig({
      ntfyUrl: "ftp://example.com",
      ntfyTopic: "updates",
    });
    expect(result).toContain("http or https");
  });

  test("rejects invalid topic characters", () => {
    const result = ntfyProvider.validateConfig({
      ntfyUrl: "https://ntfy.sh",
      ntfyTopic: "bad topic!",
    });
    expect(result).toContain("topic must only contain");
  });

  test("accepts valid config with private IP", () => {
    const result = ntfyProvider.validateConfig({
      ntfyUrl: "http://192.168.1.100",
      ntfyTopic: "updates",
    });
    expect(result).toBeNull();
  });

  test("accepts valid config with public URL", () => {
    const result = ntfyProvider.validateConfig({
      ntfyUrl: "https://ntfy.sh",
      ntfyTopic: "my-topic",
    });
    expect(result).toBeNull();
  });

  test("accepts valid priority override", () => {
    const result = ntfyProvider.validateConfig({
      ntfyUrl: "https://ntfy.sh",
      ntfyTopic: "my-topic",
      ntfyPriorityOverride: "auto",
    });
    expect(result).toBeNull();
  });

  test("rejects unsupported config keys", () => {
    const result = ntfyProvider.validateConfig({
      ntfyUrl: "https://ntfy.sh",
      ntfyTopic: "my-topic",
      unsupportedKey: "value",
    });
    expect(result).toContain("Unsupported ntfy config key");
  });

  test("rejects invalid priority override", () => {
    const result = ntfyProvider.validateConfig({
      ntfyUrl: "https://ntfy.sh",
      ntfyTopic: "my-topic",
      ntfyPriorityOverride: "critical",
    });
    expect(result).toContain("ntfy priority override");
  });
});

/** Reads a header the way ntfy does. */
function decodeHeader(value: string | null): string {
  expect(value).toMatch(/^[\x20-\x7e]*$/);
  return value!.replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_match, encoded) => Buffer.from(encoded, "base64").toString("utf8"));
}

describe("ntfy provider sending", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    requestSecurityTesting.resetKnownPublicOrigin();
  });

  test("uses payload priority when override is automatic", async () => {
    let requestHeaders: Headers | undefined;
    globalThis.fetch = (async (_input, init) => {
      requestHeaders = init?.headers as Headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const result = await ntfyProvider.send(
      makeNotificationPayload({
        title: "Updates",
        body: "hello",
        priority: "high",
      }),
      {
        ntfyUrl: "https://ntfy.sh",
        ntfyTopic: "updates",
        ntfyPriorityOverride: "auto",
      }
    );

    expect(result.success).toBe(true);
    expect(new Headers(requestHeaders).get("Priority")).toBe("high");
  });

  test("applies priority override", async () => {
    let requestHeaders: Headers | undefined;
    globalThis.fetch = (async (_input, init) => {
      requestHeaders = init?.headers as Headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const result = await ntfyProvider.send(
      makeNotificationPayload({
        title: "Updates",
        body: "hello",
        priority: "default",
        tags: ["package"],
      }),
      {
        ntfyUrl: "https://ntfy.sh",
        ntfyTopic: "updates",
        ntfyPriorityOverride: "urgent",
      }
    );

    expect(result.success).toBe(true);
    const headers = new Headers(requestHeaders);
    expect(headers.get("Priority")).toBe("urgent");
    expect(headers.get("Tags")).toBe("package");
  });

  test("removes status emojis from the title", async () => {
    let requestHeaders: Headers | undefined;
    globalThis.fetch = (async (_input, init) => {
      requestHeaders = init?.headers as Headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const result = await ntfyProvider.send(
      makeNotificationPayload({
        title: "2 updates available (⏸️ 1 kept back)",
        body: "hello",
        priority: "default",
      }),
      {
        ntfyUrl: "https://ntfy.sh",
        ntfyTopic: "updates",
        ntfyPriorityOverride: "auto",
      }
    );

    expect(result.success).toBe(true);
    expect(new Headers(requestHeaders).get("Title")).toBe("2 updates available (1 kept back)");
  });

  test.each([
    ["⚠️ 9 Updates verfügbar (2 sicherheitsrelevant, 1 zurückgehalten)", "9 Updates verfügbar (2 sicherheitsrelevant, 1 zurückgehalten)"],
    ["Доступно 9 обновлений", "Доступно 9 обновлений"],
    ["9 个可用更新", "9 个可用更新"],
    ["Größe\r\nPriority: urgent", "Größe Priority: urgent"],
  ])("keeps the characters of the title %j", async (title, expected) => {
    let requestHeaders: Headers | undefined;
    globalThis.fetch = (async (_input, init) => {
      requestHeaders = init?.headers as Headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const result = await ntfyProvider.send(
      makeNotificationPayload({ title, body: "hello", priority: "default" }),
      { ntfyUrl: "https://ntfy.sh", ntfyTopic: "updates", ntfyPriorityOverride: "auto" }
    );

    expect(result.success).toBe(true);
    expect(decodeHeader(new Headers(requestHeaders).get("Title"))).toBe(expected);
  });

  test("keeps the characters of translated action labels", () => {
    vi.spyOn(i18n, "getServerTranslator").mockReturnValue((() => "LUD öffnen, jetzt") as any);
    const header = buildNtfyActionHeader(makeNotificationPayload({ title: "Updates", body: "hello" }));
    expect(decodeHeader(header)).toMatch(/^view, LUD öffnen jetzt, https?:\/\/\S+$/);
    // Servers before ntfy 2.6.2 do not decode this header, but must still find its parts.
    expect(header).toMatch(/^view, =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=, https?:\/\/\S+$/);
  });

  test("sanitizes action labels for the ntfy Actions header", () => {
    expect(sanitizeNtfyActionLabel("Linux Update Dashboard öffnen, jetzt")).toBe(
      "Linux Update Dashboard öffnen jetzt"
    );

    const header = buildNtfyActionHeader({
      title: "Updates",
      body: "hello",
      priority: "default",
      event: {
        title: "Updates",
        body: "hello",
        priority: "default",
        tags: [],
        sentAt: "2026-06-18T12:00:00.000Z",
        eventTypes: ["appUpdates"],
        totals: {
          systemsWithUpdates: 0,
          totalUpdates: 0,
          totalSecurity: 0,
          totalKeptBack: 0,
          unreachableSystems: 0,
        },
        updates: [],
        unreachable: [],
        appUpdate: {
          currentVersion: "2026.6.1",
          currentBranch: "main",
          remoteVersion: "2026.6.2",
          releaseUrl: null,
          repoUrl: "https://github.com/TheDuffman85/linux-update-dashboard",
        },
      },
    });

    expect(header).toBe("view, Open repo, https://github.com/TheDuffman85/linux-update-dashboard");
    expect(/^[\x20-\x7e]+$/.test(header)).toBe(true);
  });

  test("adds a click header that opens the dashboard root", async () => {
    const previousBaseUrl = process.env.LUDASH_BASE_URL;
    delete process.env.LUDASH_BASE_URL;

    let requestHeaders: Headers | undefined;
    try {
      globalThis.fetch = (async (_input, init) => {
        requestHeaders = init?.headers as Headers;
        return new Response("", { status: 200 });
      }) as typeof fetch;

      rememberTrustedPublicOrigin("https://dashboard.example.com");

      const result = await ntfyProvider.send(
        makeNotificationPayload({
          title: "Updates",
          body: "hello",
          priority: "default",
        }),
        {
          ntfyUrl: "https://ntfy.sh",
          ntfyTopic: "updates",
          ntfyPriorityOverride: "auto",
        }
      );

      expect(result.success).toBe(true);
      expect(new Headers(requestHeaders).get("Click")).toBe("https://dashboard.example.com/");
      expect(new Headers(requestHeaders).get("Actions")).toBe(
        "view, Open LUD, https://dashboard.example.com/"
      );
    } finally {
      if (previousBaseUrl === undefined) delete process.env.LUDASH_BASE_URL;
      else process.env.LUDASH_BASE_URL = previousBaseUrl;
    }
  });

  test("uses the application release URL as the click header for app updates", async () => {
    let requestHeaders: Headers | undefined;
    globalThis.fetch = (async (_input, init) => {
      requestHeaders = init?.headers as Headers;
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const result = await ntfyProvider.send(
      makeNotificationPayload({
        title: "Application update available",
        body: "Linux Update Dashboard: v2026.3.1 -> v2026.3.2",
        priority: "default",
        tags: ["arrow_up"],
        event: {
          title: "Application update available",
          body: "Linux Update Dashboard: v2026.3.1 -> v2026.3.2",
          priority: "default",
          tags: ["arrow_up"],
          sentAt: "2026-03-19T12:00:00.000Z",
          eventTypes: ["appUpdates"],
          totals: {
            systemsWithUpdates: 0,
            totalUpdates: 0,
            totalSecurity: 0,
            totalKeptBack: 0,
            unreachableSystems: 0,
          },
          updates: [],
          unreachable: [],
          appUpdate: {
            currentVersion: "2026.3.1",
            currentBranch: "main",
            remoteVersion: "2026.3.2",
            releaseUrl: "https://github.com/TheDuffman85/linux-update-dashboard/releases/tag/2026.3.2",
            repoUrl: "https://github.com/TheDuffman85/linux-update-dashboard",
          },
        },
      }),
      {
        ntfyUrl: "https://ntfy.sh",
        ntfyTopic: "updates",
        ntfyPriorityOverride: "auto",
      }
    );

    expect(result.success).toBe(true);
    expect(new Headers(requestHeaders).get("Click")).toBe(
      "https://github.com/TheDuffman85/linux-update-dashboard/releases/tag/2026.3.2"
    );
    expect(new Headers(requestHeaders).get("Actions")).toBe(
      "view, Open release, https://github.com/TheDuffman85/linux-update-dashboard/releases/tag/2026.3.2"
    );
  });
});
