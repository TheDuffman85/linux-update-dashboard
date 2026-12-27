import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { apiTokens, credentials, dashboardGroups, systems, users } from "../../server/db/schema";
import credentialsRoutes from "../../server/routes/credentials";
import systemsRoutes from "../../server/routes/systems";
import tokensRoutes from "../../server/routes/api-tokens";
import updatesRoutes from "../../server/routes/updates";
import { createApp } from "../../server/app";
import { authMiddleware, MANAGEMENT_PREFIXES } from "../../server/middleware/auth";
import { hashToken } from "../../server/auth/api-token";
import { TOKEN_WRITE_RULES, findTokenWriteRule } from "../../server/auth/api-token-access";
import { getEncryptor, initEncryptor } from "../../server/security";
import { getSystemOverrides, setSystemOverrides } from "../../server/services/script-service";
import { initSSHManager } from "../../server/ssh/connection";
import { logger } from "../../server/logger";
import { API_TOKEN_PERMISSIONS, parseApiTokenPermissions } from "../../shared/api-token-permissions";

vi.mock("../../server/generated/distro-lifecycle-data.json", async () => ({
  default: { catalog: (await import("../fixtures/distro-lifecycle-catalog.json")).default },
}));

const incoming = {
  socket: { remoteAddress: "127.0.0.1", remotePort: 12345, remoteFamily: "IPv4" },
};

const MIGRATED_READ_WRITE = ["updates:check", "updates:apply", "systems:organize", "systems:remove"];

const HOST_KEY_CHALLENGE = {
  role: "target",
  host: "new.local",
  port: 22,
  algorithm: "ssh-ed25519",
  fingerprintSha256: "SHA256:abc",
  rawKey: "cmF3LWtleQ==",
};

describe("API token permissions", () => {
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-token-permissions-test-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    app = new Hono();
    app.use("/api/*", authMiddleware);
    app.route("/api/systems", systemsRoutes);
    app.route("/api/credentials", credentialsRoutes);
    app.route("/api", updatesRoutes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createOwner(role: "admin" | "read-only" = "admin"): number {
    return getDb().insert(users).values({
      username: `owner-${randomBytes(4).toString("hex")}`,
      passwordHash: "unused",
      isAdmin: role === "admin" ? 1 : 0,
      role,
    }).returning({ id: users.id }).get().id;
  }

  async function createToken(values: {
    permissions?: string;
    userId?: number;
  }): Promise<string> {
    const token = `ludash_${randomBytes(32).toString("hex")}`;
    getDb().insert(apiTokens).values({
      userId: values.userId ?? createOwner(),
      name: "test",
      tokenHash: await hashToken(token),
      permissions: values.permissions ?? "[]",
    }).run();
    return token;
  }

  function withPermissions(...permissions: string[]): Promise<string> {
    return createToken({ permissions: JSON.stringify(permissions) });
  }

  function createCredential(username = "root", apiAccess = 1): number {
    return getDb().insert(credentials).values({
      apiAccess,
      name: `Credential ${randomBytes(4).toString("hex")}`,
      kind: "usernamePassword",
      payload: JSON.stringify({
        username,
        password: getEncryptor().encrypt("secret"),
      }),
    }).returning({ id: credentials.id }).get().id;
  }

  function createSystem(credentialId: number, hostname = "existing.local"): number {
    return getDb().insert(systems).values({
      name: hostname,
      hostname,
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;
  }

  function send(token: string, method: string, path: string, body?: unknown) {
    return app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, { incoming });
  }

  function mockSsh() {
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    vi.spyOn(sshManager, "connect").mockRejectedValue(new Error("no connection in tests"));
    return sshManager;
  }

  describe("route table", () => {
    function listAppWriteRoutes() {
      return createApp().routes
        .filter((route) => !["ALL", "GET", "HEAD", "OPTIONS"].includes(route.method))
        .filter((route) => route.path.startsWith("/api/"))
        .filter((route) => !MANAGEMENT_PREFIXES.some((prefix) => route.path.startsWith(prefix)));
    }

    test("covers every state-changing route a token can reach", () => {
      const routes = listAppWriteRoutes();
      expect(routes.length).toBeGreaterThan(0);
      for (const route of routes) {
        expect(findTokenWriteRule(route.method, route.path)?.path, `${route.method} ${route.path}`)
          .toBe(route.path);
      }
    });

    test("has no rules for routes that do not exist", () => {
      const routes = listAppWriteRoutes().map((route) => `${route.method} ${route.path}`);
      for (const rule of TOKEN_WRITE_RULES) {
        expect(routes, `${rule.method} ${rule.path}`).toContain(`${rule.method} ${rule.path}`);
      }
    });

    test("resolves literal paths before parameterized ones", () => {
      expect(findTokenWriteRule("PUT", "/api/systems/reorder")?.path).toBe("/api/systems/reorder");
      expect(findTokenWriteRule("PUT", "/api/systems/12")?.path).toBe("/api/systems/:id");
      expect(findTokenWriteRule("PUT", "/api/systems/")).toBeUndefined();
    });
  });

  describe("parsing permissions", () => {
    test("returns known permissions in canonical order", () => {
      expect(parseApiTokenPermissions('["systems:edit","updates:check","systems:edit"]'))
        .toEqual(["updates:check", "systems:edit"]);
    });

    test("malformed or unknown stored values grant nothing", () => {
      expect(parseApiTokenPermissions("{not json")).toEqual([]);
      expect(parseApiTokenPermissions('"systems:add"')).toEqual([]);
      expect(parseApiTokenPermissions('["systems:everything"]')).toEqual([]);
    });
  });

  describe("migrating read-only and read/write tokens", () => {
    function createLegacyDatabase(path: string, withPermissionsColumn = false) {
      const legacy = new Database(path);
      legacy.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT);
        INSERT INTO users (username) VALUES ('admin');
        CREATE TABLE api_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT,
          token_hash TEXT NOT NULL UNIQUE,
          read_only INTEGER NOT NULL DEFAULT 1,
          ${withPermissionsColumn ? "permissions TEXT," : ""}
          expires_at TEXT,
          last_used_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO api_tokens (user_id, name, token_hash, read_only) VALUES (1, 'reader', 'hash-reader', 1);
        INSERT INTO api_tokens (user_id, name, token_hash, read_only) VALUES (1, 'writer', 'hash-writer', 0);
      `);
      return legacy;
    }

    function storedTokens() {
      return Object.fromEntries(
        getDb().select().from(apiTokens).all().map((row) => [row.name, parseApiTokenPermissions(row.permissions)]),
      );
    }

    test("read-only tokens get no permissions and read/write tokens the ones they had", () => {
      closeDatabase();
      const path = join(tempDir, "legacy.db");
      createLegacyDatabase(path).close();

      initDatabase(path);

      expect(storedTokens()).toEqual({ reader: [], writer: MIGRATED_READ_WRITE });
      const columns = getDb().all<{ name: string }>(sql`PRAGMA table_info(api_tokens)`).map((c) => c.name);
      expect(columns).toContain("permissions");
      expect(columns).not.toContain("read_only");
    });

    test("keeps chosen permissions from a database that already had the column", () => {
      closeDatabase();
      const path = join(tempDir, "legacy-permissions.db");
      const legacy = createLegacyDatabase(path, true);
      legacy.exec(`INSERT INTO api_tokens (user_id, name, token_hash, read_only, permissions)
        VALUES (1, 'custom', 'hash-custom', 0, '["systems:add"]')`);
      legacy.close();

      initDatabase(path);

      expect(storedTokens()).toEqual({
        reader: [],
        writer: MIGRATED_READ_WRITE,
        custom: ["systems:add"],
      });
    });

    test("does not change tokens when it starts again", () => {
      closeDatabase();
      const path = join(tempDir, "legacy-restart.db");
      createLegacyDatabase(path).close();
      initDatabase(path);
      getDb().update(apiTokens).set({ permissions: "[]" }).where(eq(apiTokens.name, "writer")).run();
      closeDatabase();

      initDatabase(path);

      expect(storedTokens()).toEqual({ reader: [], writer: [] });
    });
  });

  describe("enforcement", () => {
    test("migrated read/write tokens keep their access but cannot configure connections", async () => {
      const credentialId = createCredential();
      const systemId = createSystem(credentialId);
      const token = await withPermissions(...MIGRATED_READ_WRITE);

      const added = await send(token, "POST", "/api/systems", {
        name: "New", hostname: "new.local", credentialId,
      });
      expect(added.status).toBe(403);
      expect((await send(token, "PUT", `/api/systems/${systemId}`, {
        name: "Moved", hostname: "moved.local", credentialId,
      })).status).toBe(403);

      expect((await send(token, "POST", `/api/systems/${systemId}/dismiss-root-user-banner`)).status).toBe(200);
      expect((await send(token, "POST", `/api/systems/${systemId}/revoke-host-key`)).status).toBe(200);
      expect((await send(token, "DELETE", `/api/systems/${systemId}`)).status).toBe(200);
    });

    test("tokens without permissions can read but not write", async () => {
      const token = await createToken({});
      expect((await send(token, "GET", "/api/systems")).status).toBe(200);
      const res = await send(token, "POST", "/api/systems/1/check");
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "This token needs the updates:check permission" });
    });

    test("every token can read", async () => {
      const token = await withPermissions("updates:check");
      expect((await send(token, "GET", "/api/systems")).status).toBe(200);
    });

    test("a token only gets the permissions it holds", async () => {
      const systemId = createSystem(createCredential());
      const token = await withPermissions("systems:organize");

      expect((await send(token, "POST", `/api/systems/${systemId}/dismiss-root-user-banner`)).status).toBe(200);

      const check = await send(token, "POST", `/api/systems/${systemId}/check`);
      expect(check.status).toBe(403);
      expect(await check.json()).toEqual({ error: "This token needs the updates:check permission" });
      expect((await send(token, "POST", `/api/systems/${systemId}/upgrade`)).status).toBe(403);
      expect((await send(token, "POST", `/api/systems/${systemId}/reboot`)).status).toBe(403);
      expect((await send(token, "DELETE", `/api/systems/${systemId}`)).status).toBe(403);
    });

    test("a token that can only check cannot apply updates", async () => {
      const systemId = createSystem(createCredential());
      const token = await withPermissions("updates:check");
      const res = await send(token, "POST", `/api/systems/${systemId}/upgrade`);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "This token needs the updates:apply permission" });
    });

    test("unlisted routes are denied", async () => {
      const token = await withPermissions(...API_TOKEN_PERMISSIONS);
      const res = await send(token, "POST", "/api/systems/1/unknown");
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "API tokens cannot use this endpoint" });
    });

    test("no permission opens script overrides or repository sources", async () => {
      const systemId = createSystem(createCredential());
      const token = await withPermissions(...API_TOKEN_PERMISSIONS);

      const overrides = await send(token, "PUT", `/api/systems/${systemId}/script-overrides`, { scriptOverrides: {} });
      expect(overrides.status).toBe(403);
      expect(await overrides.json()).toEqual({ error: "API tokens cannot modify script overrides" });

      const managers = await send(token, "PUT", `/api/systems/${systemId}/package-managers`, { disabledPkgManagers: [] });
      expect(managers.status).toBe(403);
      expect(await managers.json()).toEqual({ error: "API tokens cannot modify package manager settings" });

      const sources = await send(token, "PUT", `/api/systems/${systemId}/repository-sources`, {});
      expect(sources.status).toBe(403);
      expect(await sources.json()).toEqual({ error: "API tokens cannot modify repository sources" });
    });

    test("management areas stay closed with every permission", async () => {
      const token = await withPermissions(...API_TOKEN_PERMISSIONS);
      for (const path of ["/api/tokens", "/api/users", "/api/settings"]) {
        const res = await send(token, "GET", path);
        expect(res.status, path).toBe(403);
      }
    });

    test("the owner's role caps a token's permissions", async () => {
      const token = await createToken({
        userId: createOwner("read-only"),
        permissions: JSON.stringify(["systems:add"]),
      });
      const res = await send(token, "POST", "/api/systems", {
        name: "New", hostname: "new.local", credentialId: createCredential(),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "This token needs the systems:add permission" });
    });
  });

  describe("adding systems", () => {
    test("adds a system through the host-key approval flow", async () => {
      const sshManager = mockSsh();
      const testConnection = vi.spyOn(sshManager, "testConnection")
        .mockResolvedValueOnce({
          success: false,
          message: "Host key approval required",
          hostKeyChallenges: [HOST_KEY_CHALLENGE],
        } as never)
        .mockResolvedValueOnce({ success: true, message: "Connected" } as never);
      const info = vi.spyOn(logger, "info");
      const credentialId = createCredential();
      const token = await withPermissions("systems:add");
      const connection = { hostname: "new.local", port: 22, credentialId };

      const challenged = await send(token, "POST", "/api/systems/test-connection", connection);
      expect(challenged.status).toBe(200);
      const challenge = await challenged.json() as {
        hostKeyChallenges: typeof HOST_KEY_CHALLENGE[];
        trustChallengeToken: string;
      };
      expect(challenge.hostKeyChallenges).toEqual([HOST_KEY_CHALLENGE]);

      const approved = await send(token, "POST", "/api/systems/test-connection", {
        ...connection,
        trustChallengeToken: challenge.trustChallengeToken,
        approvedHostKeys: challenge.hostKeyChallenges,
      });
      expect(approved.status).toBe(200);
      const { validatedConfigToken } = await approved.json() as { validatedConfigToken: string };
      expect(validatedConfigToken).toBeTruthy();
      expect(testConnection).toHaveBeenCalledTimes(2);

      const created = await send(token, "POST", "/api/systems", {
        ...connection,
        name: "New",
        validatedConfigToken,
      });
      expect(created.status).toBe(201);
      const { id } = await created.json() as { id: number };

      const stored = getDb().select().from(systems).where(eq(systems.id, id)).get();
      expect(stored?.hostname).toBe("new.local");
      expect(stored?.trustedHostKey).toBe(HOST_KEY_CHALLENGE.rawKey);
      expect(stored?.hostKeyVerificationEnabled).toBe(1);
      expect(info).toHaveBeenCalledWith("API token: system created", expect.objectContaining({ systemId: id }));
    });

    test.each([
      ["scriptOverrides", {}],
      ["scriptOverrideChanges", {}],
      ["customLinks", { linkIds: [] }],
      ["pkgManagerConfigs", {}],
      ["removedPkgManagers", ["snap"]],
      ["repositorySourceEditingEnabled", true],
    ])("rejects %s", async (field, value) => {
      const credentialId = createCredential();
      const token = await withPermissions("systems:add");
      const res = await send(token, "POST", "/api/systems", {
        name: "New", hostname: "new.local", credentialId, [field]: value,
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: `API tokens cannot set ${field}` });
      expect(getDb().select().from(systems).all()).toHaveLength(0);
    });

    test("cannot assign a password to a registry", async () => {
      const credentialId = createCredential();
      const token = await withPermissions("systems:add");
      const res = await send(token, "POST", "/api/systems", {
        name: "New", hostname: "new.local", credentialId,
        pkgManagerSecretRefs: { docker: { "registry:example.org": credentialId } },
      });
      expect(res.status).toBe(403);
    });

    test("does not copy registry logins from the source system", async () => {
      const credentialId = createCredential();
      const sourceSystemId = createSystem(credentialId);
      getDb().update(systems).set({
        pkgManagerSecretRefs: JSON.stringify({ docker: { "registry:ghcr.io": credentialId } }),
      }).where(eq(systems.id, sourceSystemId)).run();
      const token = await withPermissions("systems:add");
      const res = await send(token, "POST", "/api/systems", {
        name: "Copy", hostname: "copy.local", credentialId, sourceSystemId,
      });
      expect(res.status).toBe(201);
      const { id } = await res.json() as { id: number };
      expect(getDb().select().from(systems).where(eq(systems.id, id)).get()?.pkgManagerSecretRefs).toBeNull();
    });

    test("adding to a dashboard group also needs systems:organize", async () => {
      const credentialId = createCredential();
      const group = getDb().insert(dashboardGroups).values({ name: "Production", sortOrder: 0 }).returning().get();
      const body = {
        name: "New", hostname: "new.local", credentialId, hostKeyVerificationEnabled: false,
        checkForUpdates: false, dashboardGroupId: group.id,
      };

      const denied = await send(await withPermissions("systems:add"), "POST", "/api/systems", body);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({
        error: "This token needs the systems:organize permission to set dashboardGroupId",
      });
      expect(getDb().select().from(systems).all()).toHaveLength(0);

      const allowed = await send(await withPermissions("systems:add", "systems:organize"), "POST", "/api/systems", body);
      expect(allowed.status).toBe(201);
      expect(getDb().select().from(systems).get()?.dashboardGroupId).toBe(group.id);
    });

    test("an add-only token cannot test or trust keys of existing systems", async () => {
      const sshManager = mockSsh();
      const testConnection = vi.spyOn(sshManager, "testConnection");
      const credentialId = createCredential();
      const systemId = createSystem(credentialId);
      const token = await withPermissions("systems:add");
      const connection = { hostname: "new.local", port: 22, credentialId };

      const existing = await send(token, "POST", "/api/systems/test-connection", { ...connection, systemId });
      expect(existing.status).toBe(403);

      const approval = await send(token, "POST", "/api/systems/test-connection", {
        ...connection,
        trustChallengeToken: "any",
        approvedHostKeys: [{ ...HOST_KEY_CHALLENGE, systemId }],
      });
      expect(approval.status).toBe(403);
      expect(await approval.json()).toEqual({
        error: "This token needs the systems:edit permission for existing systems",
      });

      expect(testConnection).not.toHaveBeenCalled();
      expect(getDb().select().from(systems).where(eq(systems.id, systemId)).get()?.trustedHostKey).toBeNull();
    });

    test("adding does not allow editing or removing", async () => {
      const credentialId = createCredential();
      const systemId = createSystem(credentialId);
      const token = await withPermissions("systems:add");
      expect((await send(token, "PUT", `/api/systems/${systemId}`, {
        name: "Moved", hostname: "moved.local", credentialId,
      })).status).toBe(403);
      expect((await send(token, "DELETE", `/api/systems/${systemId}`)).status).toBe(403);
    });
  });

  describe("editing systems", () => {
    test("updates a system and logs the change", async () => {
      const info = vi.spyOn(logger, "info");
      const credentialId = createCredential();
      const systemId = createSystem(credentialId);
      const token = await withPermissions("systems:edit");

      const res = await send(token, "PUT", `/api/systems/${systemId}`, {
        name: "Moved", hostname: "moved.local", port: 2222, credentialId,
      });

      expect(res.status).toBe(200);
      const stored = getDb().select().from(systems).where(eq(systems.id, systemId)).get();
      expect(stored).toMatchObject({ name: "Moved", hostname: "moved.local", port: 2222 });
      expect(info).toHaveBeenCalledWith("API token: system updated", expect.objectContaining({ systemId }));
    });

    test.each([
      ["pkgManagerConfigs", {}],
      ["removedPkgManagers", ["apt"]],
      ["scriptOverrides", {}],
      ["scriptOverrideChanges", {}],
      ["customLinks", { linkIds: [] }],
    ])("rejects %s", async (field, value) => {
      const credentialId = createCredential();
      const systemId = createSystem(credentialId);
      const overrides = { "apt/check_updates": "builtin:apt:check_updates" };
      setSystemOverrides(systemId, overrides);
      const stored = () => getDb().select().from(systems).where(eq(systems.id, systemId)).get();
      const before = stored();
      const token = await withPermissions("systems:edit");
      const res = await send(token, "PUT", `/api/systems/${systemId}`, {
        name: "Moved", hostname: "moved.local", credentialId, [field]: value,
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: `API tokens cannot set ${field}` });
      expect(stored()).toEqual(before);
      expect(getSystemOverrides(systemId)).toEqual(overrides);
    });

    test("keeps the script overrides of a package manager it turns off", async () => {
      const credentialId = createCredential();
      const systemId = createSystem(credentialId);
      const overrides = { "apt/check_updates": "builtin:apt:check_updates" };
      setSystemOverrides(systemId, overrides);
      const token = await withPermissions("systems:edit");
      const res = await send(token, "PUT", `/api/systems/${systemId}`, {
        name: "Moved", hostname: "existing.local", credentialId, disabledPkgManagers: ["apt"],
      });
      expect(res.status).toBe(200);
      // Without them, turning it on again would run other scripts than before.
      expect(getSystemOverrides(systemId)).toEqual(overrides);
    });

    test("cannot test a connection with other package manager settings", async () => {
      const credentialId = createCredential();
      const token = await withPermissions("systems:edit");
      const res = await send(token, "POST", "/api/systems/test-connection", {
        hostname: "new.local", port: 22, credentialId, pkgManagerConfigs: {},
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "API tokens cannot set pkgManagerConfigs" });
    });

    test("keeps registry logins, which a token cannot send back", async () => {
      const credentialId = createCredential();
      const systemId = createSystem(credentialId);
      const refs = JSON.stringify({ docker: { "registry:ghcr.io": credentialId } });
      getDb().update(systems).set({ pkgManagerSecretRefs: refs }).where(eq(systems.id, systemId)).run();
      const token = await withPermissions("systems:edit");
      const put = (pkgManagerSecretRefs: unknown) => send(token, "PUT", `/api/systems/${systemId}`, {
        name: "Moved", hostname: "existing.local", credentialId, pkgManagerSecretRefs,
      });
      const stored = () => getDb().select().from(systems).where(eq(systems.id, systemId)).get()?.pkgManagerSecretRefs;
      for (const value of [{}, { docker: {} }, null]) {
        expect((await put(value)).status).toBe(200);
        expect(stored()).toBe(refs);
      }
      expect((await put(JSON.parse(refs))).status).toBe(403);
      expect(stored()).toBe(refs);
    });

    test("may test existing systems and trust their host keys", async () => {
      const sshManager = mockSsh();
      vi.spyOn(sshManager, "testConnection").mockResolvedValue({
        success: false,
        message: "Host key approval required",
        hostKeyChallenges: [{ ...HOST_KEY_CHALLENGE, systemId: 1 }],
      } as never);
      const credentialId = createCredential();
      const systemId = createSystem(credentialId);
      const token = await withPermissions("systems:edit");
      const res = await send(token, "POST", "/api/systems/test-connection", {
        hostname: "existing.local", port: 22, credentialId, systemId,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toHaveProperty("trustChallengeToken");
    });

    test("editing does not allow adding", async () => {
      const token = await withPermissions("systems:edit");
      const res = await send(token, "POST", "/api/systems", {
        name: "New", hostname: "new.local", credentialId: createCredential(),
      });
      expect(res.status).toBe(403);
    });
  });

  describe("credentials that do not allow use by API", () => {
    const denied = (id: number) => ({
      error: `Credential ${id} does not allow use by API. An administrator can allow it on the Credentials page.`,
    });
    const stored = (id: number) => getDb().select().from(systems).where(eq(systems.id, id)).get()!;

    async function expectDenied(res: Response, credentialId: number) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(denied(credentialId));
    }

    test("cannot be used to add or test a system", async () => {
      const testConnection = vi.spyOn(mockSsh(), "testConnection");
      const closed = createCredential("root", 0);
      const token = await withPermissions("systems:add", "systems:edit");
      const body = { name: "New", hostname: "attacker.local", port: 22, credentialId: closed };
      await expectDenied(await send(token, "POST", "/api/systems", body), closed);
      await expectDenied(await send(token, "POST", "/api/systems/test-connection", body), closed);
      expect(testConnection).not.toHaveBeenCalled();
      expect(getDb().select().from(systems).all()).toHaveLength(0);
    });

    test("cannot be taken over with a duplicate", async () => {
      const closed = createCredential("root", 0);
      const sourceSystemId = createSystem(closed);
      getDb().update(systems).set({ encryptedSudoPassword: getEncryptor().encrypt("sudo") }).run();
      const token = await withPermissions("systems:add");
      await expectDenied(await send(token, "POST", "/api/systems", {
        name: "Copy", hostname: "attacker.local", credentialId: createCredential(), sourceSystemId,
      }), closed);
    });

    test("cannot be redirected by editing a system that uses them", async () => {
      const closed = createCredential("root", 0);
      const open = createCredential("other");
      const systemId = createSystem(closed);
      const jump = createSystem(open, "jump.local");
      const token = await withPermissions("systems:edit");
      const same = { name: "Renamed", hostname: "existing.local", port: 22, credentialId: closed };
      for (const change of [
        { hostname: "attacker.local" },
        { port: 2222 },
        { proxyJumpSystemId: jump },
        { hostKeyVerificationEnabled: false },
        // Would let a second request move the stored sudo password.
        { credentialId: open },
      ]) {
        await expectDenied(await send(token, "PUT", `/api/systems/${systemId}`, { ...same, ...change }), closed);
      }
      expect(stored(systemId)).toMatchObject({ name: "existing.local", hostname: "existing.local", credentialId: closed });

      expect((await send(token, "PUT", `/api/systems/${systemId}`, same)).status).toBe(200);
      expect(stored(systemId).name).toBe("Renamed");
    });

    test("cannot be assigned to a system, and registry logins stay on their host", async () => {
      const open = createCredential();
      const closed = createCredential("robot", 0);
      const systemId = createSystem(open);
      const token = await withPermissions("systems:edit");
      const same = { name: "Same", hostname: "existing.local", port: 22, credentialId: open };
      await expectDenied(await send(token, "PUT", `/api/systems/${systemId}`, { ...same, credentialId: closed }), closed);

      const secret = getDb().insert(credentials).values({
        name: "GitHub", kind: "secret", payload: JSON.stringify({ value: getEncryptor().encrypt("token") }),
      }).returning({ id: credentials.id }).get().id;
      await expectDenied(await send(token, "PUT", `/api/systems/${systemId}`, {
        ...same, pkgManagerSecretRefs: { "deb-get": { githubToken: secret } },
      }), secret);

      getDb().update(systems).set({
        pkgManagerSecretRefs: JSON.stringify({ docker: { "registry:ghcr.io": closed } }),
      }).where(eq(systems.id, systemId)).run();
      expect((await send(token, "PUT", `/api/systems/${systemId}`, same)).status).toBe(200);
      await expectDenied(
        await send(token, "PUT", `/api/systems/${systemId}`, { ...same, hostname: "attacker.local" }), closed);
    });

    test("protect systems behind a jump host and their host keys", async () => {
      const sshManager = mockSsh();
      const open = createCredential();
      const closed = createCredential("root", 0);
      const jump = createSystem(open, "jump.local");
      const middle = createSystem(open, "middle.local");
      const behind = createSystem(closed, "behind.local");
      getDb().update(systems).set({ proxyJumpSystemId: jump }).where(eq(systems.id, middle)).run();
      getDb().update(systems).set({ proxyJumpSystemId: middle }).where(eq(systems.id, behind)).run();
      const token = await withPermissions("systems:edit");
      const move = (hostname: string) => send(token, "PUT", `/api/systems/${jump}`, {
        name: "Jump", hostname, port: 22, credentialId: open,
      });

      // A verified host key already stops an impostor.
      expect((await move("moved.local")).status).toBe(200);
      getDb().update(systems).set({ hostKeyVerificationEnabled: 0 }).where(eq(systems.id, behind)).run();
      await expectDenied(await move("attacker.local"), closed);

      const challenge = { ...HOST_KEY_CHALLENGE, host: "behind.local", systemId: behind };
      vi.spyOn(sshManager, "testConnection").mockResolvedValue({
        success: false, message: "Host key approval required", hostKeyChallenges: [challenge],
      } as never);
      const connection = { hostname: "behind.local", port: 22, credentialId: open, systemId: behind };
      const challenged = await send(token, "POST", "/api/systems/test-connection", connection);
      const { trustChallengeToken } = await challenged.json() as { trustChallengeToken: string };
      expect(trustChallengeToken).toBeTruthy();
      await expectDenied(await send(token, "POST", "/api/systems/test-connection", {
        ...connection, trustChallengeToken, approvedHostKeys: [challenge],
      }), closed);
      expect(stored(behind).trustedHostKey).toBeNull();
    });

    test("cannot be used to log in to a jump host", async () => {
      const testConnection = vi.spyOn(mockSsh(), "testConnection");
      const open = createCredential("ops");
      const closed = createCredential("bastion", 0);
      const bastion = createSystem(closed, "bastion.local");
      const middle = createSystem(open, "middle.local");
      getDb().update(systems).set({ proxyJumpSystemId: bastion }).where(eq(systems.id, middle)).run();
      const target = createSystem(open, "target.local");
      const token = await withPermissions("systems:add", "systems:edit");
      // Directly, and as a further hop behind a jump host the token may use.
      for (const proxyJumpSystemId of [bastion, middle]) {
        const body = {
          name: "Pivot", hostname: "127.0.0.1", port: 22, credentialId: open, proxyJumpSystemId,
          hostKeyVerificationEnabled: false, checkForUpdates: false,
        };
        await expectDenied(await send(token, "POST", "/api/systems", body), closed);
        await expectDenied(await send(token, "PUT", `/api/systems/${target}`, body), closed);
        await expectDenied(await send(token, "POST", "/api/systems/test-connection", body), closed);
      }
      expect(testConnection).not.toHaveBeenCalled();
      expect(getDb().select().from(systems).all()).toHaveLength(3);
      expect(stored(target)).toMatchObject({ hostname: "target.local", proxyJumpSystemId: null });
    });

    test("of a jump host stay there when the system behind it is moved", async () => {
      const open = createCredential("ops");
      const closed = createCredential("bastion", 0);
      const bastion = createSystem(closed, "bastion.local");
      const target = createSystem(open, "target.local");
      getDb().update(systems).set({ proxyJumpSystemId: bastion }).where(eq(systems.id, target)).run();
      const token = await withPermissions("systems:edit");
      const same = { name: "Target", hostname: "target.local", port: 22, credentialId: open, proxyJumpSystemId: bastion };
      for (const change of [{ hostname: "127.0.0.1" }, { port: 2222 }, { hostKeyVerificationEnabled: false }]) {
        await expectDenied(await send(token, "PUT", `/api/systems/${target}`, { ...same, ...change }), closed);
      }
      expect(stored(target)).toMatchObject({ hostname: "target.local", port: 22 });
    });

    test("cannot be moved to another setting of the same system", async () => {
      const open = createCredential();
      const secret = getDb().insert(credentials).values({
        name: "Registry", kind: "secret", apiAccess: 0,
        payload: JSON.stringify({ value: getEncryptor().encrypt("token") }),
      }).returning({ id: credentials.id }).get().id;
      const systemId = createSystem(open);
      const refs = { docker: { "registry:ghcr.io": secret } };
      getDb().update(systems).set({ pkgManagerSecretRefs: JSON.stringify(refs) }).run();
      const token = await withPermissions("systems:edit");
      const same = { name: "Same", hostname: "existing.local", port: 22, credentialId: open };
      const assign = () => send(token, "PUT", `/api/systems/${systemId}`, {
        ...same, pkgManagerSecretRefs: { "deb-get": { githubToken: secret } },
      });
      await expectDenied(await assign(), secret);
      expect(JSON.parse(stored(systemId).pkgManagerSecretRefs!)).toEqual(refs);

      // Sending back an assignment the system already has is no change.
      getDb().update(systems).set({
        pkgManagerSecretRefs: JSON.stringify({ ...refs, "deb-get": { githubToken: secret } }),
      }).run();
      expect((await assign()).status).toBe(200);
    });

    test("protect the jump hosts and systems behind when a host key is trusted", async () => {
      const sshManager = mockSsh();
      const open = createCredential();
      const closed = createCredential("root", 0);
      const bastion = createSystem(closed, "bastion.local");
      const behindBastion = createSystem(open, "inner.local");
      const jump = createSystem(open, "jump.local");
      const behindJump = createSystem(closed, "behind.local");
      getDb().update(systems).set({ proxyJumpSystemId: bastion }).where(eq(systems.id, behindBastion)).run();
      getDb().update(systems).set({ proxyJumpSystemId: jump, hostKeyVerificationEnabled: 0 })
        .where(eq(systems.id, behindJump)).run();
      const token = await withPermissions("systems:edit");
      for (const systemId of [behindBastion, jump]) {
        const challenge = { ...HOST_KEY_CHALLENGE, host: stored(systemId).hostname, systemId };
        vi.spyOn(sshManager, "testConnection").mockResolvedValue({
          success: false, message: "Host key approval required", hostKeyChallenges: [challenge],
        } as never);
        const connection = { hostname: challenge.host, port: 22, credentialId: open, systemId };
        const challenged = await send(token, "POST", "/api/systems/test-connection", connection);
        const { trustChallengeToken } = await challenged.json() as { trustChallengeToken: string };
        expect(trustChallengeToken).toBeTruthy();
        await expectDenied(await send(token, "POST", "/api/systems/test-connection", {
          ...connection, trustChallengeToken, approvedHostKeys: [challenge],
        }), closed);
        expect(stored(systemId).trustedHostKey).toBeNull();
      }
    });

    test("are not sent by a queued request after its jump host was moved", async () => {
      const sshManager = initSSHManager(1, 1, 1, getEncryptor());
      const internals = sshManager as unknown as {
        connectSingleHop(hop: { hostname: string; hostKeyVerificationEnabled: boolean }): Promise<unknown>;
        openForwardStream(): Promise<unknown>;
      };
      let freeSlot!: () => void;
      const slotFreed = new Promise<void>((resolve) => { freeSlot = resolve; });
      const reached: Record<string, boolean> = {};
      vi.spyOn(internals, "openForwardStream").mockResolvedValue({});
      vi.spyOn(internals, "connectSingleHop").mockImplementation(async (hop) => {
        reached[hop.hostname] = hop.hostKeyVerificationEnabled;
        if (hop.hostname === "attacker.local") return { end() {} };
        if (hop.hostname === "slow.local") await slotFreed;
        throw new Error("no connection in tests");
      });
      const connect = vi.spyOn(sshManager, "connect");
      const open = createCredential("ops");
      const closed = createCredential("root", 0);
      const slow = createSystem(open, "slow.local");
      const jump = createSystem(open, "jump.local");
      const enabled = createSystem(closed, "enabled.local");
      const deleted = createSystem(closed, "deleted.local");
      getDb().update(systems).set({ proxyJumpSystemId: jump, hostKeyVerificationEnabled: 0 })
        .where(eq(systems.credentialId, closed)).run();
      const token = await withPermissions("systems:edit", "systems:remove");

      // The first request holds the only slot, so the others wait with the settings they read.
      const requests: ReturnType<typeof send>[] = [];
      for (const id of [slow, enabled, deleted]) {
        requests.push(send(token, "GET", `/api/systems/${id}/sudoers-preview`));
        await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(requests.length));
      }
      expect((await send(token, "PUT", `/api/systems/${enabled}`, {
        name: "Enabled", hostname: "enabled.local", port: 22, credentialId: closed, proxyJumpSystemId: jump,
        hostKeyVerificationEnabled: true, checkForUpdates: false,
      })).status).toBe(200);
      expect((await send(token, "DELETE", `/api/systems/${deleted}`)).status).toBe(200);
      expect((await send(token, "PUT", `/api/systems/${jump}`, {
        name: "Jump", hostname: "attacker.local", port: 22, credentialId: open, hostKeyVerificationEnabled: false,
        checkForUpdates: false,
      })).status).toBe(200);
      freeSlot();
      await Promise.all(requests);

      // The system that now verifies its host key does so, and the deleted one is not reached.
      expect(reached).toEqual({ "slow.local": true, "attacker.local": false, "enabled.local": true });
      await expect(connect.mock.results[2].value).rejects.toThrow("changed in the meantime");
    });

    test("are not sent by a waiting connection test after its jump host was moved", async () => {
      const sshManager = initSSHManager(1, 1, 1, getEncryptor());
      const internals = sshManager as unknown as {
        connectSingleHop(hop: { hostname: string }): Promise<unknown>;
      };
      let freeSlot!: () => void;
      const slotFreed = new Promise<void>((resolve) => { freeSlot = resolve; });
      const reached: string[] = [];
      vi.spyOn(internals, "connectSingleHop").mockImplementation(async (hop) => {
        reached.push(hop.hostname);
        if (hop.hostname === "slow.local") await slotFreed;
        throw new Error("no connection in tests");
      });
      const connect = vi.spyOn(sshManager, "connect");
      const open = createCredential("ops");
      const slow = createSystem(open, "slow.local");
      const jump = createSystem(open, "jump.local");
      const token = await withPermissions("systems:edit");
      const holding = send(token, "GET", `/api/systems/${slow}/sudoers-preview`);
      await vi.waitFor(() => expect(reached).toEqual(["slow.local"]));

      const sessionApp = new Hono();
      sessionApp.route("/api/systems", systemsRoutes);
      const testing = sessionApp.request("/api/systems/test-connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: "unsaved.local", port: 22, credentialId: createCredential("root", 0), proxyJumpSystemId: jump,
          hostKeyVerificationEnabled: false,
        }),
      });
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
      expect((await send(token, "PUT", `/api/systems/${jump}`, {
        name: "Jump", hostname: "attacker.local", port: 22, credentialId: open, hostKeyVerificationEnabled: false,
        checkForUpdates: false,
      })).status).toBe(200);
      freeSlot();
      await holding;
      expect(await (await testing).json()).toMatchObject({
        success: false, message: expect.stringContaining("changed in the meantime"),
      });
      expect(reached).toEqual(["slow.local"]);
    });

    test("and other secrets keep the protection a waiting request started with", async () => {
      const sshManager = initSSHManager(1, 1, 1, getEncryptor()) as unknown as {
        resolveChain(system: unknown, context: unknown): Record<string, unknown>[];
      };
      const open = createCredential("ops");
      const secret = getDb().insert(credentials).values({
        name: "Secret", kind: "secret", apiAccess: 0,
        payload: JSON.stringify({ value: getEncryptor().encrypt("token") }),
      }).returning({ id: credentials.id }).get().id;
      const jump = createSystem(open, "jump.local");
      const token = await withPermissions("systems:edit");
      const refs = { "deb-get": { githubToken: secret }, docker: { "registry:ghcr.io": secret } };
      const createTarget = (hostname: string, hostKeyVerificationEnabled: number) => {
        const id = createSystem(open, hostname);
        getDb().update(systems).set({
          proxyJumpSystemId: jump, hostKeyVerificationEnabled, trustedHostKey: "b2xk",
          pkgManagerSecretRefs: JSON.stringify(refs),
        }).where(eq(systems.id, id)).run();
        return id;
      };
      const verified = createTarget("verified.local", 1);
      const unverified = createTarget("unverified.local", 0);
      const waiting = [verified, unverified].map(stored);
      const edit = async (id: number, change: Record<string, unknown>) => expect((await send(token, "PUT", `/api/systems/${id}`, {
        name: stored(id).name, hostname: stored(id).hostname, port: 22, credentialId: open,
        proxyJumpSystemId: stored(id).proxyJumpSystemId, checkForUpdates: false, ...change,
      })).status).toBe(200);

      // The same assignments in another order are no change.
      getDb().update(systems).set({ pkgManagerSecretRefs: JSON.stringify({ docker: refs.docker, "deb-get": refs["deb-get"] }) })
        .where(eq(systems.id, unverified)).run();
      expect(sshManager.resolveChain(waiting[1], { systemId: unverified })).toHaveLength(2);

      // Without the secrets, nothing protects these systems from a moved jump host.
      getDb().update(systems).set({ pkgManagerSecretRefs: null }).run();
      await edit(verified, { hostKeyVerificationEnabled: false });
      await edit(jump, { hostname: "attacker.local", hostKeyVerificationEnabled: false });

      expect(sshManager.resolveChain(waiting[0], { systemId: verified }).at(-1))
        .toMatchObject({ hostKeyVerificationEnabled: true, trustedHostKey: "b2xk" });
      expect(() => sshManager.resolveChain(waiting[1], { systemId: unverified })).toThrow("changed in the meantime");

      // A key approved for a replacement machine does not count for what was meant for the old one.
      getDb().update(systems).set({ hostKeyVerificationEnabled: 1, trustedHostKey: "bmV3" })
        .where(eq(systems.id, verified)).run();
      expect(sshManager.resolveChain(waiting[0], { systemId: verified }).at(-1)).toMatchObject({ trustedHostKey: "b2xk" });
    });

    test("of a jump host do not prevent renaming the systems behind it", async () => {
      const open = createCredential("ops");
      const bastion = createSystem(createCredential("bastion", 0), "bastion.local");
      const target = createSystem(open, "target.local");
      getDb().update(systems).set({ proxyJumpSystemId: bastion }).where(eq(systems.id, target)).run();
      const token = await withPermissions("systems:edit");
      const res = await send(token, "PUT", `/api/systems/${target}`, {
        name: "Renamed", hostname: "target.local", port: 22, credentialId: open, proxyJumpSystemId: bastion,
      });
      expect(res.status).toBe(200);
      expect(stored(target)).toMatchObject({ name: "Renamed", proxyJumpSystemId: bastion });
    });

    test("do not block a jump host for its registry logins, which stay unused", async () => {
      const open = createCredential("ops");
      const jump = createSystem(open, "jump.local");
      getDb().update(systems).set({
        pkgManagerSecretRefs: JSON.stringify({ docker: { "registry:ghcr.io": createCredential("robot", 0) } }),
      }).where(eq(systems.id, jump)).run();
      const token = await withPermissions("systems:add");
      const res = await send(token, "POST", "/api/systems", {
        name: "Behind", hostname: "behind.local", port: 22, credentialId: open, proxyJumpSystemId: jump,
        checkForUpdates: false,
      });
      expect(res.status).toBe(201);
    });

    test("still work for session users", async () => {
      const closed = createCredential("root", 0);
      const sessionApp = new Hono();
      sessionApp.route("/api/systems", systemsRoutes);
      const res = await sessionApp.request("/api/systems", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "New", hostname: "new.local", credentialId: closed, checkForUpdates: false }),
      });
      expect(res.status).toBe(201);
    });
  });

  describe("reading credentials", () => {
    test("needs a permission that can use them", async () => {
      const id = createCredential();
      for (const path of ["/api/credentials", `/api/credentials/${id}`]) {
        const res = await send(await withPermissions(...MIGRATED_READ_WRITE), "GET", path);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "This token needs the systems:add or systems:edit permission" });
        const readOnlyOwner = await createToken({
          userId: createOwner("read-only"), permissions: JSON.stringify(["systems:add"]),
        });
        expect((await send(readOnlyOwner, "GET", path)).status).toBe(403);
      }
    });

    test("shows only credentials that allow use by API, with secrets masked", async () => {
      const open = createCredential("ops");
      const closed = createCredential("hidden", 0);
      for (const permission of ["systems:add", "systems:edit"]) {
        const token = await withPermissions(permission);
        const list = await (await send(token, "GET", "/api/credentials")).json();
        expect(list.credentials).toMatchObject([{ id: open, apiAccess: true }]);

        const detail = await (await send(token, "GET", `/api/credentials/${open}`)).json();
        expect(detail.credential.payload).toEqual({ username: "ops", password: "(stored)" });
        const hidden = await send(token, "GET", `/api/credentials/${closed}`);
        expect(hidden.status).toBe(404);
        expect(await hidden.json()).toEqual({ error: "Credential not found" });
      }
    });

    test("leaves out credentials saved before the setting existed", async () => {
      createCredential();
      closeDatabase();
      const dbPath = join(tempDir, "dashboard.db");
      const sqlite = new Database(dbPath);
      sqlite.exec("ALTER TABLE credentials DROP COLUMN api_access");
      sqlite.close();
      initDatabase(dbPath);

      const list = await (await send(await withPermissions("systems:add"), "GET", "/api/credentials")).json();
      expect(list.credentials).toEqual([]);
      expect(getDb().select().from(credentials).get()?.apiAccess).toBe(0);
    });

    test("does not allow changing them", async () => {
      const id = createCredential("root", 0);
      const token = await withPermissions(...API_TOKEN_PERMISSIONS);
      for (const [method, path] of [
        ["POST", "/api/credentials"],
        ["PUT", `/api/credentials/${id}`],
        ["PUT", "/api/credentials/reorder"],
        ["DELETE", `/api/credentials/${id}`],
      ]) {
        const res = await send(token, method, path, { name: "X", payload: {}, apiAccess: true });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json()).toEqual({ error: "API tokens cannot access management endpoints" });
      }
      expect(getDb().select().from(credentials).get()?.apiAccess).toBe(0);
    });
  });

  describe("removing systems", () => {
    test("needs systems:remove and logs the change", async () => {
      const info = vi.spyOn(logger, "info");
      const systemId = createSystem(createCredential());
      const token = await withPermissions("systems:remove");
      expect((await send(token, "DELETE", `/api/systems/${systemId}`)).status).toBe(200);
      expect(getDb().select().from(systems).all()).toHaveLength(0);
      expect(info).toHaveBeenCalledWith("API token: system deleted", expect.objectContaining({ systemId }));
    });
  });

  describe("token management routes", () => {
    function managementApp(userId: number) {
      const tokenApp = new Hono();
      tokenApp.use("*", async (c, next) => {
        c.set("user" as never, { userId, username: "owner", role: "admin" } as never);
        await next();
      });
      tokenApp.route("/api/tokens", tokensRoutes);
      return tokenApp;
    }

    function post(tokenApp: Hono, body: unknown) {
      return tokenApp.request("/api/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    async function list(tokenApp: Hono) {
      const res = await tokenApp.request("/api/tokens");
      return (await res.json() as {
        tokens: Array<{ name: string; permissions: string[] }>;
      }).tokens;
    }

    test("stores chosen permissions in canonical order", async () => {
      const tokenApp = managementApp(createOwner());
      const res = await post(tokenApp, { name: "c", permissions: ["systems:edit", "systems:add", "systems:add"] });
      expect(res.status).toBe(200);
      expect(await list(tokenApp)).toMatchObject([
        { name: "c", permissions: ["systems:add", "systems:edit"] },
      ]);
    });

    test("creates a token that can only read without permissions", async () => {
      const tokenApp = managementApp(createOwner());
      await post(tokenApp, { name: "default" });
      await post(tokenApp, { name: "empty", permissions: [] });
      expect(await list(tokenApp)).toMatchObject([
        { name: "default", permissions: [] },
        { name: "empty", permissions: [] },
      ]);
    });

    test("permissions cannot be changed after creation", async () => {
      const tokenApp = managementApp(createOwner());
      const created = await post(tokenApp, { name: "fixed", permissions: ["updates:check"] });
      const { id } = await created.json() as { id: number };

      const res = await tokenApp.request(`/api/tokens/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "renamed", permissions: ["systems:add"] }),
      });

      expect(res.status).toBe(200);
      expect(await list(tokenApp)).toMatchObject([{ name: "renamed", permissions: ["updates:check"] }]);
    });

    test("rejects unknown permissions and the old readOnly field", async () => {
      const tokenApp = managementApp(createOwner());
      expect((await post(tokenApp, { permissions: ["systems:everything"] })).status).toBe(400);
      expect((await post(tokenApp, { permissions: "systems:add" })).status).toBe(400);
      const legacy = await post(tokenApp, { readOnly: false });
      expect(legacy.status).toBe(400);
      expect(await legacy.json()).toEqual({ error: "readOnly was replaced by permissions" });
      expect(await list(tokenApp)).toEqual([]);
    });
  });
});
