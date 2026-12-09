import { afterEach, describe, expect, test } from "vitest";
import { Hono } from "hono";
import { config, parseTrustedProxyHops } from "../../server/config";
import {
  __testing as requestSecurityTesting,
  getClientIp,
  getKnownPublicOrigin,
  getTrustedPublicOrigin,
  isTrustedReturnOrigin,
  rememberTrustedPublicOrigin,
} from "../../server/request-security";

describe("request security helpers", () => {
  afterEach(() => {
    requestSecurityTesting.resetKnownPublicOrigin();
  });

  test("trusted return origin allows loopback dev origins", () => {
    expect(isTrustedReturnOrigin("http://localhost:5173", "http://localhost:3001")).toBe(true);
    expect(isTrustedReturnOrigin("http://127.0.0.1:4173", "http://localhost:3001")).toBe(true);
  });

  test("trusted return origin rejects unrelated origins when base URL is set", () => {
    const prev = process.env.LUDASH_BASE_URL;
    process.env.LUDASH_BASE_URL = "https://my-app.example.com";
    try {
      expect(
        isTrustedReturnOrigin("https://evil.example.com", "https://evil.example.com"),
      ).toBe(false);
      expect(
        isTrustedReturnOrigin("https://my-app.example.com", "http://localhost:3001"),
      ).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.LUDASH_BASE_URL;
      else process.env.LUDASH_BASE_URL = prev;
    }
  });

  test("trusted return origin only accepts the request's host without explicit base URL", () => {
    const prev = process.env.LUDASH_BASE_URL;
    delete process.env.LUDASH_BASE_URL;
    try {
      // A Referer from another site must not become the post-login redirect.
      expect(
        isTrustedReturnOrigin("https://evil.example.com", "https://dashboard.example.com"),
      ).toBe(false);
      expect(
        isTrustedReturnOrigin("https://dashboard.example.com", "https://dashboard.example.com"),
      ).toBe(true);
      // Behind a TLS-terminating proxy the app may see http while browsers use https.
      expect(
        isTrustedReturnOrigin("https://dashboard.example.com", "http://dashboard.example.com"),
      ).toBe(true);
      expect(
        isTrustedReturnOrigin("http://localhost:5173", "https://dashboard.example.com"),
      ).toBe(false);
      expect(
        isTrustedReturnOrigin("javascript:alert(1)", "https://dashboard.example.com"),
      ).toBe(false);
    } finally {
      if (prev !== undefined) process.env.LUDASH_BASE_URL = prev;
    }
  });

  test("trusted public origin prefers request host when base URL is unset", async () => {
    const prev = process.env.LUDASH_BASE_URL;
    delete process.env.LUDASH_BASE_URL;
    try {
      const app = new Hono();
      app.get("/origin", (c) => c.text(getTrustedPublicOrigin(c)));

      const res = await app.request("https://dashboard.example.com/origin", {
        headers: {
          host: "dashboard.example.com",
          referer: "https://idp.example.com/auth",
        },
      });

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("https://dashboard.example.com");
    } finally {
      if (prev !== undefined) process.env.LUDASH_BASE_URL = prev;
    }
  });

  test("trusted public origin keeps same-host referer scheme when base URL is unset", async () => {
    const prev = process.env.LUDASH_BASE_URL;
    delete process.env.LUDASH_BASE_URL;
    try {
      const app = new Hono();
      app.get("/origin", (c) => c.text(getTrustedPublicOrigin(c)));

      const res = await app.request("http://dashboard.example.com/origin", {
        headers: {
          host: "dashboard.example.com",
          referer: "https://dashboard.example.com/login",
        },
      });

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("https://dashboard.example.com");
    } finally {
      if (prev !== undefined) process.env.LUDASH_BASE_URL = prev;
    }
  });

  test("known public origin prefers remembered external origin over later loopback requests", () => {
    const prev = process.env.LUDASH_BASE_URL;
    delete process.env.LUDASH_BASE_URL;
    try {
      expect(rememberTrustedPublicOrigin("https://dashboard.example.com")).toBe(true);
      expect(getKnownPublicOrigin()).toBe("https://dashboard.example.com");

      expect(rememberTrustedPublicOrigin("http://localhost:3001")).toBe(false);
      expect(getKnownPublicOrigin()).toBe("https://dashboard.example.com");
    } finally {
      if (prev !== undefined) process.env.LUDASH_BASE_URL = prev;
    }
  });

  test("known public origin uses explicit base URL when configured", () => {
    const prev = process.env.LUDASH_BASE_URL;
    process.env.LUDASH_BASE_URL = "https://linux-update-dashboard.i.tausend.me";
    try {
      rememberTrustedPublicOrigin("https://dashboard.example.com");
      expect(getKnownPublicOrigin()).toBe("https://linux-update-dashboard.i.tausend.me");
    } finally {
      if (prev === undefined) delete process.env.LUDASH_BASE_URL;
      else process.env.LUDASH_BASE_URL = prev;
    }
  });

  describe("client IP behind trusted proxies", () => {
    const saved = { trustProxy: config.trustProxy, hops: config.trustedProxyHops };
    afterEach(() => {
      config.trustProxy = saved.trustProxy;
      config.trustedProxyHops = saved.hops;
    });

    async function clientIp(headers: Record<string, string>): Promise<string> {
      const app = new Hono();
      app.get("/ip", (c) => c.text(getClientIp(c) ?? ""));
      const res = await app.request("/ip", { headers }, {
        incoming: { socket: { remoteAddress: "10.0.0.2", remotePort: 1, remoteFamily: "IPv4" } },
      });
      return res.text();
    }

    test("reads the entry the proxy appended, not one the client sent", async () => {
      config.trustProxy = true;
      config.trustedProxyHops = 1;
      expect(await clientIp({ "x-forwarded-for": "1.2.3.4, 203.0.113.7" })).toBe("203.0.113.7");
      expect(await clientIp({ "x-forwarded-for": "203.0.113.7" })).toBe("203.0.113.7");
    });

    test("counts back one entry per trusted proxy", async () => {
      config.trustProxy = true;
      config.trustedProxyHops = 2;
      expect(
        await clientIp({ "x-forwarded-for": "1.2.3.4, 203.0.113.7, 198.51.100.1" }),
      ).toBe("203.0.113.7");
      // Fewer entries than proxies: the leftmost is the best there is.
      expect(await clientIp({ "x-forwarded-for": "203.0.113.7" })).toBe("203.0.113.7");
    });

    test("ignores forwarded headers unless the proxy is trusted", async () => {
      config.trustProxy = false;
      config.trustedProxyHops = 0;
      expect(await clientIp({ "x-forwarded-for": "203.0.113.7" })).toBe("10.0.0.2");
    });

    test("parses LUDASH_TRUST_PROXY", () => {
      expect(parseTrustedProxyHops(undefined)).toBe(0);
      expect(parseTrustedProxyHops("false")).toBe(0);
      expect(parseTrustedProxyHops("true")).toBe(1);
      expect(parseTrustedProxyHops(" TRUE ")).toBe(1);
      expect(parseTrustedProxyHops("2")).toBe(2);
      expect(parseTrustedProxyHops("0")).toBe(0);
      expect(parseTrustedProxyHops("-1")).toBe(0);
    });
  });
});
