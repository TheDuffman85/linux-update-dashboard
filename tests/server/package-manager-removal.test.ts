import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems } from "../../server/db/schema";
import { initEncryptor } from "../../server/security";
import systemsRoutes from "../../server/routes/systems";
import { getSystemOverrides, setSystemOverrides } from "../../server/services/script-service";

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
});
