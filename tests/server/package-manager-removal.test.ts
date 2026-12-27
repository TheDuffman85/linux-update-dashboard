import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { credentials, systems } from "../../server/db/schema";
import { initEncryptor } from "../../server/security";
import systemsRoutes from "../../server/routes/systems";
import { getSystemOverrides, setSystemOverrides, updateCustomPackageManager } from "../../server/services/script-service";

function createSystem(values: Partial<typeof systems.$inferInsert> = {}): number {
  return getDb().insert(systems).values({
    name: "host",
    hostname: "host.local",
    username: "root",
    pkgManager: "apt",
    detectedPkgManagers: JSON.stringify(["apt"]),
    ...values,
  }).returning({ id: systems.id }).get().id;
}

function stored(id: number) {
  return getDb().select().from(systems).where(eq(systems.id, id)).get()!;
}

describe("removing package managers that are no longer detected", () => {
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-pm-removal-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    app = new Hono();
    app.route("/api/systems", systemsRoutes);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const put = (id: number, body: unknown) =>
    app.request(`/api/systems/${id}/package-managers`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  test("drops the stored settings, disabled mark and script overrides of a removed manager", async () => {
    const id = createSystem({
      disabledPkgManagers: JSON.stringify(["dnf", "flatpak"]),
      pkgManagerConfigs: JSON.stringify({
        apt: { autoHideKeptBackUpdates: true },
        dnf: { refreshMetadataOnCheck: false },
      }),
    });
    setSystemOverrides(id, {
      "dnf/check_updates": "builtin:dnf:check_updates",
      "dnf/detect": "builtin:dnf:detect",
      "apt/check_updates": "builtin:apt:check_updates",
    });

    const res = await put(id, { removedPkgManagers: ["dnf"] });

    expect(res.status).toBe(200);
    const system = stored(id);
    expect(JSON.parse(system.disabledPkgManagers!)).toEqual(["flatpak"]);
    expect(JSON.parse(system.pkgManagerConfigs!)).toEqual({ apt: { autoHideKeptBackUpdates: true } });
    expect(getSystemOverrides(id)).toEqual({ "apt/check_updates": "builtin:apt:check_updates" });
  });

  test("saves script changes with the package managers, or nothing if one is invalid", async () => {
    const id = createSystem();
    setSystemOverrides(id, { "apt/detect": "builtin:apt:detect", "snap/detect": "builtin:snap:detect" });
    const before = stored(id);
    for (const invalid of [
      { scriptOverrideChanges: { "apt/check_updates": "custom:999" } },
      { scriptOverrideChanges: [] },
      { customLinks: { linkIds: [999] } },
      { customLinks: null },
    ]) {
      const refused = await put(id, { disabledPkgManagers: ["snap"], ...invalid });
      expect(refused.status, JSON.stringify(invalid)).toBe(400);
      expect(stored(id)).toEqual(before);
    }

    const res = await put(id, {
      disabledPkgManagers: ["snap"],
      scriptOverrideChanges: { "snap/detect": "builtin:snap:detect", "apt/detect": null, "system/post_upgrade": "none" },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(stored(id).disabledPkgManagers!)).toEqual(["snap"]);
    expect(getSystemOverrides(id)).toEqual({ "system/post_upgrade": "none" });
    // Another detection script can find something else.
    expect(stored(id).pkgManagersDetectionStale).toBe(1);
  });

  test("also drops a removed manager from settings sent with it", async () => {
    const id = createSystem();
    setSystemOverrides(id, { "dnf/check_updates": "builtin:dnf:check_updates" });

    const res = await put(id, {
      removedPkgManagers: ["dnf"],
      disabledPkgManagers: ["dnf"],
      pkgManagerConfigs: { dnf: { refreshMetadataOnCheck: true }, apt: { autoHideKeptBackUpdates: true } },
    });

    expect(res.status).toBe(200);
    const system = stored(id);
    expect(JSON.parse(system.disabledPkgManagers!)).toEqual([]);
    expect(JSON.parse(system.pkgManagerConfigs!)).toEqual({ apt: { autoHideKeptBackUpdates: true } });
    expect(getSystemOverrides(id)).toEqual({});
  });

  test("leaves everything alone without removed managers", async () => {
    const id = createSystem({ pkgManagerConfigs: JSON.stringify({ dnf: { refreshMetadataOnCheck: false } }) });
    setSystemOverrides(id, { "dnf/check_updates": "builtin:dnf:check_updates" });

    expect((await put(id, { disabledPkgManagers: [] })).status).toBe(200);

    expect(JSON.parse(stored(id).pkgManagerConfigs!)).toEqual({ dnf: { refreshMetadataOnCheck: false } });
    expect(getSystemOverrides(id)).toEqual({ "dnf/check_updates": "builtin:dnf:check_updates" });
  });

  test("refuses removed managers that are not a list of names", async () => {
    const id = createSystem();
    const res = await put(id, { removedPkgManagers: "dnf" });
    expect(res.status).toBe(400);
  });

  test("keeps an older system's APT auto-hide setting when another manager is removed", async () => {
    const id = createSystem({
      autoHideKeptBackUpdates: 1,
      pkgManagerConfigs: null,
      disabledPkgManagers: JSON.stringify(["flatpak"]),
    });

    const res = await put(id, { removedPkgManagers: ["flatpak"] });

    expect(res.status).toBe(200);
    const system = stored(id);
    expect(system.autoHideKeptBackUpdates).toBe(1);
    expect(system.pkgManagerConfigs).toBeNull();
    expect(JSON.parse(system.disabledPkgManagers!)).toEqual([]);
  });

  test("keeps an older system's APT auto-hide setting when the removal rewrites the settings", async () => {
    const id = createSystem({
      autoHideKeptBackUpdates: 1,
      pkgManagerConfigs: JSON.stringify({ dnf: { refreshMetadataOnCheck: false } }),
    });

    const res = await put(id, { removedPkgManagers: ["dnf"] });

    expect(res.status).toBe(200);
    const system = stored(id);
    expect(system.autoHideKeptBackUpdates).toBe(1);
    expect(JSON.parse(system.pkgManagerConfigs!)).toEqual({ apt: { autoHideKeptBackUpdates: true } });
  });

  describe("in the system form", () => {
    let id: number;
    const save = (body: object) => app.request(`/api/systems/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "host", hostname: "host.local", port: 22, credentialId: stored(id).credentialId, ...body }),
    });

    beforeEach(() => {
      const credentialId = getDb().insert(credentials).values({
        name: "Root", kind: "usernamePassword", payload: JSON.stringify({ username: "root", password: "encrypted" }),
      }).returning({ id: credentials.id }).get().id;
      id = createSystem({
        credentialId,
        autoHideKeptBackUpdates: 1,
        disabledPkgManagers: JSON.stringify(["dnf"]),
        pkgManagerConfigs: JSON.stringify({ dnf: { refreshMetadataOnCheck: false } }),
      });
      setSystemOverrides(id, {
        "dnf/check_updates": "builtin:dnf:check_updates",
        "apt/check_updates": "builtin:apt:check_updates",
      });
    });

    test("removes a manager, and keeps an older system's APT auto-hide setting", async () => {
      expect((await save({ removedPkgManagers: ["dnf"] })).status).toBe(200);
      const system = stored(id);
      expect(JSON.parse(system.disabledPkgManagers!)).toEqual([]);
      expect(JSON.parse(system.pkgManagerConfigs!)).toEqual({ apt: { autoHideKeptBackUpdates: true } });
      expect(system.autoHideKeptBackUpdates).toBe(1);
      expect(getSystemOverrides(id)).toEqual({ "apt/check_updates": "builtin:apt:check_updates" });
    });

    test("drops the script overrides of a manager it turns off, as the dialog does", async () => {
      expect((await save({ disabledPkgManagers: ["dnf", "apt"] })).status).toBe(200);
      // DNF was off before, so its overrides are not touched.
      expect(getSystemOverrides(id)).toEqual({ "dnf/check_updates": "builtin:dnf:check_updates" });
    });

    test("does not take back script overrides sent for a manager it removes or turns off", async () => {
      const scriptOverrides = {
        "dnf/check_updates": "builtin:dnf:check_updates",
        "apt/check_updates": "builtin:apt:check_updates",
        "snap/check_updates": "builtin:snap:check_updates",
      };
      const res = await save({ removedPkgManagers: ["dnf"], disabledPkgManagers: ["apt"], scriptOverrides });
      expect(res.status).toBe(200);
      expect(getSystemOverrides(id)).toEqual({ "snap/check_updates": "builtin:snap:check_updates" });
    });

    test("changes only the script overrides named, except those of managers it turns off or removes", async () => {
      const res = await save({
        disabledPkgManagers: ["apt"],
        scriptOverrideChanges: {
          "apt/check_updates": "builtin:apt:check_updates",
          "snap/check_updates": "builtin:snap:check_updates",
          "system/pre_upgrade": "none",
        },
      });
      expect(res.status).toBe(200);
      expect(getSystemOverrides(id)).toEqual({
        "dnf/check_updates": "builtin:dnf:check_updates",
        "snap/check_updates": "builtin:snap:check_updates",
        "system/pre_upgrade": "none",
      });
      expect((await save({ scriptOverrideChanges: { "system/pre_upgrade": null } })).status).toBe(200);
      expect(getSystemOverrides(id)).not.toHaveProperty("system/pre_upgrade");
    });

    test("keeps system script overrides when the reserved name is sent as a manager", async () => {
      const scriptOverrides = { "system/pre_upgrade": "none" };
      expect((await save({ disabledPkgManagers: ["system"], scriptOverrides })).status).toBe(200);
      expect(getSystemOverrides(id)).toEqual(scriptOverrides);
    });

    test("changes only APT's auto-hide setting when the older field is sent alone", async () => {
      updateCustomPackageManager("apt", { configEntries: [{ key: "mirror", description: "", defaultValue: "a" }] });
      const configs = { apt: { autoHideKeptBackUpdates: true, mirror: "b" }, docker: { watchtowerEnabled: true } };
      expect((await save({ pkgManagerConfigs: configs })).status).toBe(200);
      const saved = () => JSON.parse(stored(id).pkgManagerConfigs!);
      expect(saved()).toMatchObject(configs);

      expect((await save({ autoHideKeptBackUpdates: true })).status).toBe(200);
      expect(saved()).toMatchObject(configs);
      expect((await save({ autoHideKeptBackUpdates: false })).status).toBe(200);
      expect(saved()).toMatchObject({ ...configs, apt: { autoHideKeptBackUpdates: false, mirror: "b" } });
      expect(stored(id).autoHideKeptBackUpdates).toBe(0);

      // What a form reads has the custom entry too, as it sends everything back.
      const read = await (await app.request(`/api/systems/${id}`)).json();
      expect(read.system.pkgManagerConfigs.apt).toMatchObject({ mirror: "b" });
    });

    test("leaves package managers alone when nothing about them is sent", async () => {
      const before = stored(id);
      expect((await save({ name: "renamed" })).status).toBe(200);
      const { disabledPkgManagers, pkgManagerConfigs, detectedPkgManagers, pkgManagersDetectionVersion } = stored(id);
      expect({ disabledPkgManagers, pkgManagerConfigs, detectedPkgManagers, pkgManagersDetectionVersion }).toEqual({
        disabledPkgManagers: before.disabledPkgManagers,
        pkgManagerConfigs: before.pkgManagerConfigs,
        detectedPkgManagers: before.detectedPkgManagers,
        pkgManagersDetectionVersion: before.pkgManagersDetectionVersion,
      });
      expect(Object.keys(getSystemOverrides(id))).toHaveLength(2);
    });
  });
});
