import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { apiTokens, users } from "../../server/db/schema";
import scriptsRoutes from "../../server/routes/scripts";
import { authMiddleware } from "../../server/middleware/auth";
import { hashToken } from "../../server/auth/api-token";
import { initEncryptor } from "../../server/security";
import { createApp } from "../../server/app";
import { createCustomPackageManager, createScript } from "../../server/services/script-service";

describe("scripts routes security", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-scripts-routes-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function createBearerToken(): Promise<string> {
    const token = `ludash_${randomBytes(32).toString("hex")}`;
    const user = getDb().insert(users).values({
      username: "api-user",
      passwordHash: "unused",
      isAdmin: 1,
    }).returning({ id: users.id }).get();
    getDb().insert(apiTokens).values({
      userId: user.id,
      name: "writer",
      tokenHash: await hashToken(token),
      permissions: '["updates:check","updates:apply","systems:organize","systems:remove"]',
    }).run();
    return token;
  }

  test("direct route usage still lists scripts for session-authenticated callers", async () => {
    const app = new Hono();
    app.route("/api/scripts", scriptsRoutes);

    const res = await app.request("/api/scripts");

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scripts.some((script: { id: string }) => script.id === "builtin:apt:check_updates")).toBe(true);
    expect(body.operationProfiles).toContainEqual(expect.objectContaining({
      operation: "check_updates",
      outputConsumer: expect.stringContaining("custom parsers read one selected step"),
    }));
  });

  test("package manager export response normalizes parser config to each script operation", async () => {
    createCustomPackageManager({ name: "hermes", label: "Hermes Agent" });
    createScript({
      name: "Check Hermes Agent Updates",
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "hermes",
      steps: [{ label: "Checking Hermes release manifest", command: "echo hermes-agent 1.0 -> 1.1" }],
      parserConfig: {
        updateRegex: "^(?<packageName>hermes-agent)\\s+(?<currentVersion>\\S+)\\s+->\\s+(?<newVersion>\\S+)$",
        installedPackageRegex: "^(?<packageName>hermes-agent)\\s+(?<currentVersion>\\S+)$",
        successExitCodes: [0],
      },
    });
    createScript({
      name: "List Installed Hermes Agent",
      type: "package_manager",
      operation: "list_installed_packages",
      pkgManager: "hermes",
      steps: [{ label: "Listing installed Hermes agent", command: "echo hermes-agent 1.0" }],
      parserConfig: {
        updateRegex: "^(?<packageName>hermes-agent)\\s+(?<currentVersion>\\S+)\\s+->\\s+(?<newVersion>\\S+)$",
        installedPackageRegex: "^(?<packageName>hermes-agent)\\s+(?<currentVersion>\\S+)$",
        successExitCodes: [0],
      },
    });
    const app = new Hono();
    app.route("/api/scripts", scriptsRoutes);

    const res = await app.request("/api/scripts/package-managers/hermes/export");

    expect(res.status).toBe(200);
    const body = await res.json();
    const checkScript = body.scripts.find((script: { operation: string }) => script.operation === "check_updates");
    const listScript = body.scripts.find((script: { operation: string }) => script.operation === "list_installed_packages");
    expect(checkScript.parserConfig).toEqual({
      updateRegex: "^(?<packageName>hermes-agent)\\s+(?<currentVersion>\\S+)\\s+->\\s+(?<newVersion>\\S+)$",
      successExitCodes: [0],
    });
    expect(listScript.parserConfig).toEqual({
      installedPackageRegex: "^(?<packageName>hermes-agent)\\s+(?<currentVersion>\\S+)$",
      successExitCodes: [0],
    });
  });

  test("package manager update rejects an invalid default of a built-in entry and keeps the stored one", async () => {
    const app = new Hono();
    app.route("/api/scripts", scriptsRoutes);
    const update = (...configEntries: unknown[]) => app.request("/api/scripts/package-managers/docker", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ configEntries }),
    });
    const watchtowerArgs = async () => {
      const { packageManagers } = await (await app.request("/api/scripts")).json();
      return packageManagers.find((manager: { name: string }) => manager.name === "docker")
        .configEntries.find((entry: { key: string }) => entry.key === "watchtowerArgs").defaultValue;
    };
    const valid = { key: "watchtowerArgs", defaultValue: "--disable-containers=db" };
    expect((await update(valid)).status).toBe(200);

    for (const defaultValue of [1, null, undefined, false, ["--cleanup"], {}]) {
      for (const entries of [[{ key: "watchtowerArgs", defaultValue }], [valid, { key: "watchtowerArgs", defaultValue, builtin: true }]]) {
        const res = await update(...entries);
        expect(res.status, JSON.stringify(entries)).toBe(400);
        expect((await res.json()).error).toBe("The defaultValue of watchtowerArgs must be a string");
        expect(await watchtowerArgs()).toBe("--disable-containers=db");
      }
    }
    expect((await update({ key: "watchtowerArgs", defaultValue: "" })).status).toBe(200);
    expect(await watchtowerArgs()).toBe("");
  });

  test("package manager import route rejects existing manager keys", async () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    const app = new Hono();
    app.route("/api/scripts", scriptsRoutes);

    const res = await app.request("/api/scripts/package-managers/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        format: "ludash.custom-package-manager.v1",
        exportedAt: "2026-06-07T00:00:00.000Z",
        packageManager: {
          name: "brewlinux",
          label: "Linuxbrew import",
          parserConfig: null,
          configEntries: [],
        },
        scripts: [
          {
            name: "Detect Linuxbrew",
            description: null,
            type: "package_manager",
            operation: "detect",
            pkgManager: "brewlinux",
            isDefault: true,
            steps: [{ label: "Detect", command: "command -v brew && echo found" }],
            parserConfig: null,
            systemInfoConfig: null,
            sourceScriptId: null,
          },
        ],
      }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Package manager key "brewlinux" already exists. Choose a different key.',
    });
  });

  test("package manager import route replaces existing custom managers when asked", async () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    const kept = createScript({
      name: "Local tweak",
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "brewlinux",
      steps: [{ label: "Check", command: "brew outdated" }],
    });
    const overwritten = createScript({
      name: "Detect Linuxbrew",
      type: "package_manager",
      operation: "detect",
      pkgManager: "brewlinux",
      steps: [{ label: "Detect", command: "old detect" }],
    });
    const app = new Hono();
    app.route("/api/scripts", scriptsRoutes);
    const bundle = (name: string) => ({
      format: "ludash.custom-package-manager.v1",
      exportedAt: "2026-06-07T00:00:00.000Z",
      packageManager: { name, label: "Linuxbrew import", parserConfig: null, configEntries: [] },
      scripts: [
        {
          name: "Detect Linuxbrew",
          description: null,
          type: "package_manager",
          operation: "detect",
          pkgManager: name,
          isDefault: true,
          steps: [{ label: "Detect", command: "command -v brew && echo found" }],
          parserConfig: null,
          systemInfoConfig: null,
          sourceScriptId: null,
        },
        {
          name: "Upgrade Linuxbrew",
          description: null,
          type: "package_manager",
          operation: "upgrade_all",
          pkgManager: name,
          isDefault: false,
          steps: [{ label: "Upgrade", command: "brew upgrade" }],
          parserConfig: null,
          systemInfoConfig: null,
          sourceScriptId: null,
        },
      ],
    });

    const res = await app.request("/api/scripts/package-managers/import?replace=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle("brewlinux")),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      manager: { name: "brewlinux", label: "Linuxbrew import" },
      createdScripts: 1,
      updatedScripts: 1,
    });
    expect(body.scripts[0]).toMatchObject({
      id: overwritten.id,
      steps: [{ label: "Detect", command: "command -v brew && echo found" }],
    });
    const listed = await (await app.request("/api/scripts")).json();
    expect(listed.scripts.some((script: { id: string }) => script.id === kept.id)).toBe(true);

    const builtinRes = await app.request("/api/scripts/package-managers/import?replace=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle("apt")),
    });
    expect(builtinRes.status).toBe(409);
    expect(await builtinRes.json()).toEqual({
      error: 'Package manager key "apt" belongs to a built-in package manager. Choose a different key.',
    });
  });

  test("package manager replace leaves the existing manager untouched when a script is invalid", async () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    const app = new Hono();
    app.route("/api/scripts", scriptsRoutes);

    const res = await app.request("/api/scripts/package-managers/import?replace=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        format: "ludash.custom-package-manager.v1",
        exportedAt: "2026-06-07T00:00:00.000Z",
        packageManager: { name: "brewlinux", label: "Linuxbrew import", parserConfig: null, configEntries: [] },
        scripts: [
          {
            name: "Broken",
            description: null,
            type: "package_manager",
            operation: "detect",
            pkgManager: "brewlinux",
            isDefault: false,
            steps: [],
            parserConfig: null,
            systemInfoConfig: null,
            sourceScriptId: null,
          },
        ],
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "steps must include at least one command" });
    const listed = await (await app.request("/api/scripts")).json();
    expect(listed.packageManagers.find((manager: { name: string }) => manager.name === "brewlinux"))
      .toMatchObject({ label: "Linuxbrew" });
  });

  test("full app stack blocks unauthenticated script access", async () => {
    getDb().insert(users).values({
      username: "browser-user",
      passwordHash: "unused",
      isAdmin: 1,
    }).run();

    const res = await createApp().request("/api/scripts");

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
  });

  test("bearer tokens cannot access scripts endpoints", async () => {
    const token = await createBearerToken();
    const app = new Hono();
    app.use("/api/*", authMiddleware);
    app.route("/api/scripts", scriptsRoutes);
    const headers = {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const incoming = {
      socket: {
        remoteAddress: "127.0.0.1",
        remotePort: 12345,
        remoteFamily: "IPv4",
      },
    };

    const requests = [
      app.request("/api/scripts", { headers }, { incoming }),
      app.request("/api/scripts", {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      }, { incoming }),
      app.request("/api/scripts/custom:1", {
        method: "PUT",
        headers,
        body: JSON.stringify({}),
      }, { incoming }),
      app.request("/api/scripts/custom:1", { method: "DELETE", headers }, { incoming }),
      app.request("/api/scripts/format", {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "echo ok" }),
      }, { incoming }),
      app.request("/api/scripts/validate-parser", {
        method: "POST",
        headers,
        body: JSON.stringify({ output: "", parserConfig: {} }),
      }, { incoming }),
      app.request("/api/scripts/package-managers/brewlinux/export", { headers }, { incoming }),
      app.request("/api/scripts/package-managers/import", {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      }, { incoming }),
    ];

    for (const res of await Promise.all(requests)) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: "API tokens cannot access management endpoints",
      });
    }
  });
});
