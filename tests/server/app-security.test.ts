import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { closeDatabase, initDatabase } from "../../server/db";
import { createApp } from "../../server/app";
import { initSession } from "../../server/auth/session";
import { initEncryptor } from "../../server/security";
import { getAppLogo, saveAppLogo } from "../../server/services/branding-service";
import {
  __testing as requestSecurityTesting,
  getKnownPublicOrigin,
} from "../../server/request-security";

function cookiePair(header: string | null, name: string): string {
  return (
    header
      ?.split(/,(?=\s*ludash_)/)
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${name}=`))
      ?.split(";")[0] ?? ""
  );
}

const CSRF = "test-csrf-token";
const csrfHeaders = { cookie: `ludash_csrf=${CSRF}`, "x-csrf-token": CSRF };

/** Creates the first account and returns its session cookie. */
async function signedInCookie(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await app.request(
    "/api/auth/setup",
    {
      method: "POST",
      headers: { ...csrfHeaders, "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "Password1" }),
    },
    { incoming },
  );
  expect(res.status).toBe(200);
  return cookiePair(res.headers.get("set-cookie"), "ludash_session");
}

const incoming = {
  socket: {
    remoteAddress: "127.0.0.1",
    remotePort: 12345,
    remoteFamily: "IPv4",
  },
};

describe("API security middleware", () => {
  let tempDir: string;
  let prevBaseUrl: string | undefined;

  beforeEach(() => {
    prevBaseUrl = process.env.LUDASH_BASE_URL;
    delete process.env.LUDASH_BASE_URL;
    requestSecurityTesting.resetKnownPublicOrigin();
    tempDir = mkdtempSync(join(tmpdir(), "ludash-app-security-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initSession("app-security-test-secret");
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    if (prevBaseUrl === undefined) delete process.env.LUDASH_BASE_URL;
    else process.env.LUDASH_BASE_URL = prevBaseUrl;
    requestSecurityTesting.resetKnownPublicOrigin();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("adds CSP and no-store headers to API responses", async () => {
    const response = await createApp().request("/api/health", {}, { incoming });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'self'",
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  test("keeps the strict CSP and caching of the public branding logo", async () => {
    saveAppLogo({
      contentType: "image/svg+xml",
      data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    });
    const version = getAppLogo()?.version;

    const response = await createApp().request(
      `/api/settings/public/logo?v=${version}`,
      {},
      { incoming },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
    );
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("rejects cross-origin API mutations before CSRF handling", async () => {
    const response = await createApp().request(
      "http://localhost:3001/api/auth/login",
      {
        method: "POST",
        headers: {
          origin: "https://attacker.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ username: "admin", password: "Password1" }),
      },
      { incoming },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Cross-origin request rejected",
    });
  });

  test("rejects API request bodies larger than one MiB", async () => {
    const response = await createApp().request(
      "/api/auth/login",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(1024 * 1024 + 1),
      },
      { incoming },
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "Request body is too large",
    });
  });
  test("rejects cross-origin WebSocket upgrades", async () => {
    const response = await createApp().request(
      "http://localhost:3001/api/ws/systems/1/output",
      {
        headers: {
          host: "localhost:3001",
          upgrade: "websocket",
          origin: "http://localhost:8080",
        },
      },
      { incoming },
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Cross-origin request rejected",
    });
  });

  test("only signed-in browser sessions set the remembered public origin", async () => {
    const app = createApp();
    const sessionCookie = await signedInCookie(app);

    const anonymous = await app.request(
      "http://evil.example/api/systems",
      { headers: { host: "evil.example" } },
      { incoming },
    );
    expect(anonymous.status).toBe(401);
    expect(getKnownPublicOrigin()).not.toBe("http://evil.example");

    const signedIn = await app.request(
      "http://dashboard.example.com/api/systems",
      { headers: { host: "dashboard.example.com", cookie: sessionCookie } },
      { incoming },
    );
    expect(signedIn.status).toBe(200);
    expect(getKnownPublicOrigin()).toBe("http://dashboard.example.com");
  });

  test("logout ends the session for copies of its token too", async () => {
    const app = createApp();
    const sessionCookie = await signedInCookie(app);
    const me = () =>
      app.request("/api/auth/me", { headers: { cookie: sessionCookie } }, { incoming });
    expect((await me()).status).toBe(200);

    const logout = await app.request(
      "/api/auth/logout",
      {
        method: "POST",
        headers: { ...csrfHeaders, cookie: `${csrfHeaders.cookie}; ${sessionCookie}` },
      },
      { incoming },
    );
    expect(logout.status).toBe(200);

    expect((await me()).status).toBe(401);
    const systemsRes = await app.request(
      "/api/systems",
      { headers: { cookie: sessionCookie } },
      { incoming },
    );
    expect(systemsRes.status).toBe(401);

    const login = await app.request(
      "/api/auth/login",
      {
        method: "POST",
        headers: { ...csrfHeaders, "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "Password1" }),
      },
      { incoming },
    );
    expect(login.status).toBe(200);
    const newCookie = cookiePair(login.headers.get("set-cookie"), "ludash_session");
    const newMe = await app.request("/api/auth/me", { headers: { cookie: newCookie } }, { incoming });
    expect(newMe.status).toBe(200);
  });

  test("answers malformed passkey sign-in bodies with 400", async () => {
    const response = await createApp().request(
      "/api/auth/webauthn/login/verify",
      {
        method: "POST",
        headers: { ...csrfHeaders, "content-type": "application/json" },
        body: "{not json",
      },
      { incoming },
    );
    expect(response.status).toBe(400);
  });
});
