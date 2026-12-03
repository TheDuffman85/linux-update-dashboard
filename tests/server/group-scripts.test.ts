import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Hono } from "hono";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { dashboardGroups, systems } from "../../server/db/schema";
import systemsRoutes from "../../server/routes/systems";
import updatesRoutes from "../../server/routes/updates";
import * as outputStream from "../../server/services/output-stream";
import * as updateService from "../../server/services/update-service";
import { setDashboardGroupScripts } from "../../server/services/group-script-service";
import { createScript, deleteScript, updateScript } from "../../server/services/script-service";
import { createDashboardGroup, deleteSystem, setDashboardGroupPostUpgradePending } from "../../server/services/system-service";

function insertSystem(name: string, readOnly = 0): number {
  return getDb().insert(systems).values({
    name,
    hostname: `${name}.local`,
    username: "root",
    readOnly,
  }).returning({ id: systems.id }).get().id;
}

function script(operation: "pre_upgrade" | "post_upgrade" | "custom_action"): string {
  return createScript({
    name: `Script ${operation}`,
    type: "system",
    operation,
    pkgManager: null,
    steps: [{ label: "Run", command: "true" }],
  }).id;
}

function group(groupId: number) {
  return getDb().select().from(dashboardGroups).where(eq(dashboardGroups.id, groupId)).get();
}

describe("group scripts", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-group-scripts-config-"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("stores a script and system per phase, and clears a pending post script with it", () => {
    const groupId = createDashboardGroup("db");
    const managerId = insertSystem("manager");
    const pre = script("pre_upgrade");
    const post = script("post_upgrade");

    setDashboardGroupScripts(groupId, {
      preUpgrade: { scriptId: pre, systemId: managerId },
      postUpgrade: { scriptId: post, systemId: managerId },
    });
    expect(group(groupId)).toMatchObject({
      preUpgradeScriptId: pre,
      preUpgradeSystemId: managerId,
      postUpgradeScriptId: post,
      postUpgradeSystemId: managerId,
    });

    setDashboardGroupPostUpgradePending(groupId, true);
    setDashboardGroupScripts(groupId, { preUpgrade: null, postUpgrade: null });
    expect(group(groupId)).toMatchObject({
      preUpgradeScriptId: null,
      postUpgradeScriptId: null,
      postUpgradePendingAt: null,
    });
  });

  test("refuses scripts of the wrong phase and read-only or missing systems", () => {
    const groupId = createDashboardGroup("db");
    const managerId = insertSystem("manager");
    const lockedId = insertSystem("locked", 1);

    expect(() => setDashboardGroupScripts(groupId, {
      preUpgrade: { scriptId: script("post_upgrade"), systemId: managerId },
      postUpgrade: null,
    })).toThrow("must be a pre-upgrade script");
    expect(() => setDashboardGroupScripts(groupId, {
      preUpgrade: null,
      postUpgrade: { scriptId: script("custom_action"), systemId: managerId },
    })).toThrow("must be a post-upgrade script");
    expect(() => setDashboardGroupScripts(groupId, {
      preUpgrade: { scriptId: script("pre_upgrade"), systemId: lockedId },
      postUpgrade: null,
    })).toThrow("read-only");
    expect(() => setDashboardGroupScripts(groupId, {
      preUpgrade: { scriptId: script("pre_upgrade"), systemId: 9999 },
      postUpgrade: null,
    })).toThrow("was not found");
    expect(() => setDashboardGroupScripts(9999, { preUpgrade: null, postUpgrade: null }))
      .toThrow("Dashboard group not found");
  });

  test("a script a group runs cannot be deleted or moved to another operation", () => {
    const groupId = createDashboardGroup("db");
    const managerId = insertSystem("manager");
    const pre = script("pre_upgrade");
    setDashboardGroupScripts(groupId, { preUpgrade: { scriptId: pre, systemId: managerId }, postUpgrade: null });

    expect(() => deleteScript(pre)).toThrow("Script is run by group db");
    expect(() => updateScript(pre, { operation: "post_upgrade" })).toThrow("while a group runs it");
    expect(() => updateScript(pre, { name: "Renamed" })).not.toThrow();
  });

  test("deleting the system a script runs on turns that script off", () => {
    const groupId = createDashboardGroup("db");
    const managerId = insertSystem("manager");
    setDashboardGroupScripts(groupId, {
      preUpgrade: { scriptId: script("pre_upgrade"), systemId: managerId },
      postUpgrade: null,
    });

    deleteSystem(managerId);

    expect(group(groupId)?.preUpgradeSystemId).toBeNull();
  });

  test("running the post script over lost work the request did not confirm returns 409 with the current list", async () => {
    const app = new Hono();
    app.route("/api", updatesRoutes);
    const groupId = createDashboardGroup("db");
    const managerId = insertSystem("manager");
    const nodeId = insertSystem("db1");
    setDashboardGroupScripts(groupId, { preUpgrade: null, postUpgrade: { scriptId: script("post_upgrade"), systemId: managerId } });
    getDb().update(dashboardGroups).set({
      postUpgradePendingAt: "2026-12-01 00:00:00",
      upgradeUnknownSystems: JSON.stringify([{ systemId: nodeId, name: "db1", kind: "upgrade" }]),
    }).where(eq(dashboardGroups.id, groupId)).run();
    const run = vi.spyOn(updateService, "runGroupUpgradeScript")
      .mockResolvedValue({ status: "success", message: "done", remoteStarted: true, exitCode: 0 });
    const post = (body: unknown) => app.request(`/api/systems/dashboard-groups/${groupId}/post-upgrade-script/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const refused = await post({});
    expect(refused.status).toBe(409);
    expect((await refused.json()).upgradeUnknownSystems).toEqual([
      { systemId: nodeId, name: "db1", kind: "upgrade", key: `upgrade:${nodeId}` },
    ]);
    expect(run).not.toHaveBeenCalled();

    expect((await post({ confirmedLostWork: [`upgrade:${nodeId}`] })).status).toBe(200);
    await vi.waitFor(() => expect(group(groupId)?.postUpgradePendingAt).toBeNull());
    expect(run).toHaveBeenCalledTimes(1);
  });

  test("a refused system delete keeps the live output of the operation that blocked it", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const groupId = createDashboardGroup("db");
    const managerId = insertSystem("manager");
    setDashboardGroupScripts(groupId, { preUpgrade: null, postUpgrade: { scriptId: script("post_upgrade"), systemId: managerId } });
    setDashboardGroupPostUpgradePending(groupId, true);
    outputStream.publish(managerId, { type: "output", data: "restoring cluster\n", stream: "stdout" });
    const watcher = { send: vi.fn(), close: vi.fn() };
    outputStream.subscribe(managerId, watcher as never);

    const response = await app.request(`/api/systems/${managerId}`, { method: "DELETE" });

    expect(response.status).toBe(409);
    expect(watcher.close).not.toHaveBeenCalled();
    const late = { send: vi.fn(), close: vi.fn() };
    outputStream.subscribe(managerId, late as never);
    expect(late.send.mock.calls.map(([message]) => String(message)).join("")).toContain("restoring cluster");
    outputStream.removeStream(managerId);
  });

  test("the route validates the body and reports missing groups", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const groupId = createDashboardGroup("db");
    const managerId = insertSystem("manager");
    const pre = script("pre_upgrade");
    const put = (id: number, body: unknown) =>
      app.request(`/api/systems/dashboard-groups/${id}/scripts`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await put(groupId, { preUpgrade: { scriptId: pre }, postUpgrade: null })).status).toBe(400);
    expect((await put(9999, { preUpgrade: null, postUpgrade: null })).status).toBe(404);
    expect((await put(groupId, { preUpgrade: { scriptId: pre, systemId: managerId }, postUpgrade: null })).status).toBe(200);
    expect(group(groupId)?.preUpgradeScriptId).toBe(pre);

    const listed = await (await app.request("/api/systems/dashboard-groups")).json();
    expect(listed.groups[0]).toMatchObject({ preUpgradeScriptId: pre, preUpgradeSystemId: managerId });
  });

  test("the route accepts a script that runs on each of the group's systems", async () => {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    const groupId = createDashboardGroup("db");
    const managerId = insertSystem("manager");
    const pre = script("pre_upgrade");
    const put = (body: unknown) =>
      app.request(`/api/systems/dashboard-groups/${groupId}/scripts`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // One target or the other, never both.
    expect((await put({ preUpgrade: { scriptId: pre, allSystems: true, systemId: managerId }, postUpgrade: null })).status)
      .toBe(400);
    expect((await put({ preUpgrade: { scriptId: pre, allSystems: "yes" }, postUpgrade: null })).status).toBe(400);
    expect((await put({ preUpgrade: { scriptId: pre, allSystems: true }, postUpgrade: null })).status).toBe(200);
    expect(group(groupId)).toMatchObject({ preUpgradeScriptId: pre, preUpgradeSystemId: null, preUpgradeAllSystems: 1 });

    const listed = await (await app.request("/api/systems/dashboard-groups")).json();
    expect(listed.groups[0]).toMatchObject({ preUpgradeScriptId: pre, preUpgradeAllSystems: 1 });

    // Choosing a system again turns it off.
    expect((await put({ preUpgrade: { scriptId: pre, systemId: managerId, allSystems: false }, postUpgrade: null })).status)
      .toBe(200);
    expect(group(groupId)).toMatchObject({ preUpgradeSystemId: managerId, preUpgradeAllSystems: 0 });
  });

  test("a script for each system is still checked for its phase", () => {
    const groupId = createDashboardGroup("db");

    expect(() => setDashboardGroupScripts(groupId, {
      preUpgrade: { scriptId: script("post_upgrade"), allSystems: true },
      postUpgrade: null,
    })).toThrow("must be a pre-upgrade script");
  });

  test("running a post script for each system from the dashboard refuses a read-only system it is owed to", async () => {
    const app = new Hono();
    app.route("/api", updatesRoutes);
    const groupId = createDashboardGroup("db");
    const nodeId = insertSystem("db1");
    getDb().update(systems).set({ dashboardGroupId: groupId }).where(eq(systems.id, nodeId)).run();
    setDashboardGroupScripts(groupId, { preUpgrade: null, postUpgrade: { scriptId: script("post_upgrade"), allSystems: true } });
    setDashboardGroupPostUpgradePending(groupId, true, [{ systemId: nodeId, name: "db1" }]);
    getDb().update(systems).set({ readOnly: 1 }).where(eq(systems.id, nodeId)).run();
    const run = vi.spyOn(updateService, "runGroupUpgradeScript");

    const response = await app.request(`/api/systems/dashboard-groups/${groupId}/post-upgrade-script/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });

    expect(response.status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });
});
