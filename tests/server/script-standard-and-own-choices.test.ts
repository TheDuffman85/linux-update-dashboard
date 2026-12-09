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
import scriptsRoutes from "../../server/routes/scripts";
import {
  createCustomPackageManager,
  createScript,
  getSystemOverrides,
  listScripts,
  resolveScript,
  setSystemOverrides,
} from "../../server/services/script-service";

function createSystem(name: string, detected: string[] = ["apt"]): number {
  return getDb().insert(systems).values({
    name,
    hostname: `${name}.local`,
    username: "root",
    pkgManager: detected[0] ?? null,
    detectedPkgManagers: JSON.stringify(detected),
  }).returning({ id: systems.id }).get().id;
}

const aptCheck = (name: string, isDefault = false) => ({
  name,
  type: "package_manager" as const,
  operation: "check_updates" as const,
  pkgManager: "apt",
  isDefault,
  steps: [{ label: "Check", command: `echo ${name}` }],
});

describe("standard scripts and systems keeping their own choice", () => {
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-standard-scripts-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    app = new Hono();
    app.route("/api/scripts", scriptsRoutes);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const json = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  test("names the script Standard runs for each operation", () => {
    createCustomPackageManager({ name: "hermes", label: "Hermes" });
    const older = createScript({ ...aptCheck("Older Hermes check"), pkgManager: "hermes" });
    createScript({ ...aptCheck("Newer Hermes check"), pkgManager: "hermes" });

    let standard = listScripts().standardScripts;
    expect(standard["apt/check_updates"]).toBe("builtin:apt:check_updates");
    // Without a default, a custom manager runs its oldest script.
    expect(standard["hermes/check_updates"]).toBe(older.id);
    // Hooks run nothing unless a default is set; custom actions are not listed.
    expect(standard["system/pre_upgrade"]).toBeNull();
    expect(Object.keys(standard).some((key) => key.includes("custom_action"))).toBe(false);

    const aptDefault = createScript(aptCheck("Team APT check", true));
    standard = listScripts().standardScripts;
    expect(standard["apt/check_updates"]).toBe(aptDefault.id);

    // A system's own choice still wins over Standard.
    const id = createSystem("own");
    setSystemOverrides(id, { "apt/check_updates": "builtin:apt:check_updates" });
    expect(resolveScript(id, "check_updates", "apt")?.id).toBe("builtin:apt:check_updates");
    expect(resolveScript(createSystem("plain"), "check_updates", "apt")?.id).toBe(aptDefault.id);
  });

  test("lists the systems a new default does not reach, and switches them to Standard", async () => {
    const first = createScript(aptCheck("First APT check"));
    const second = createScript(aptCheck("Second APT check"));
    const keeping = createSystem("keeping");
    const alreadyOnIt = createSystem("already");
    const withoutApt = createSystem("without-apt", ["dnf"]);
    createSystem("standard");
    setSystemOverrides(keeping, { "apt/check_updates": first.id });
    setSystemOverrides(alreadyOnIt, { "apt/check_updates": second.id });
    // An override for a manager the system does not use is not a choice that matters.
    setSystemOverrides(withoutApt, { "apt/check_updates": first.id });

    const res = await json("PUT", `/api/scripts/${encodeURIComponent(second.id)}`, { isDefault: true });

    expect(res.status).toBe(200);
    expect((await res.json()).systemsKeepingOwnChoice).toEqual([{ systemId: keeping, systemName: "keeping" }]);

    // Saving it again while it is already the default does not ask again.
    const again = await json("PUT", `/api/scripts/${encodeURIComponent(second.id)}`, { name: "Second APT check v2" });
    expect(await again.json()).not.toHaveProperty("systemsKeepingOwnChoice");

    const switched = await json("POST", `/api/scripts/${encodeURIComponent(second.id)}/switch-systems-to-default`);
    expect(await switched.json()).toEqual({ updated: 1 });
    expect(getSystemOverrides(keeping)).toEqual({});
    expect(resolveScript(keeping, "check_updates", "apt")?.id).toBe(second.id);
    // Others are left as they were.
    expect(getSystemOverrides(alreadyOnIt)).toEqual({ "apt/check_updates": second.id });
    expect(getSystemOverrides(withoutApt)).toEqual({ "apt/check_updates": first.id });
  });

  test("counts an opted-out upgrade hook as the system's own choice", async () => {
    const id = createSystem("opted-out");
    setSystemOverrides(id, { "system/pre_upgrade": "none" });

    const res = await json("POST", "/api/scripts", {
      name: "Snapshot",
      type: "system",
      operation: "pre_upgrade",
      isDefault: true,
      steps: [{ label: "Snapshot", command: "true" }],
    });

    expect((await res.json()).systemsKeepingOwnChoice).toEqual([{ systemId: id, systemName: "opted-out" }]);
  });

  test("marks a system for detection when it switches to a default detection script", async () => {
    const own = createScript({ ...aptCheck("Own APT detection"), operation: "detect" });
    const shared = createScript({ ...aptCheck("Shared APT detection", true), operation: "detect" });
    const id = createSystem("detecting");
    setSystemOverrides(id, { "apt/detect": own.id });
    getDb().update(systems).set({ pkgManagersDetectionStale: 0 }).run();

    await json("POST", `/api/scripts/${encodeURIComponent(shared.id)}/switch-systems-to-default`);

    expect(getDb().select().from(systems).where(eq(systems.id, id)).get()!.pkgManagersDetectionStale).toBe(1);
  });

  test("offers to replace the override hiding a custom manager and switches only listed systems", async () => {
    createCustomPackageManager({ name: "compose", label: "Compose" });
    const detect = { ...aptCheck("Old detector"), pkgManager: "compose", operation: "detect" as const };
    const old = createScript(detect);
    const missing = createSystem("missing", ["apt"]);
    setSystemOverrides(missing, { "compose/detect": old.id });
    const response = await json("POST", "/api/scripts", { ...detect, name: "New detector", isDefault: true });
    const { script, systemsKeepingOwnChoice } = await response.json();
    expect(systemsKeepingOwnChoice).toEqual([{ systemId: missing, systemName: "missing" }]);

    const other = createSystem("other");
    setSystemOverrides(other, { "compose/detect": old.id });
    const switched = await json("POST", `/api/scripts/${script.id}/switch-systems-to-default`, { systemIds: [missing] });
    expect(await switched.json()).toEqual({ updated: 1 });
    expect(resolveScript(missing, "detect", "compose")?.id).toBe(script.id);
    expect(resolveScript(other, "detect", "compose")?.id).toBe(old.id);
  });

  test("refuses to switch systems to a script that is not the default", async () => {
    const script = createScript(aptCheck("Not the default"));

    const res = await json("POST", `/api/scripts/${encodeURIComponent(script.id)}/switch-systems-to-default`);

    expect(res.status).toBe(400);
  });
});
