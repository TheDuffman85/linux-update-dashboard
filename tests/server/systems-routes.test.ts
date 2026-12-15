import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { apiTokens, credentials, dashboardGroups, hiddenUpdates, installedPackageCache, settings, systems, updateCache, updateHistory, users } from "../../server/db/schema";
import dashboardRoutes from "../../server/routes/dashboard";
import systemsRoutes from "../../server/routes/systems";
import { authMiddleware } from "../../server/middleware/auth";
import { hashToken } from "../../server/auth/api-token";
import { getEncryptor, initEncryptor } from "../../server/security";
import { listSystems } from "../../server/services/system-service";
import { buildOperationKey, createCustomPackageManager, createScript, getSystemOverrides, setSystemOverrides } from "../../server/services/script-service";
import { createCredential } from "../../server/services/credential-service";
import { issueValidatedConfigToken } from "../../server/services/system-connection-validation";
import { initSSHManager } from "../../server/ssh/connection";
import * as updateService from "../../server/services/update-service";
import { getPackageInfoVersion } from "../../server/services/package-info-service";
import { removeInstalledPackagesByName, replaceInstalledPackagesForManager } from "../../server/services/installed-package-service";

vi.mock("../../server/generated/distro-lifecycle-data.json", async () => ({
  default: { catalog: (await import("../fixtures/distro-lifecycle-catalog.json")).default },
}));

function createSystemCredential(username: string): number {
  const db = getDb();
  const inserted = db.insert(credentials).values({
    name: `Credential for ${username}`,
    kind: "usernamePassword",
    payload: JSON.stringify({
      username,
      password: "encrypted-password",
    }),
  }).returning({ id: credentials.id }).get();
  return inserted.id;
}

async function createBearerToken(): Promise<string> {
  const token = `ludash_${randomBytes(32).toString("hex")}`;
  const user = getDb().insert(users).values({
    username: `api-user-${randomBytes(4).toString("hex")}`,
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

function createValidatedConfigToken(data: {
  systemId?: number;
  hostname: string;
  port: number;
  credentialId: number;
  proxyJumpSystemId?: number | null;
  hostKeyVerificationEnabled?: boolean;
}): string {
  return issueValidatedConfigToken({
    systemId: data.systemId,
    hostname: data.hostname,
    port: data.port,
    credentialId: data.credentialId,
    proxyJumpSystemId: data.proxyJumpSystemId ?? null,
    hostKeyVerificationEnabled: data.hostKeyVerificationEnabled ?? false,
  });
}

describe("systems reorder route", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-systems-routes-test-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    vi.useRealTimers();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("still accepts the deprecated reorder while lists keep the dashboard order", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values([
      {
        sortOrder: 0,
        dashboardOrder: 3,
        name: "Alpha",
        hostname: "alpha.local",
        port: 22,
        authType: "password",
        username: "root",
      },
      {
        sortOrder: 1,
        dashboardOrder: 1,
        name: "Bravo",
        hostname: "bravo.local",
        port: 22,
        authType: "password",
        username: "root",
      },
      {
        sortOrder: 2,
        dashboardOrder: 2,
        name: "Charlie",
        hostname: "charlie.local",
        port: 22,
        authType: "password",
        username: "root",
      },
    ]).returning({ id: systems.id }).all();

    const app = new Hono();
    app.route("/api/dashboard", dashboardRoutes);
    app.route("/api/systems", systemsRoutes);

    const res = await app.request("/api/systems/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemIds: [inserted[2].id, inserted[0].id, inserted[1].id],
      }),
    });

    expect(res.status).toBe(200);
    expect(
      db
        .select({ name: systems.name })
        .from(systems)
        .orderBy(systems.sortOrder)
        .all()
        .map((system) => system.name),
    ).toEqual(["Charlie", "Alpha", "Bravo"]);
    expect(listSystems().map((system) => system.name)).toEqual(["Bravo", "Charlie", "Alpha"]);
    expect(
      db
        .select({ name: systems.name })
        .from(systems)
        .orderBy(systems.dashboardOrder)
        .all()
        .map((system) => system.name),
    ).toEqual(["Bravo", "Charlie", "Alpha"]);

    const dashboardResponse = await app.request("/api/dashboard/systems");
    expect(dashboardResponse.status).toBe(200);
    expect(
      ((await dashboardResponse.json()) as { systems: Array<{ name: string }> })
        .systems.map((system) => system.name),
    ).toEqual(["Bravo", "Charlie", "Alpha"]);
  });

  test("reports upgrade scripts from defaults, assignments, and opt-outs", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const addSystem = (name: string) => getDb().insert(systems).values({
      name,
      hostname: `${name}.local`,
      username: "root",
    }).returning({ id: systems.id }).get().id;
    const hook = (operation: "pre_upgrade" | "post_upgrade", isDefault: boolean) => createScript({
      name: operation,
      type: "system",
      operation,
      pkgManager: null,
      isDefault,
      steps: [{ label: "Run", command: "true" }],
    });
    const followsDefault = addSystem("follows-default");
    const optedOut = addSystem("opted-out");
    const assigned = addSystem("assigned");
    hook("pre_upgrade", true);
    const post = hook("post_upgrade", false);

    const optOutRes = await app.request(`/api/systems/${optedOut}/script-overrides`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptOverrides: { "system/pre_upgrade": "none" } }),
    });
    expect(optOutRes.status).toBe(200);
    setSystemOverrides(assigned, { "system/post_upgrade": post.id });

    const scripts = async (id: number) =>
      (await (await app.request(`/api/systems/${id}`)).json()).system.upgradeScripts;
    expect(await scripts(followsDefault)).toEqual({ pre: true, post: false });
    expect(await scripts(optedOut)).toEqual({ pre: false, post: false });
    expect(await scripts(assigned)).toEqual({ pre: true, post: true });
  });

  test("assigns registry credentials by ID and validates the registry and credential kind", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const id = getDb().insert(systems).values({
      name: "containers", hostname: "engine.local", username: "root",
    }).returning({ id: systems.id }).get().id;
    const login = createCredential({ name: "Robot", kind: "usernamePassword", payload: { username: "robot", password: "registry-token" } });
    const secret = createCredential({ name: "Token", kind: "secret", payload: { value: "registry-token" } });
    const put = (pkgManagerSecretRefs: unknown) => app.request(`/api/systems/${id}/package-managers`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pkgManagerSecretRefs }),
    });
    const refs = { docker: { "registry:ghcr.io": login }, podman: { "registry:mirror.local:5000": login } };
    expect((await put(refs)).status).toBe(200);
    for (const host of ["", "https://ghcr.io", "ghcr.io/repo", "host:0", "host:65536", "user@host", "a..b"]) {
      expect((await put({ docker: { [`registry:${host}`]: login } })).status).toBe(400);
    }
    for (const invalid of [secret, 999, "plaintext"]) {
      expect((await put({ docker: { "registry:docker.io": invalid } })).status).toBe(400);
    }
    expect((await put({ apt: { "registry:ghcr.io": login } })).status).toBe(400);
    const detail = await (await app.request(`/api/systems/${id}`)).text();
    expect(JSON.parse(detail).system.pkgManagerSecretRefs).toEqual(refs);
    expect(detail).not.toContain("registry-token");
    expect((await put({})).status).toBe(200);
    expect(getDb().select().from(systems).where(eq(systems.id, id)).get()?.pkgManagerSecretRefs).toBeNull();
  });

  test("saves package manager settings without the connection fields", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const id = getDb().insert(systems).values({
      name: "managers",
      hostname: "managers.local",
      username: "root",
      detectedPkgManagers: JSON.stringify(["apt", "flatpak"]),
    }).returning({ id: systems.id }).get().id;
    const aptCheck = createScript({
      name: "APT check",
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "apt",
      steps: [{ label: "Run", command: "true" }],
    });
    setSystemOverrides(id, { "apt/check_updates": aptCheck.id, "system/pre_upgrade": "none" });
    const put = (body: unknown) => app.request(`/api/systems/${id}/package-managers`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const res = await put({
      disabledPkgManagers: ["apt"],
      pkgManagerConfigs: { apt: { autoHideKeptBackUpdates: true }, flatpak: { refreshAppstreamOnCheck: false } },
    });
    expect(res.status).toBe(200);
    const row = getDb().select().from(systems).where(eq(systems.id, id)).get()!;
    expect(row.name).toBe("managers");
    expect(row.hostname).toBe("managers.local");
    expect(JSON.parse(row.disabledPkgManagers!)).toEqual(["apt"]);
    expect(JSON.parse(row.pkgManagerConfigs!)).toEqual({
      apt: { autoHideKeptBackUpdates: true },
      flatpak: { refreshAppstreamOnCheck: false },
    });
    expect(row.autoHideKeptBackUpdates).toBe(1);
    // A turned-off manager loses its script overrides; the others stay.
    expect(getSystemOverrides(id)).toEqual({ "system/pre_upgrade": "none" });

    // Fields left out keep their values.
    expect((await put({ disabledPkgManagers: [] })).status).toBe(200);
    const after = getDb().select().from(systems).where(eq(systems.id, id)).get()!;
    expect(JSON.parse(after.disabledPkgManagers!)).toEqual([]);
    expect(JSON.parse(after.pkgManagerConfigs!)).toEqual({
      apt: { autoHideKeptBackUpdates: true },
      flatpak: { refreshAppstreamOnCheck: false },
    });

    // Secrets reach a package details lookup outside its cache key, so a save drops
    // the system's cached details.
    const version = getPackageInfoVersion(id);
    expect((await put({ pkgManagerSecretRefs: {} })).status).toBe(200);
    expect(getPackageInfoVersion(id)).not.toBe(version);

    // Clearing the settings turns APT's auto-hide off, including the legacy column
    // read when the setting is missing.
    expect((await put({ pkgManagerConfigs: {} })).status).toBe(200);
    const cleared = await (await app.request(`/api/systems/${id}`)).json();
    expect(cleared.system.autoHideKeptBackUpdates).toBe(0);
    expect(cleared.system.pkgManagerConfigs?.apt?.autoHideKeptBackUpdates).not.toBe(true);

    expect((await put({ disabledPkgManagers: "apt" })).status).toBe(400);
    expect((await app.request("/api/systems/9999/package-managers", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ disabledPkgManagers: [] }),
    })).status).toBe(404);
  });

  test("turns APT auto-hide off when a system's settings are saved without it", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");
    const created = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "legacy", hostname: "legacy.local", port: 22, credentialId,
        hostKeyVerificationEnabled: false, checkForUpdates: false,
        pkgManagerConfigs: { apt: { autoHideKeptBackUpdates: true } },
      }),
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const detail = async () => (await (await app.request(`/api/systems/${id}`)).json()).system;
    expect((await detail()).autoHideKeptBackUpdates).toBe(1);

    const res = await app.request(`/api/systems/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "legacy", hostname: "legacy.local", port: 22, credentialId,
        hostKeyVerificationEnabled: false, pkgManagerConfigs: {},
      }),
    });
    expect(res.status).toBe(200);
    expect((await detail()).autoHideKeptBackUpdates).toBe(0);
  });

  test("changes no script override when one in the request is invalid", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const id = getDb().insert(systems).values({
      name: "overrides", hostname: "overrides.local", username: "root",
    }).returning({ id: systems.id }).get().id;
    const pre = createScript({
      name: "pre", type: "system", operation: "pre_upgrade", pkgManager: null,
      steps: [{ label: "Run", command: "true" }],
    });

    const res = await app.request(`/api/systems/${id}/script-overrides`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptOverrides: { "system/pre_upgrade": pre.id, "system/post_upgrade": "deleted-script" } }),
    });
    expect(res.status).toBe(400);
    expect(getSystemOverrides(id)).toEqual({});

    // A value that is not a script ID is refused, not taken for a removal.
    setSystemOverrides(id, { "system/pre_upgrade": pre.id });
    const post = createScript({
      name: "post", type: "system", operation: "post_upgrade", pkgManager: null,
      steps: [{ label: "Run", command: "true" }],
    });
    const typed = await app.request(`/api/systems/${id}/script-overrides`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptOverrides: { "system/pre_upgrade": false, "system/post_upgrade": post.id } }),
    });
    expect(typed.status).toBe(400);
    expect(getSystemOverrides(id)).toEqual({ "system/pre_upgrade": pre.id });
  });

  test("does not expose the removed Upgrade All grouping routes", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    expect((await app.request("/api/systems/upgrade-order", { method: "PUT" })).status).toBe(400);
    expect((await app.request("/api/systems/upgrade-groups")).status).toBe(400);
  });

  test("creates, renames, reorders, and assigns dashboard groups", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values([
      { name: "Alpha", hostname: "alpha.local", port: 22, authType: "password", username: "root", dashboardOrder: 1 },
      { name: "Bravo", hostname: "bravo.local", port: 22, authType: "password", username: "root", dashboardOrder: 2 },
    ]).returning({ id: systems.id }).all();
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const createAlpha = await app.request("/api/systems/dashboard-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Production" }),
    });
    const createBeta = await app.request("/api/systems/dashboard-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Staging" }),
    });
    expect(createAlpha.status).toBe(201);
    expect(createBeta.status).toBe(201);
    const alpha = await createAlpha.json() as { id: number };
    const beta = await createBeta.json() as { id: number };

    const rename = await app.request(`/api/systems/dashboard-groups/${alpha.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Core" }),
    });
    const reorder = await app.request("/api/systems/dashboard-groups/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupKeys: [beta.id, "ungrouped", alpha.id] }),
    });
    const createGamma = await app.request("/api/systems/dashboard-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Canary" }),
    });
    const assign = await app.request("/api/systems/dashboard-groups/systems", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [
        { systemId: inserted[0].id, groupId: alpha.id, dashboardOrder: 2 },
        { systemId: inserted[1].id, groupId: beta.id, dashboardOrder: 1 },
      ] }),
    });
    const updatePriority = await app.request("/api/systems/dashboard-groups/update-priority", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupId: alpha.id, updatePriority: 0 }),
    });
    const updateUngroupedPriority = await app.request("/api/systems/dashboard-groups/update-priority", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupId: null, updatePriority: 4 }),
    });
    const priorityTooLow = await app.request("/api/systems/dashboard-groups/update-priority", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupId: alpha.id, updatePriority: -1 }),
    });
    const priorityTooHigh = await app.request("/api/systems/dashboard-groups/update-priority", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupId: alpha.id, updatePriority: 100 }),
    });

    expect(rename.status).toBe(200);
    expect(reorder.status).toBe(200);
    expect(createGamma.status).toBe(201);
    expect(assign.status).toBe(200);
    expect(updatePriority.status).toBe(200);
    expect(updateUngroupedPriority.status).toBe(200);
    expect(priorityTooLow.status).toBe(400);
    expect(priorityTooHigh.status).toBe(400);
    expect(db.select().from(dashboardGroups).orderBy(dashboardGroups.sortOrder).all().map((group) => group.name)).toEqual(["Canary", "Staging", "Core"]);
    const config = await app.request("/api/systems/dashboard-groups");
    const groupConfig = await config.json() as {
      groups: Array<{ id: number; updatePriority: number }>;
      ungroupedSortOrder: number;
      ungroupedUpdatePriority: number;
    };
    expect(groupConfig.ungroupedSortOrder).toBe(2);
    expect(groupConfig.ungroupedUpdatePriority).toBe(4);
    expect(groupConfig.groups.find((group) => group.id === alpha.id)?.updatePriority).toBe(0);
    const rows = db.select({ name: systems.name, groupId: systems.dashboardGroupId, order: systems.dashboardOrder }).from(systems).all();
    expect(Object.fromEntries(rows.map((row) => [row.name, { groupId: row.groupId, order: row.order }]))).toEqual({
      Alpha: { groupId: alpha.id, order: 2 },
      Bravo: { groupId: beta.id, order: 1 },
    });
  });

  test("sets, keeps, and clears a dashboard group color", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const created = await app.request("/api/systems/dashboard-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Production" }),
    });
    const { id } = await created.json() as { id: number };
    const put = (body: unknown) =>
      app.request(`/api/systems/dashboard-groups/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const listedColor = async () => {
      const response = await app.request("/api/systems/dashboard-groups");
      const body = await response.json() as { groups: Array<{ id: number; color: string | null }> };
      return body.groups.find((group) => group.id === id)?.color;
    };

    expect(await listedColor()).toBeNull();
    expect((await put({ name: "Production", color: "teal" })).status).toBe(200);
    expect(await listedColor()).toBe("teal");
    // Renaming without a color keeps the current one.
    expect((await put({ name: "Prod" })).status).toBe(200);
    expect(await listedColor()).toBe("teal");
    for (const invalid of ["chartreuse", "#f00", "#ff00001", "ff0000", "#gg0000", "red; background: x", 42]) {
      expect((await put({ name: "Prod", color: invalid })).status).toBe(400);
    }
    expect(await listedColor()).toBe("teal");
    // A custom hex color is accepted and stored in lower case.
    expect((await put({ name: "Prod", color: "#1A2B3C" })).status).toBe(200);
    expect(await listedColor()).toBe("#1a2b3c");
    expect((await put({ name: "Prod", color: null })).status).toBe(200);
    expect(await listedColor()).toBeNull();
  });

  test("changes a group color while its post-upgrade script is pending", async () => {
    const db = getDb();
    const group = db.insert(dashboardGroups).values({ name: "Production", sortOrder: 0 })
      .returning({ id: dashboardGroups.id }).get();
    db.update(dashboardGroups)
      .set({ postUpgradePendingAt: "2026-01-01 00:00:00" })
      .where(eq(dashboardGroups.id, group.id))
      .run();
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const put = (body: unknown) =>
      app.request(`/api/systems/dashboard-groups/${group.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // A pending post-upgrade script blocks a rename, but not a color change.
    expect((await put({ name: "Renamed", color: "red" })).status).toBe(409);
    expect((await put({ name: "Production", color: "red" })).status).toBe(200);
    expect(db.select().from(dashboardGroups).where(eq(dashboardGroups.id, group.id)).get()?.color).toBe("red");
  });

  test("reorders systems within the same dashboard group", async () => {
    const db = getDb();
    const group = db
      .insert(dashboardGroups)
      .values({ name: "Production", sortOrder: 0 })
      .returning({ id: dashboardGroups.id })
      .get();
    const inserted = db
      .insert(systems)
      .values([
        {
          name: "Alpha",
          hostname: "alpha.local",
          port: 22,
          authType: "password",
          username: "root",
          dashboardGroupId: group.id,
          dashboardOrder: 1,
        },
        {
          name: "Bravo",
          hostname: "bravo.local",
          port: 22,
          authType: "password",
          username: "root",
          dashboardGroupId: group.id,
          dashboardOrder: 2,
        },
      ])
      .returning({ id: systems.id })
      .all();
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const reorder = await app.request("/api/systems/dashboard-groups/systems", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { systemId: inserted[1].id, groupId: group.id, dashboardOrder: 1 },
          { systemId: inserted[0].id, groupId: group.id, dashboardOrder: 2 },
        ],
      }),
    });

    expect(reorder.status).toBe(200);
    expect(
      db
        .select({ name: systems.name })
        .from(systems)
        .where(eq(systems.dashboardGroupId, group.id))
        .orderBy(systems.dashboardOrder)
        .all()
        .map((row) => row.name),
    ).toEqual(["Bravo", "Alpha"]);
  });

  test("updates and validates a system upgrade priority", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values({
      name: "Alpha",
      hostname: "alpha.local",
      port: 22,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get();
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const updated = await app.request(`/api/systems/${inserted.id}/update-priority`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updatePriority: 0 }),
    });
    const invalid = await app.request(`/api/systems/${inserted.id}/update-priority`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updatePriority: 100 }),
    });
    const missing = await app.request("/api/systems/99999/update-priority", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updatePriority: 2 }),
    });

    expect(updated.status).toBe(200);
    expect(invalid.status).toBe(400);
    expect(missing.status).toBe(404);
    expect(db.select({ updatePriority: systems.updatePriority }).from(systems).where(eq(systems.id, inserted.id)).get()?.updatePriority).toBe(0);
  });

  test("reorders Ungrouped at the beginning and end", async () => {
    const db = getDb();
    const groups = db.insert(dashboardGroups).values([
      { name: "First", sortOrder: 0 },
      { name: "Second", sortOrder: 1 },
    ]).returning({ id: dashboardGroups.id }).all();
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const beginning = await app.request("/api/systems/dashboard-groups/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupKeys: ["ungrouped", groups[0].id, groups[1].id] }),
    });
    expect(beginning.status).toBe(200);
    expect((await (await app.request("/api/systems/dashboard-groups")).json() as { ungroupedSortOrder: number }).ungroupedSortOrder).toBe(0);

    const end = await app.request("/api/systems/dashboard-groups/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupKeys: [groups[0].id, groups[1].id, "ungrouped"] }),
    });
    expect(end.status).toBe(200);
    expect((await (await app.request("/api/systems/dashboard-groups")).json() as { ungroupedSortOrder: number }).ungroupedSortOrder).toBe(2);
    expect(db.select().from(dashboardGroups).orderBy(dashboardGroups.sortOrder).all().map((group) => group.name)).toEqual(["First", "Second"]);
  });

  test("moves deleted dashboard-group systems to ungrouped and validates complete reorder", async () => {
    const db = getDb();
    const group = db.insert(dashboardGroups).values({ name: "Temporary", sortOrder: 0 }).returning({ id: dashboardGroups.id }).get();
    const inserted = db.insert(systems).values([
      { name: "Ungrouped", hostname: "ungrouped.local", port: 22, authType: "password", username: "root", dashboardOrder: 1 },
      { name: "Grouped A", hostname: "grouped-a.local", port: 22, authType: "password", username: "root", dashboardGroupId: group.id, dashboardOrder: 2 },
      { name: "Grouped B", hostname: "grouped-b.local", port: 22, authType: "password", username: "root", dashboardGroupId: group.id, dashboardOrder: 1 },
    ]).returning({ id: systems.id }).all();
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const invalidReorder = await app.request("/api/systems/dashboard-groups/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupKeys: [] }),
    });
    const duplicateReorder = await app.request("/api/systems/dashboard-groups/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupKeys: [group.id, group.id, "ungrouped"] }),
    });
    const missingUngroupedReorder = await app.request("/api/systems/dashboard-groups/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupKeys: [group.id] }),
    });
    const remove = await app.request(`/api/systems/dashboard-groups/${group.id}`, { method: "DELETE" });

    expect(invalidReorder.status).toBe(400);
    expect(duplicateReorder.status).toBe(400);
    expect(missingUngroupedReorder.status).toBe(400);
    expect(remove.status).toBe(200);
    const rows = db.select({ name: systems.name, groupId: systems.dashboardGroupId, order: systems.dashboardOrder }).from(systems).orderBy(systems.dashboardOrder).all();
    expect(rows.map((row) => ({ name: row.name, groupId: row.groupId, order: row.order }))).toEqual([
      { name: "Ungrouped", groupId: null, order: 1 },
      { name: "Grouped B", groupId: null, order: 2 },
      { name: "Grouped A", groupId: null, order: 3 },
    ]);
    expect(inserted).toHaveLength(3);
  });

  test("persists upgrade mode for APT and DNF systems", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values([
      {
        name: "Apt System",
        hostname: "apt.local",
        port: 22,
        authType: "password",
        username: "root",
        pkgManager: "apt",
        detectedPkgManagers: JSON.stringify(["apt"]),
      },
      {
        name: "Dnf System",
        hostname: "dnf.local",
        port: 22,
        authType: "password",
        username: "root",
        pkgManager: "dnf",
        detectedPkgManagers: JSON.stringify(["dnf"]),
      },
    ]).returning({ id: systems.id }).all();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const aptRes = await app.request(`/api/systems/${inserted[0].id}/upgrade-mode`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullUpgrade: true }),
    });
    const dnfRes = await app.request(`/api/systems/${inserted[1].id}/upgrade-mode`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullUpgrade: true }),
    });

    expect(aptRes.status).toBe(200);
    expect(dnfRes.status).toBe(200);

    const updated = db
      .select({ id: systems.id, pkgManagerConfigs: systems.pkgManagerConfigs })
      .from(systems)
      .all();
    const configsById = new Map(updated.map((system) => [
      system.id,
      JSON.parse(system.pkgManagerConfigs ?? "{}"),
    ]));

    expect(configsById.get(inserted[0].id)).toEqual({
      apt: { defaultUpgradeMode: "full-upgrade" },
    });
    expect(configsById.get(inserted[1].id)).toEqual({
      dnf: { defaultUpgradeMode: "distro-sync" },
    });
  });

  test("persists the Upgrade All default preselection setting", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values({
      name: "Excluded System",
      hostname: "excluded.local",
      port: 22,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const excludeRes = await app.request(`/api/systems/${inserted.id}/upgrade-all-exclusion`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ excluded: true }),
    });
    expect(excludeRes.status).toBe(200);
    expect(listSystems().find((system) => system.id === inserted.id)?.excludeFromUpgradeAll).toBe(1);

    const includeRes = await app.request(`/api/systems/${inserted.id}/upgrade-all-exclusion`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ excluded: false }),
    });
    expect(includeRes.status).toBe(200);
    expect(listSystems().find((system) => system.id === inserted.id)?.excludeFromUpgradeAll).toBe(0);
  });

  test("rejects reorder payloads that omit systems", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values([
      {
        name: "Alpha",
        hostname: "alpha.local",
        port: 22,
        authType: "password",
        username: "root",
      },
      {
        name: "Bravo",
        hostname: "bravo.local",
        port: 22,
        authType: "password",
        username: "root",
      },
    ]).returning({ id: systems.id }).all();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request("/api/systems/reorder", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemIds: [inserted[0].id],
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("include every system exactly once");
  });

  test("returns 409 when creating a system with a duplicate connection tuple", async () => {
    const db = getDb();
    db.insert(systems).values({
      name: "Primary",
      hostname: "alpha.local",
      port: 22,
      authType: "password",
      username: "root",
    }).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Primary Copy",
        hostname: "alpha.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        validatedConfigToken: createValidatedConfigToken({
          hostname: "alpha.local",
          port: 22,
          credentialId,
        }),
      }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("already exists");
  });

  test("leaves the first check of a new system for later when asked to", async () => {
    const checkUpdates = vi.spyOn(updateService, "checkUpdates").mockResolvedValue([]);
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");
    const create = (name: string, extra: Record<string, unknown> = {}) => app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name, hostname: `${name}.local`, port: 22, credentialId, hostKeyVerificationEnabled: false, ...extra,
      }),
    });

    expect((await create("later", { checkForUpdates: false })).status).toBe(201);
    expect(checkUpdates).not.toHaveBeenCalled();

    const res = await create("now");
    expect(res.status).toBe(201);
    expect(checkUpdates).toHaveBeenCalledWith((await res.json()).id);

    expect((await create("bad", { checkForUpdates: "no" })).status).toBe(400);
    expect(listSystems().some((system) => system.name === "bad")).toBe(false);
    checkUpdates.mockRestore();
  });

  test("allows creating a system without a validated host-key token", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Untrusted Save",
        hostname: "untrusted.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: true,
      }),
    });

    expect(res.status).toBe(201);
    const created = listSystems().find((system) => system.name === "Untrusted Save");
    expect(created?.hostKeyVerificationEnabled).toBe(1);
    expect(created?.trustedHostKey).toBeNull();
  });

  test("places a duplicate right after its source, in its group and with its upgrade priority", async () => {
    const db = getDb();
    const group = db
      .insert(dashboardGroups)
      .values({ name: "Production", sortOrder: 0 })
      .returning({ id: dashboardGroups.id })
      .get();
    const base = { port: 22, authType: "password", username: "root" } as const;
    const inserted = db
      .insert(systems)
      .values([
        { ...base, name: "Alpha", hostname: "alpha.local", dashboardGroupId: group.id, dashboardOrder: 1, updatePriority: 3 },
        { ...base, name: "Bravo", hostname: "bravo.local", dashboardGroupId: group.id, dashboardOrder: 2 },
        { ...base, name: "Charlie", hostname: "charlie.local", dashboardGroupId: group.id, dashboardOrder: 3 },
        { ...base, name: "Delta", hostname: "delta.local", dashboardOrder: 1 },
        { ...base, name: "Echo", hostname: "echo.local", dashboardOrder: 2 },
      ])
      .returning({ id: systems.id })
      .all();
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");
    const create = (name: string, hostname: string, sourceSystemId?: number) =>
      app.request("/api/systems", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, hostname, port: 22, credentialId, hostKeyVerificationEnabled: false, sourceSystemId }),
      });

    expect((await create("Alpha copy", "alpha-2.local", inserted[0].id)).status).toBe(201);
    expect((await create("Delta copy", "delta-2.local", inserted[3].id)).status).toBe(201);
    expect((await create("Fresh", "fresh.local")).status).toBe(201);

    const namesIn = (groupId: number | null) =>
      listSystems()
        .filter((system) => system.dashboardGroupId === groupId)
        .map((system) => system.name);
    expect(namesIn(group.id)).toEqual(["Alpha", "Alpha copy", "Bravo", "Charlie"]);
    expect(namesIn(null)).toEqual(["Delta", "Delta copy", "Echo", "Fresh"]);
    const priorityOf = (name: string) => listSystems().find((system) => system.name === name)?.updatePriority;
    expect(priorityOf("Alpha copy")).toBe(3);
    expect(priorityOf("Delta copy")).toBe(1);
    expect(priorityOf("Fresh")).toBe(1);
  });

  test("adds a system to the end of the requested dashboard group", async () => {
    const db = getDb();
    const groups = db
      .insert(dashboardGroups)
      .values([{ name: "Production", sortOrder: 0 }, { name: "Staging", sortOrder: 1 }])
      .returning({ id: dashboardGroups.id })
      .all();
    const base = { port: 22, authType: "password", username: "root" } as const;
    const inserted = db
      .insert(systems)
      .values([
        { ...base, name: "Alpha", hostname: "alpha.local", dashboardGroupId: groups[0].id, dashboardOrder: 1, updatePriority: 3 },
        { ...base, name: "Bravo", hostname: "bravo.local", dashboardGroupId: groups[0].id, dashboardOrder: 2 },
        { ...base, name: "Charlie", hostname: "charlie.local", dashboardGroupId: groups[1].id, dashboardOrder: 1 },
      ])
      .returning({ id: systems.id })
      .all();
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");
    const create = (name: string, fields: Record<string, unknown>) =>
      app.request("/api/systems", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name, hostname: `${name.toLowerCase()}.local`, port: 22, credentialId, hostKeyVerificationEnabled: false, ...fields,
        }),
      });

    expect((await create("Delta", { dashboardGroupId: groups[0].id })).status).toBe(201);
    expect((await create("Echo", { dashboardGroupId: null })).status).toBe(201);
    // A group of its own wins over the place next to the duplicated system.
    expect((await create("Foxtrot", { dashboardGroupId: groups[1].id, sourceSystemId: inserted[0].id })).status).toBe(201);

    const invalid = await create("Golf", { dashboardGroupId: "nope" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "dashboardGroupId must be a positive integer or null" });
    const unknown = await create("Golf", { dashboardGroupId: 9999 });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "Dashboard group not found" });

    const namesIn = (groupId: number | null) =>
      listSystems()
        .filter((system) => system.dashboardGroupId === groupId)
        .map((system) => system.name);
    expect(namesIn(groups[0].id)).toEqual(["Alpha", "Bravo", "Delta"]);
    expect(namesIn(groups[1].id)).toEqual(["Charlie", "Foxtrot"]);
    expect(namesIn(null)).toEqual(["Echo"]);
    expect(listSystems().find((system) => system.name === "Foxtrot")?.updatePriority).toBe(1);
  });

  test("rejects non-boolean excludeFromUpgradeAll values", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bad Flags",
        hostname: "bad-flags.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        excludeFromUpgradeAll: "true",
        validatedConfigToken: createValidatedConfigToken({
          hostname: "bad-flags.local",
          port: 22,
          credentialId,
        }),
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("excludeFromUpgradeAll must be a boolean");
  });

  test("rejects invalid disabled package manager lists", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bad Managers",
        hostname: "bad-managers.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        disabledPkgManagers: ["apt", 123],
        validatedConfigToken: createValidatedConfigToken({
          hostname: "bad-managers.local",
          port: 22,
          credentialId,
        }),
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("disabledPkgManagers must be an array of strings");
  });

  test("rejects unsupported package manager config managers", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bad Manager Config",
        hostname: "bad-manager-config.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        pkgManagerConfigs: {
          snap: {
            refreshAppstreamOnCheck: true,
          },
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("pkgManagerConfigs.snap.refreshAppstreamOnCheck is not supported");
  });

  test("rejects invalid package manager config values", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bad Config Value",
        hostname: "bad-config-value.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        pkgManagerConfigs: {
          apt: {
            defaultUpgradeMode: "dist-upgrade",
          },
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("pkgManagerConfigs.apt.defaultUpgradeMode must be 'upgrade' or 'full-upgrade'");
  });

  test("rejects invalid signing-key automation config values", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bad Signing Key Config",
        hostname: "bad-signing-key-config.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        pkgManagerConfigs: {
          yum: {
            autoAcceptNewSigningKeysOnCheck: "yes",
          },
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("pkgManagerConfigs.yum.autoAcceptNewSigningKeysOnCheck must be a boolean");
  });

  test("rejects invalid EULA automation config values", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bad EULA Config",
        hostname: "bad-eula-config.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        pkgManagerConfigs: {
          dnf: {
            autoAcceptEulaOnUpgrade: "yes",
          },
        },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("pkgManagerConfigs.dnf.autoAcceptEulaOnUpgrade must be a boolean");
  });

  test("allows creating the same connection tuple behind a different ProxyJump host", async () => {
    const db = getDb();
    const jumpCredentialId = createSystemCredential("jump");
    const targetCredentialId = createSystemCredential("root");
    const inserted = db.insert(systems).values([
      {
        name: "Jump One",
        hostname: "jump-one.local",
        port: 22,
        credentialId: jumpCredentialId,
        authType: "password",
        username: "jump",
      },
      {
        name: "Jump Two",
        hostname: "jump-two.local",
        port: 22,
        credentialId: jumpCredentialId,
        authType: "password",
        username: "jump",
      },
      {
        name: "Target One",
        hostname: "shared.internal",
        port: 22,
        credentialId: targetCredentialId,
        proxyJumpSystemId: null,
        authType: "password",
        username: "root",
      },
    ]).returning({ id: systems.id }).all();

    db.update(systems)
      .set({ proxyJumpSystemId: inserted[0].id })
      .where(eq(systems.id, inserted[2].id))
      .run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Target Two",
        hostname: "shared.internal",
        port: 22,
        credentialId: targetCredentialId,
        proxyJumpSystemId: inserted[1].id,
        hostKeyVerificationEnabled: false,
      }),
    });

    expect(res.status).toBe(201);
    const created = listSystems().find((system) => system.name === "Target Two");
    expect(created?.proxyJumpSystemId).toBe(inserted[1].id);
  });

  test("persists per-system visibility flags on create and update", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const createRes = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Hidden System",
        hostname: "hidden.local",
        port: 22,
        credentialId,
        autoHideKeptBackUpdates: true,
        hidden: true,
        repositorySourceEditingEnabled: true,
      }),
    });

    expect(createRes.status).toBe(201);
    const created = listSystems().find((system) => system.name === "Hidden System");
    expect(created?.autoHideKeptBackUpdates).toBe(1);
    expect(created?.hidden).toBe(1);
    expect(created?.repositorySourceEditingEnabled).toBe(1);

    const updateRes = await app.request(`/api/systems/${created!.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Hidden System",
        hostname: "hidden.local",
        port: 22,
        credentialId,
        autoHideKeptBackUpdates: false,
        hidden: false,
        repositorySourceEditingEnabled: false,
      }),
    });

    expect(updateRes.status).toBe(200);
    const updated = listSystems().find((system) => system.id === created!.id);
    expect(updated?.autoHideKeptBackUpdates).toBe(0);
    expect(updated?.hidden).toBe(0);
    expect(updated?.repositorySourceEditingEnabled).toBe(0);

    const invalidRes = await app.request(`/api/systems/${created!.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Hidden System",
        hostname: "hidden.local",
        port: 22,
        credentialId,
        repositorySourceEditingEnabled: "yes",
      }),
    });

    expect(invalidRes.status).toBe(400);
    expect(listSystems().find((system) => system.id === created!.id)?.repositorySourceEditingEnabled).toBe(0);
  });

  test("assigns secret credentials to secret config entries without exposing values", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");
    createCustomPackageManager({
      name: "release-tool",
      label: "release-tool",
      configEntries: [{
        key: "githubToken",
        defaultValue: "",
        secret: true,
        envVar: "RELEASE_TOOL_TOKEN",
        sudoEnvKeep: true,
      }],
    });
    const token = "ghp_routeTestTokenValue123456";
    const secretId = createCredential({ name: "token", kind: "secret", payload: { value: token } });
    const baseBody = {
      name: "Secret System",
      hostname: "secret.local",
      port: 22,
      credentialId,
      hostKeyVerificationEnabled: false,
    };

    const createRes = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...baseBody,
        pkgManagerSecretRefs: { "release-tool": { githubToken: secretId } },
      }),
    });
    expect(createRes.status).toBe(201);
    const { id } = await createRes.json();

    const detailRes = await app.request(`/api/systems/${id}`);
    const detailText = await detailRes.text();
    expect(JSON.parse(detailText).system.pkgManagerSecretRefs).toEqual({ "release-tool": { githubToken: secretId } });
    expect(detailText).not.toContain(token);

    const plaintextRes = await app.request(`/api/systems/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...baseBody, pkgManagerConfigs: { "release-tool": { githubToken: token } } }),
    });
    expect(plaintextRes.status).toBe(400);

    const sshCredentialRes = await app.request(`/api/systems/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...baseBody, pkgManagerSecretRefs: { "release-tool": { githubToken: credentialId } } }),
    });
    expect(sshCredentialRes.status).toBe(400);
    expect((await sshCredentialRes.json()).error).toContain("not a secret credential");

    const clearRes = await app.request(`/api/systems/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...baseBody, pkgManagerSecretRefs: {} }),
    });
    expect(clearRes.status).toBe(200);
    expect(getDb().select().from(systems).where(eq(systems.id, id)).get()?.pkgManagerSecretRefs).toBeNull();
  });

  test("persists and serializes package manager configs on create and update", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const createRes = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Configurable System",
        hostname: "configurable.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        pkgManagerConfigs: {
          apt: {
            defaultUpgradeMode: "full-upgrade",
          },
          pacman: {
            refreshDatabasesOnCheck: false,
          },
        },
      }),
    });

    expect(createRes.status).toBe(201);
    const created = listSystems().find((system) => system.name === "Configurable System");
    expect(created?.pkgManagerConfigs).toBe(JSON.stringify({
      apt: {
        defaultUpgradeMode: "full-upgrade",
      },
      pacman: {
        refreshDatabasesOnCheck: false,
      },
    }));

    const listRes = await app.request("/api/systems");
    const listBody = await listRes.json();
    const listed = listBody.systems.find((system: { id: number }) => system.id === created!.id);
    expect(listed.pkgManagerConfigs).toEqual({
      apt: {
        defaultUpgradeMode: "full-upgrade",
      },
      pacman: {
        refreshDatabasesOnCheck: false,
      },
    });

    const updateRes = await app.request(`/api/systems/${created!.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Configurable System",
        hostname: "configurable.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        pkgManagerConfigs: {
          dnf: {
            defaultUpgradeMode: "distro-sync",
            refreshMetadataOnCheck: true,
            autoAcceptEulaOnUpgrade: true,
          },
          yum: {
            autoAcceptNewSigningKeysOnCheck: true,
            autoAcceptEulaOnUpgrade: true,
          },
        },
      }),
    });

    expect(updateRes.status).toBe(200);

    const detailRes = await app.request(`/api/systems/${created!.id}`);
    const detailBody = await detailRes.json();
    expect(detailBody.system.pkgManagerConfigs).toEqual({
      dnf: {
        defaultUpgradeMode: "distro-sync",
        refreshMetadataOnCheck: true,
        autoAcceptEulaOnUpgrade: true,
      },
      yum: {
        autoAcceptNewSigningKeysOnCheck: true,
        autoAcceptEulaOnUpgrade: true,
      },
    });
  });

  test("uses the activity history limit setting for system detail responses", async () => {
    const db = getDb();
    const systemId = db.insert(systems).values({
      name: "History Limit System",
      hostname: "history-limit.local",
      port: 22,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;

    db.update(settings)
      .set({ value: "5" })
      .where(eq(settings.key, "activity_history_limit"))
      .run();

    db.insert(updateHistory).values([
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 07:00:00",
        completedAt: "2026-03-19 07:00:05",
      },
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 08:00:00",
        completedAt: "2026-03-19 08:00:05",
      },
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 09:00:00",
        completedAt: "2026-03-19 09:00:05",
      },
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 10:00:00",
        completedAt: "2026-03-19 10:00:05",
      },
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "warning",
        startedAt: "2026-03-19 11:00:00",
        completedAt: "2026-03-19 11:00:05",
      },
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "failed",
        startedAt: "2026-03-19 12:00:00",
        completedAt: "2026-03-19 12:00:05",
      },
    ]).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.history).toHaveLength(5);
    expect(body.history.map((entry: { status: string }) => entry.status)).toEqual([
      "failed",
      "warning",
      "success",
      "success",
      "success",
    ]);
  });

  test("keeps the latest completed check for system state without showing it when out of scope", async () => {
    const db = getDb();
    const systemId = db.insert(systems).values({
      name: "History Scope System",
      hostname: "history-scope.local",
      port: 22,
      authType: "password",
      username: "root",
      hostKeyVerificationEnabled: 1,
    }).returning({ id: systems.id }).get().id;

    db.update(settings)
      .set({ value: "5" })
      .where(eq(settings.key, "activity_history_limit"))
      .run();

    db.insert(updateHistory).values([
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "failed",
        error: "SSH host key verification failed",
        startedAt: "2026-03-19 10:00:00",
        completedAt: "2026-03-19 10:00:05",
      },
      {
        systemId,
        action: "upgrade_all",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 11:00:00",
        completedAt: "2026-03-19 11:00:05",
      },
      {
        systemId,
        action: "upgrade_all",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 12:00:00",
        completedAt: "2026-03-19 12:00:05",
      },
      {
        systemId,
        action: "upgrade_all",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 13:00:00",
        completedAt: "2026-03-19 13:00:05",
      },
      {
        systemId,
        action: "upgrade_all",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 14:00:00",
        completedAt: "2026-03-19 14:00:05",
      },
      {
        systemId,
        action: "upgrade_all",
        pkgManager: "apt",
        status: "success",
        startedAt: "2026-03-19 15:00:00",
        completedAt: "2026-03-19 15:00:05",
      },
    ]).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const detailRes = await app.request(`/api/systems/${systemId}`);

    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.history).toHaveLength(5);
    expect(detailBody.history.every((entry: { action: string }) => entry.action === "upgrade_all")).toBe(true);
    expect(detailBody.system.lastCheck?.status).toBe("failed");
    expect(detailBody.system.hostKeyStatus).toBe("needs_approval");
  });

  test("updating package manager configs does not clear cached updates when enabled managers are unchanged", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const systemId = db.insert(systems).values({
      name: "APT Cache Preserve",
      hostname: "apt-cache-preserve.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;

    db.insert(updateCache).values({
      systemId,
      pkgManager: "apt",
      packageName: "openssl",
      currentVersion: "1.0",
      newVersion: "1.1",
    }).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "APT Cache Preserve",
        hostname: "apt-cache-preserve.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        disabledPkgManagers: [],
        pkgManagerConfigs: {
          apt: {
            defaultUpgradeMode: "full-upgrade",
          },
        },
      }),
    });

    expect(res.status).toBe(200);

    const detailRes = await app.request(`/api/systems/${systemId}`);
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();

    expect(detailBody.system.updateCount).toBe(1);
    expect(detailBody.updates.map((row: { packageName: string }) => row.packageName)).toEqual(["openssl"]);
  });

  test("replaces script overrides on full system update", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const systemId = db.insert(systems).values({
      name: "Script Override Clear",
      hostname: "script-clear.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;
    const script = createScript({
      name: "Detect APT copy",
      type: "package_manager",
      operation: "detect",
      pkgManager: "apt",
      steps: [{ label: "Detect", command: "command -v apt" }],
    });
    setSystemOverrides(systemId, {
      [buildOperationKey("detect", "apt")]: script.id,
    });

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Script Override Clear",
        hostname: "script-clear.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        disabledPkgManagers: [],
        scriptOverrides: {},
      }),
    });

    expect(res.status).toBe(200);
    expect(getSystemOverrides(systemId)).toEqual({});
  });

  test("persists script overrides on normal system create", async () => {
    const credentialId = createSystemCredential("root");
    const script = createScript({
      name: "Detect APT custom",
      type: "package_manager",
      operation: "detect",
      pkgManager: "apt",
      steps: [{ label: "Detect", command: "command -v apt" }],
    });

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Script Override Create",
        hostname: "script-create.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        scriptOverrides: {
          [buildOperationKey("detect", "apt")]: script.id,
        },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(getSystemOverrides(body.id)).toEqual({
      [buildOperationKey("detect", "apt")]: script.id,
    });
  });

  test("refuses invalid script overrides before saving the system", async () => {
    const credentialId = createSystemCredential("root");
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const create = () =>
      app.request("/api/systems", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Script Override Invalid",
          hostname: "script-invalid.local",
          port: 22,
          credentialId,
          hostKeyVerificationEnabled: false,
          scriptOverrides: { "system/pre_upgrade": "deleted-script" },
        }),
      });

    const res = await create();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Script not found: deleted-script" });
    expect(listSystems().some((system) => system.hostname === "script-invalid.local")).toBe(false);

    // Nothing was left behind, so a retry is refused for the same reason, not as a duplicate.
    expect((await create()).status).toBe(400);

    const systemId = getDb().insert(systems).values({
      name: "Script Override Update",
      hostname: "script-update.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;
    const updateRes = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Renamed",
        hostname: "script-update.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
        scriptOverrides: { "system/pre_upgrade": "deleted-script" },
      }),
    });
    expect(updateRes.status).toBe(400);
    expect(getDb().select().from(systems).where(eq(systems.id, systemId)).get()?.name)
      .toBe("Script Override Update");
  });

  test("bearer tokens cannot mutate script overrides through systems routes", async () => {
    const token = await createBearerToken();
    const protectedApp = new Hono();
    protectedApp.use("/api/*", authMiddleware);
    protectedApp.route("/api/systems", systemsRoutes);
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

    const cases = [
      {
        path: "/api/systems",
        method: "POST",
        body: JSON.stringify({ scriptOverrides: {} }),
        error: "This token needs the systems:add permission",
      },
      {
        path: "/api/systems/1",
        method: "PUT",
        body: JSON.stringify({ scriptOverrides: {} }),
        error: "This token needs the systems:edit permission",
      },
      {
        path: "/api/systems/1/script-overrides",
        method: "PUT",
        body: JSON.stringify({ scriptOverrides: {} }),
        error: "API tokens cannot modify script overrides",
      },
    ];

    for (const entry of cases) {
      const res = await protectedApp.request(entry.path, {
        method: entry.method,
        headers,
        body: entry.body,
      }, { incoming });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: entry.error,
      });
    }
  });

  test("bearer tokens cannot bypass the connection configuration block with script-affecting fields", async () => {
    const token = await createBearerToken();
    const protectedApp = new Hono();
    protectedApp.use("/api/*", authMiddleware);
    protectedApp.route("/api/systems", systemsRoutes);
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

    const cases = [
      {
        path: "/api/systems",
        body: { detectedPkgManagers: ["custom-apt"] },
      },
      {
        path: "/api/systems",
        body: { pkgManagerConfigs: { "custom-apt": { channel: "edge" } } },
      },
      {
        path: "/api/systems/1",
        body: { detectedPkgManagers: ["custom-apt"] },
      },
      {
        path: "/api/systems/1",
        body: { pkgManagerConfigs: { "custom-apt": { channel: "edge" } } },
      },
    ];

    for (const entry of cases) {
      const res = await protectedApp.request(entry.path, {
        method: entry.path.endsWith("/systems") ? "POST" : "PUT",
        headers,
        body: JSON.stringify(entry.body),
      }, { incoming });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: entry.path.endsWith("/systems")
          ? "This token needs the systems:add permission"
          : "This token needs the systems:edit permission",
      });
    }
  });

  test("bearer tokens cannot create, update, or test SSH connection configuration", async () => {
    const token = await createBearerToken();
    const protectedApp = new Hono();
    protectedApp.use("/api/*", authMiddleware);
    protectedApp.route("/api/systems", systemsRoutes);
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
    const credentialId = createSystemCredential("root");
    const systemId = getDb().insert(systems).values({
      name: "Existing",
      hostname: "existing.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    const testConnection = vi.spyOn(sshManager, "testConnection");

    const responses = await Promise.all([
      protectedApp.request("/api/systems", {
        method: "POST",
        headers,
        body: "{",
      }, { incoming }),
      protectedApp.request(`/api/systems/${systemId}`, {
        method: "PUT",
        headers,
        body: "{",
      }, { incoming }),
      protectedApp.request("/api/systems/test-connection", {
        method: "POST",
        headers,
        body: JSON.stringify({
          hostname: "new.local",
          port: 22,
          credentialId,
        }),
      }, { incoming }),
    ]);

    const errors = await Promise.all(responses.map(async (res) => {
      expect(res.status).toBe(403);
      return (await res.json()).error;
    }));
    expect(errors).toEqual([
      "This token needs the systems:add permission",
      "This token needs the systems:edit permission",
      "This token needs the systems:add or systems:edit permission",
    ]);

    expect(getDb().select().from(systems).all()).toHaveLength(1);
    expect(getDb().select().from(systems).where(eq(systems.id, systemId)).get()?.name).toBe("Existing");
    expect(testConnection).not.toHaveBeenCalled();
    testConnection.mockRestore();
  });

  test("filters hidden systems when requesting visible scope", async () => {
    const db = getDb();
    db.insert(systems).values([
      {
        name: "Visible",
        hostname: "visible.local",
        port: 22,
        authType: "password",
        username: "root",
        hidden: 0,
      },
      {
        name: "Hidden",
        hostname: "hidden.local",
        port: 22,
        authType: "password",
        username: "root",
        hidden: 1,
      },
    ]).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request("/api/systems?scope=visible");
    expect(res.status).toBe(200);

    const body = await res.json() as { systems: Array<{ name: string }> };
    expect(body.systems).toHaveLength(1);
    expect(body.systems[0].name).toBe("Visible");
  });

  test("serializes the per-system kept-back flag without the removed legacy field", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const credentialId = createSystemCredential("root");

    const createRes = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "APT System",
        hostname: "apt-system.local",
        port: 22,
        credentialId,
        autoHideKeptBackUpdates: true,
      }),
    });

    expect(createRes.status).toBe(201);
    const created = listSystems().find((system) => system.name === "APT System");

    const listRes = await app.request("/api/systems");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    const listed = listBody.systems.find((system: { id: number }) => system.id === created!.id);
    expect(listed.autoHideKeptBackUpdates).toBe(1);
    expect("ignoreKeptBackPackages" in listed).toBe(false);

    const detailRes = await app.request(`/api/systems/${created!.id}`);
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.system.autoHideKeptBackUpdates).toBe(1);
    expect(detailBody.system.pkgManagerConfigs).toEqual({
      apt: {
        autoHideKeptBackUpdates: true,
      },
    });
    expect("ignoreKeptBackPackages" in detailBody.system).toBe(false);
  });

  test("includes the latest completed check summary on list and detail payloads", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const systemId = db.insert(systems).values({
      name: "Check Summary",
      hostname: "check-summary.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
      isReachable: 1,
    }).returning({ id: systems.id }).get().id;

    db.insert(updateHistory).values([
      {
        systemId,
        action: "upgrade_all",
        pkgManager: "apt",
        status: "failed",
        error: "ignore this upgrade failure",
        startedAt: "2026-01-01 08:00:00",
        completedAt: "2026-01-01 08:01:00",
      },
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "started",
        startedAt: "2026-01-01 09:00:00",
      },
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "warning",
        error: "[apt] partial failure",
        startedAt: "2026-01-01 09:30:00",
        completedAt: "2026-01-01 09:31:00",
      },
      {
        systemId,
        action: "check",
        pkgManager: "apt",
        status: "failed",
        error: "[apt] older failure",
        startedAt: "2026-01-01 07:30:00",
        completedAt: "2026-01-01 07:31:00",
      },
    ]).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const listRes = await app.request("/api/systems");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    const listed = listBody.systems.find((system: { id: number }) => system.id === systemId);
    expect(listed.lastCheck).toMatchObject({
      status: "warning",
      error: "[apt] partial failure",
      startedAt: "2026-01-01 09:30:00",
      completedAt: "2026-01-01 09:31:00",
    });

    const detailRes = await app.request(`/api/systems/${systemId}`);
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.system.lastCheck).toMatchObject({
      status: "warning",
      error: "[apt] partial failure",
      startedAt: "2026-01-01 09:30:00",
      completedAt: "2026-01-01 09:31:00",
    });
  });

  test("reports host-key approval as needed when a ProxyJump hop is untrusted", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const inserted = db.insert(systems).values([
      {
        name: "Jump",
        hostname: "jump.local",
        port: 22,
        credentialId,
        authType: "password",
        username: "root",
        hostKeyVerificationEnabled: 1,
        trustedHostKey: null,
      },
      {
        name: "Target",
        hostname: "target.local",
        port: 22,
        credentialId,
        proxyJumpSystemId: null,
        authType: "password",
        username: "root",
        hostKeyVerificationEnabled: 1,
        trustedHostKey: "dGFyZ2V0LWtleQ==",
        trustedHostKeyAlgorithm: "ssh-ed25519",
        trustedHostKeyFingerprintSha256: "SHA256:target",
      },
    ]).returning({ id: systems.id }).all();

    db.update(systems)
      .set({ proxyJumpSystemId: inserted[0].id })
      .where(eq(systems.id, inserted[1].id))
      .run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const listRes = await app.request("/api/systems");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    const listed = listBody.systems.find((system: { id: number }) => system.id === inserted[1].id);
    expect(listed.hostKeyStatus).toBe("needs_approval");

    const detailRes = await app.request(`/api/systems/${inserted[1].id}`);
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.system.hostKeyStatus).toBe("needs_approval");
  });

  test("reports host-key approval as needed when the latest check failed host-key verification", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("testuser");
    const systemId = db.insert(systems).values({
      name: "Test APT",
      hostname: "localhost",
      port: 2001,
      credentialId,
      authType: "password",
      username: "testuser",
      hostKeyVerificationEnabled: 1,
      trustedHostKey: "ZmFrZS1ob3N0LWtleQ==",
      trustedHostKeyAlgorithm: "ssh-ed25519",
      trustedHostKeyFingerprintSha256: "SHA256:stored",
      hostKeyTrustedAt: "2026-03-16 08:00:00",
    }).returning({ id: systems.id }).get().id;

    db.insert(updateHistory).values({
      systemId,
      action: "check",
      pkgManager: "apt",
      status: "failed",
      error: "HostKeyVerificationError: SSH host key approval required",
      startedAt: "2026-03-17 09:00:00",
      completedAt: "2026-03-17 09:01:00",
    }).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const listRes = await app.request("/api/systems");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    const listed = listBody.systems.find((system: { id: number }) => system.id === systemId);
    expect(listed.hostKeyStatus).toBe("needs_approval");

    const detailRes = await app.request(`/api/systems/${systemId}`);
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.system.hostKeyStatus).toBe("needs_approval");
  });

  test("keeps host-key status verified when the key was re-approved after a failed check", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("testuser");
    const systemId = db.insert(systems).values({
      name: "Recovered Host Key",
      hostname: "localhost",
      port: 2002,
      credentialId,
      authType: "password",
      username: "testuser",
      hostKeyVerificationEnabled: 1,
      trustedHostKey: "bmV3LWhvc3Qta2V5",
      trustedHostKeyAlgorithm: "ssh-ed25519",
      trustedHostKeyFingerprintSha256: "SHA256:new",
      hostKeyTrustedAt: "2026-03-17 10:30:00",
    }).returning({ id: systems.id }).get().id;

    db.insert(updateHistory).values({
      systemId,
      action: "check",
      pkgManager: "apt",
      status: "failed",
      error: "HostKeyVerificationError: SSH host key approval required",
      startedAt: "2026-03-17 09:00:00",
      completedAt: "2026-03-17 09:01:00",
    }).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const detailRes = await app.request(`/api/systems/${systemId}`);
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.system.hostKeyStatus).toBe("verified");
  });

  test("returns 409 when updating a system to match another connection tuple", async () => {
    const db = getDb();
    const inserted = db.insert(systems).values([
      {
        name: "Alpha",
        hostname: "alpha.local",
        port: 22,
        credentialId: createSystemCredential("root"),
        authType: "password",
        username: "root",
      },
      {
        name: "Bravo",
        hostname: "bravo.local",
        port: 2222,
        credentialId: createSystemCredential("admin"),
        authType: "password",
        username: "admin",
      },
    ]).returning({ id: systems.id }).all();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const replacementCredentialId = createSystemCredential("root");

    const res = await app.request(`/api/systems/${inserted[1].id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bravo",
        hostname: "alpha.local",
        port: 22,
        credentialId: replacementCredentialId,
        hostKeyVerificationEnabled: false,
        validatedConfigToken: createValidatedConfigToken({
          systemId: inserted[1].id,
          hostname: "alpha.local",
          port: 22,
          credentialId: replacementCredentialId,
        }),
      }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("already exists");
  });

  test("accepts a duplicate-flow validation token when saving with a new ProxyJump host", async () => {
    const db = getDb();
    const jumpCredentialId = createSystemCredential("jump");
    const targetCredentialId = createSystemCredential("root");
    const inserted = db.insert(systems).values([
      {
        name: "Jump One",
        hostname: "jump-one.local",
        port: 22,
        credentialId: jumpCredentialId,
        authType: "password",
        username: "jump",
      },
      {
        name: "Jump Two",
        hostname: "jump-two.local",
        port: 22,
        credentialId: jumpCredentialId,
        authType: "password",
        username: "jump",
      },
      {
        name: "Source",
        hostname: "shared.internal",
        port: 22,
        credentialId: targetCredentialId,
        proxyJumpSystemId: null,
        authType: "password",
        username: "root",
        hostKeyVerificationEnabled: 1,
        trustedHostKey: "ZmFrZS1ob3N0LWtleQ==",
        trustedHostKeyAlgorithm: "ssh-ed25519",
        trustedHostKeyFingerprintSha256: "SHA256:source",
        hostKeyTrustedAt: "2026-03-09 10:00:00",
      },
    ]).returning({ id: systems.id }).all();

    db.update(systems)
      .set({ proxyJumpSystemId: inserted[0].id })
      .where(eq(systems.id, inserted[2].id))
      .run();

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).testConnection = async () => ({
      success: true,
      message: "Connection successful",
    });
    (sshManager as any).connect = async () => {
      throw new Error("skip detection");
    };

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const testRes = await app.request("/api/systems/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hostname: "shared.internal",
        port: 22,
        credentialId: targetCredentialId,
        proxyJumpSystemId: inserted[1].id,
        hostKeyVerificationEnabled: true,
        sourceSystemId: inserted[2].id,
      }),
    });

    expect(testRes.status).toBe(200);
    const testBody = await testRes.json();
    expect(testBody.validatedConfigToken).toEqual(expect.any(String));

    const createRes = await app.request("/api/systems", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Duplicated Through Jump Two",
        hostname: "shared.internal",
        port: 22,
        credentialId: targetCredentialId,
        proxyJumpSystemId: inserted[1].id,
        hostKeyVerificationEnabled: true,
        sourceSystemId: inserted[2].id,
        validatedConfigToken: testBody.validatedConfigToken,
      }),
    });

    expect(createRes.status).toBe(201);
  });

  test("rejects deleting a system that is referenced as a ProxyJump host", async () => {
    const db = getDb();
    const jumpCredentialId = createSystemCredential("jump");
    const targetCredentialId = createSystemCredential("target");
    const inserted = db.insert(systems).values([
      {
        name: "Jump",
        hostname: "jump.local",
        port: 22,
        credentialId: jumpCredentialId,
        authType: "password",
        username: "jump",
      },
      {
        name: "Target",
        hostname: "target.local",
        port: 22,
        credentialId: targetCredentialId,
        authType: "password",
        username: "target",
      },
    ]).returning({ id: systems.id }).all();

    db.update(systems)
      .set({ proxyJumpSystemId: inserted[0].id })
      .where(eq(systems.id, inserted[1].id))
      .run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${inserted[0].id}`, {
      method: "DELETE",
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("ProxyJump");
  });

  test("revokes the stored approved host key", async () => {
    const db = getDb();
    const systemId = db.insert(systems).values({
      name: "Trusted",
      hostname: "trusted.local",
      port: 22,
      credentialId: createSystemCredential("root"),
      authType: "password",
      username: "root",
      hostKeyVerificationEnabled: 1,
      trustedHostKey: "ZmFrZS1ob3N0LWtleQ==",
      trustedHostKeyAlgorithm: "ssh-ed25519",
      trustedHostKeyFingerprintSha256: "SHA256:abc",
      hostKeyTrustedAt: "2026-03-09 10:00:00",
      rootUserBannerDismissed: 1,
      rootUserBannerDismissedHostKeyFingerprintSha256: "SHA256:abc",
    }).returning({ id: systems.id }).get().id;

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}/revoke-host-key`, {
      method: "POST",
    });

    expect(res.status).toBe(200);
    const updated = getDb().select().from(systems).where(eq(systems.id, systemId)).get();
    expect(updated?.trustedHostKey).toBeNull();
    expect(updated?.trustedHostKeyAlgorithm).toBeNull();
    expect(updated?.trustedHostKeyFingerprintSha256).toBeNull();
    expect(updated?.hostKeyTrustedAt).toBeNull();
    expect(updated?.rootUserBannerDismissed).toBe(0);
    expect(updated?.rootUserBannerDismissedHostKeyFingerprintSha256).toBeNull();
  });

  test("clears stored host key when saving a system with verification disabled", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const systemId = db.insert(systems).values({
      name: "Disable Verification",
      hostname: "disable.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
      hostKeyVerificationEnabled: 1,
      trustedHostKey: "ZmFrZS1ob3N0LWtleQ==",
      trustedHostKeyAlgorithm: "ssh-ed25519",
      trustedHostKeyFingerprintSha256: "SHA256:abc",
      hostKeyTrustedAt: "2026-03-09 10:00:00",
      rootUserBannerDismissed: 1,
      rootUserBannerDismissedHostKeyFingerprintSha256: "SHA256:abc",
    }).returning({ id: systems.id }).get().id;

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Disable Verification",
        hostname: "disable.local",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: false,
      }),
    });

    expect(res.status).toBe(200);
    const updated = db.select().from(systems).where(eq(systems.id, systemId)).get();
    expect(updated?.hostKeyVerificationEnabled).toBe(0);
    expect(updated?.trustedHostKey).toBeNull();
    expect(updated?.trustedHostKeyAlgorithm).toBeNull();
    expect(updated?.trustedHostKeyFingerprintSha256).toBeNull();
    expect(updated?.rootUserBannerDismissed).toBe(0);
    expect(updated?.rootUserBannerDismissedHostKeyFingerprintSha256).toBeNull();
  });

  test("allows clearing all disabled package managers on update", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const systemId = db.insert(systems).values({
      name: "Pkg Toggle",
      hostname: "pkg-toggle.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
      detectedPkgManagers: JSON.stringify(["apt", "snap"]),
      disabledPkgManagers: JSON.stringify(["apt"]),
    }).returning({ id: systems.id }).get().id;

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Pkg Toggle",
        hostname: "pkg-toggle.local",
        port: 22,
        credentialId,
        disabledPkgManagers: [],
      }),
    });

    expect(res.status).toBe(200);
    const updated = db.select().from(systems).where(eq(systems.id, systemId)).get();
    expect(updated?.disabledPkgManagers).toBe("[]");
  });

  test("allows enabling custom package managers on update", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const systemId = db.insert(systems).values({
      name: "Custom PM",
      hostname: "custom-pm.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
      detectedPkgManagers: JSON.stringify(["apt"]),
      disabledPkgManagers: JSON.stringify([]),
    }).returning({ id: systems.id }).get().id;

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Custom PM",
        hostname: "custom-pm.local",
        port: 22,
        credentialId,
        detectedPkgManagers: ["apt", "custom-apt"],
        disabledPkgManagers: [],
      }),
    });

    expect(res.status).toBe(200);
    const updated = db.select().from(systems).where(eq(systems.id, systemId)).get();
    expect(updated?.detectedPkgManagers).toBe(JSON.stringify(["apt", "custom-apt"]));
    expect(updated?.disabledPkgManagers).toBe("[]");
  });

  test("clears cached updates when disabled package managers change", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const systemId = db.insert(systems).values({
      name: "Cache Clear",
      hostname: "cache-clear.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
      detectedPkgManagers: JSON.stringify(["apt"]),
      disabledPkgManagers: JSON.stringify([]),
    }).returning({ id: systems.id }).get().id;

    db.insert(updateCache).values({
      systemId,
      pkgManager: "apt",
      packageName: "openssl",
      currentVersion: "1.0",
      newVersion: "1.1",
    }).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Cache Clear",
        hostname: "cache-clear.local",
        port: 22,
        credentialId,
        disabledPkgManagers: ["apt"],
      }),
    });

    expect(res.status).toBe(200);
    const cached = db
      .select()
      .from(updateCache)
      .where(eq(updateCache.systemId, systemId))
      .all();
    expect(cached).toHaveLength(0);
  });

  test("returns only visible updates and active hidden updates in system detail", async () => {
    const db = getDb();
    const systemId = db.insert(systems).values({
      name: "Hidden Detail",
      hostname: "hidden-detail.local",
      port: 22,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;

    db.insert(updateCache).values([
      {
        systemId,
        pkgManager: "apt",
        packageName: "openssl",
        currentVersion: "1.0",
        newVersion: "1.1",
        isSecurity: 1,
      },
      {
        systemId,
        pkgManager: "apt",
        packageName: "bash",
        currentVersion: "5.1",
        newVersion: "5.2",
      },
    ]).run();

    db.insert(hiddenUpdates).values([
      {
        systemId,
        pkgManager: "apt",
        packageName: "openssl",
        currentVersion: "1.0",
        newVersion: "1.1",
        isSecurity: 1,
        active: 1,
        lastMatchedAt: "2026-01-01 00:00:00",
      },
      {
        systemId,
        pkgManager: "apt",
        packageName: "oldpkg",
        currentVersion: "1.0",
        newVersion: "1.1",
        active: 0,
        lastMatchedAt: "2026-01-01 00:00:00",
        inactiveSince: "2026-01-10 00:00:00",
      },
    ]).run();

    db.insert(installedPackageCache).values({
      systemId,
      pkgManager: "apt",
      packageName: "bash",
      currentVersion: "5.1",
      architecture: "amd64",
    }).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.system.updateCount).toBe(1);
    expect(body.system.securityCount).toBe(0);
    expect(body.system.keptBackCount).toBe(0);
    expect(body.updates.map((row: { packageName: string }) => row.packageName)).toEqual(["bash"]);
    expect(body.installedPackages).toMatchObject([
      {
        pkgManager: "apt",
        packageName: "bash",
        currentVersion: "5.1",
        architecture: "amd64",
      },
    ]);
    expect(body.hiddenUpdates).toHaveLength(1);
    expect(body.hiddenUpdates[0].packageName).toBe("openssl");
    expect(body.hiddenUpdates[0].hideReason).toBe("manual");

    // The UI's polled request leaves the packages out and loads them by version.
    const light = await (await app.request(`/api/systems/${systemId}?installedPackages=0`)).json();
    expect(light.installedPackages).toBeUndefined();
    const version = light.system.installedPackagesVersion;
    expect(version).toBe(body.system.installedPackagesVersion);

    const packagesRes = await app.request(`/api/systems/${systemId}/installed-packages`);
    expect(packagesRes.status).toBe(200);
    const packagesBody = await packagesRes.json();
    expect(packagesBody.version).toBe(version);
    expect(packagesBody.installedPackages).toEqual(body.installedPackages);

    // Any change to the packages changes the version.
    replaceInstalledPackagesForManager(systemId, "apt", [
      { pkgManager: "apt", packageName: "bash", currentVersion: "5.2", architecture: "amd64", repository: null },
    ]);
    const afterUpgrade = await (await app.request(`/api/systems/${systemId}?installedPackages=0`)).json();
    expect(afterUpgrade.system.installedPackagesVersion).not.toBe(version);
    removeInstalledPackagesByName(systemId, "apt", ["bash"]);
    const afterRemoval = await (await app.request(`/api/systems/${systemId}?installedPackages=0`)).json();
    expect(afterRemoval.system.installedPackagesVersion).toBe("0-0");
  });

  test("kept-back auto-hide setting immediately reconciles cached updates", async () => {
    const db = getDb();
    const credentialId = createSystemCredential("root");
    const systemId = db.insert(systems).values({
      name: "Kept Back Toggle",
      hostname: "kept-back-toggle.local",
      port: 22,
      credentialId,
      authType: "password",
      username: "root",
      autoHideKeptBackUpdates: 0,
    }).returning({ id: systems.id }).get().id;

    db.insert(updateCache).values([
      {
        systemId,
        pkgManager: "apt",
        packageName: "keptback-app",
        currentVersion: "1.0",
        newVersion: "1.1",
        isKeptBack: 1,
      },
      {
        systemId,
        pkgManager: "apt",
        packageName: "normal-app",
        currentVersion: "2.0",
        newVersion: "2.1",
        isKeptBack: 0,
      },
    ]).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Kept Back Toggle",
        hostname: "kept-back-toggle.local",
        port: 22,
        credentialId,
        autoHideKeptBackUpdates: true,
      }),
    });

    expect(res.status).toBe(200);

    const detailRes = await app.request(`/api/systems/${systemId}`);
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();

    expect(detailBody.system.autoHideKeptBackUpdates).toBe(1);
    expect(detailBody.updates.map((row: { packageName: string }) => row.packageName)).toEqual(["normal-app"]);
    expect(detailBody.hiddenUpdates.map((row: { packageName: string }) => row.packageName)).toEqual(["keptback-app"]);
    expect(detailBody.hiddenUpdates[0].hideReason).toBe("kept_back");

    const disableRes = await app.request(`/api/systems/${systemId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Kept Back Toggle",
        hostname: "kept-back-toggle.local",
        port: 22,
        credentialId,
        autoHideKeptBackUpdates: false,
      }),
    });

    expect(disableRes.status).toBe(200);

    const disabledDetailRes = await app.request(`/api/systems/${systemId}`);
    const disabledDetailBody = await disabledDetailRes.json();
    expect(disabledDetailBody.system.autoHideKeptBackUpdates).toBe(0);
    expect(disabledDetailBody.updates.map((row: { packageName: string }) => row.packageName)).toEqual([
      "keptback-app",
      "normal-app",
    ]);
    expect(disabledDetailBody.hiddenUpdates).toEqual([]);
  });

  test("creates and deletes hidden updates through the route", async () => {
    const db = getDb();
    const systemId = db.insert(systems).values({
      name: "Hide Route",
      hostname: "hide-route.local",
      port: 22,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;

    db.insert(updateCache).values({
      systemId,
      pkgManager: "apt",
      packageName: "openssl",
      currentVersion: "1.0",
      newVersion: "1.1",
      isSecurity: 1,
    }).run();

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const createRes = await app.request(`/api/systems/${systemId}/hidden-updates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pkgManager: "apt",
        packageName: "openssl",
        newVersion: "1.1",
      }),
    });

    expect(createRes.status).toBe(201);
    const createBody = await createRes.json();
    expect(createBody.hiddenUpdate.packageName).toBe("openssl");
    expect(createBody.hiddenUpdate.hideReason).toBe("manual");

    const stored = db
      .select()
      .from(hiddenUpdates)
      .where(eq(hiddenUpdates.systemId, systemId))
      .get();
    expect(stored?.active).toBe(1);

    const deleteRes = await app.request(
      `/api/systems/${systemId}/hidden-updates/${stored?.id}`,
      { method: "DELETE" },
    );
    expect(deleteRes.status).toBe(200);

    const remaining = db
      .select()
      .from(hiddenUpdates)
      .where(eq(hiddenUpdates.systemId, systemId))
      .all();
    expect(remaining).toHaveLength(0);
  });

  test("returns a per-system command reference derived from runtime builders", async () => {
    const db = getDb();
    const systemId = db.insert(systems).values({
      name: "Command Reference",
      hostname: "command-reference.local",
      port: 22,
      authType: "password",
      username: "root",
      pkgManager: "apt",
      detectedPkgManagers: JSON.stringify(["apt", "snap"]),
      pkgManagerConfigs: JSON.stringify({
        apt: { defaultUpgradeMode: "full-upgrade" },
      }),
    }).returning({ id: systems.id }).get().id;

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const res = await app.request(`/api/systems/${systemId}`);

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.commandReference.exact.some((entry: { id: string; command: string }) => entry.id === "system-info" && entry.command.includes("===OS==="))).toBe(true);
    expect(body.commandReference.exact.some((entry: { category: string; pkgManager: string | null; command: string }) =>
      entry.category === "upgrade_all" &&
      entry.pkgManager === "apt" &&
      entry.command.includes("apt-get -o DPkg::Lock::Timeout=60 full-upgrade -y")
    )).toBe(true);
    expect(body.commandReference.exact.some((entry: { category: string; pkgManager: string | null; command: string }) =>
      entry.category === "list_installed_packages" &&
      entry.pkgManager === "apt" &&
      entry.command.includes("dpkg-query -W")
    )).toBe(true);
    expect(body.system.autoremoveSupport).toEqual({
      supportedManagers: ["apt"],
      skippedManagers: ["snap"],
    });
    expect(body.commandReference.sudoers.some((entry: { category: string; command: string }) =>
      entry.category === "upgrade_all" &&
      entry.command === "apt-get -o DPkg::Lock::Timeout=60 full-upgrade -y"
    )).toBe(true);
    expect(body.commandReference.sudoers.some((entry: { category: string; command: string; sudoersSafety?: string }) =>
      entry.category === "check" &&
      entry.command === "apt-get -o DPkg::Lock::Timeout=60 update -qq" &&
      entry.sudoersSafety === "exact"
    )).toBe(true);
    expect(Array.isArray(body.commandReference.warnings)).toBe(true);
  });

  test("persists lifecycle warning dismissal for the current lifecycle key", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-16T12:00:00Z"));

    const db = getDb();
    const systemId = db.insert(systems).values({
      name: "Debian support ending",
      hostname: "debian-support-ending.local",
      port: 22,
      authType: "password",
      username: "root",
      isReachable: 1,
      osId: "debian",
      osName: "Debian GNU/Linux 12 (bookworm)",
      osVersion: "12",
    }).returning({ id: systems.id }).get().id;

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const beforeRes = await app.request(`/api/systems/${systemId}`);
    expect(beforeRes.status).toBe(200);
    const beforeBody = await beforeRes.json();
    expect(beforeBody.system.osLifecycleStatus).toBe("support_ending");
    expect(beforeBody.system.osLifecycleBannerDismissed).toBe(false);

    const dismissRes = await app.request(`/api/systems/${systemId}/dismiss-os-lifecycle-warning`, {
      method: "POST",
    });
    expect(dismissRes.status).toBe(200);

    const afterRes = await app.request(`/api/systems/${systemId}`);
    expect(afterRes.status).toBe(200);
    const afterBody = await afterRes.json();
    expect(afterBody.system.osLifecycleBannerDismissed).toBe(true);
    expect(afterBody.system.osLifecycleDismissedKey).toBe("debian:12:2028-06-30:support_ending");
  });
});
