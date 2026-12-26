import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { credentials, systems, updateCache } from "../../server/db/schema";
import { initEncryptor, getEncryptor } from "../../server/security";
import { initSSHManager } from "../../server/ssh/connection";
import systemsRoutes from "../../server/routes/systems";
import { createCustomPackageManager, createScript } from "../../server/services/script-service";

function createCredential(): number {
  return getDb().insert(credentials).values({
    name: "Ops password",
    kind: "usernamePassword",
    payload: JSON.stringify({ username: "ops", password: "encrypted-password" }),
  }).returning({ id: credentials.id }).get().id;
}

function createSystem(detectedPkgManagers: string[] | null): number {
  return getDb().insert(systems).values({
    name: "managers",
    hostname: "managers.local",
    username: "ops",
    credentialId: createCredential(),
    pkgManager: detectedPkgManagers?.[0] ?? null,
    detectedPkgManagers: detectedPkgManagers ? JSON.stringify(detectedPkgManagers) : null,
  }).returning({ id: systems.id }).get().id;
}

function storedSystem(id: number) {
  return getDb().select().from(systems).where(eq(systems.id, id)).get()!;
}

/** A host where apt and the given commands are found, and nothing else. */
function fakeHost(found: string[] = []) {
  const sshManager = initSSHManager(1, 1, 1, getEncryptor());
  const calls = { connect: 0, disconnect: 0 };
  (sshManager as any).connect = async () => {
    calls.connect++;
    return {};
  };
  (sshManager as any).disconnect = () => {
    calls.disconnect++;
  };
  (sshManager as any).runCommand = async (_conn: unknown, command: string) =>
    ["apt", ...found].some((name) => command.includes(`command -v ${name} `))
      ? { stdout: "found\n", stderr: "", exitCode: 0 }
      : { stdout: "", stderr: "", exitCode: 1 };
  return { sshManager, calls };
}

function addLinuxbrew() {
  createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
  createScript({
    name: "Detect Linuxbrew",
    type: "package_manager",
    operation: "detect",
    pkgManager: "brewlinux",
    steps: [{ label: "Detect Linuxbrew", command: "command -v brew >/dev/null 2>&1 && echo 'found'" }],
  });
}

describe("detecting a system's package managers again", () => {
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-detect-package-managers-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    app = new Hono();
    app.route("/api/systems", systemsRoutes);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const detect = (id: number | string) =>
    app.request(`/api/systems/${id}/detect-package-managers`, { method: "POST" });
  const save = (id: number, body: unknown) =>
    app.request(`/api/systems/${id}/package-managers`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  test("finds a custom package manager added since, without saving it", async () => {
    const id = createSystem(["apt", "snap"]);
    addLinuxbrew();
    const { calls } = fakeHost(["brew"]);

    const res = await detect(id);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ detected: ["apt", "brewlinux"], detectionRevision: expect.any(String) });
    expect(JSON.parse(storedSystem(id).detectedPkgManagers!)).toEqual(["apt", "snap"]);
    expect(calls).toEqual({ connect: 1, disconnect: 1 });
  });

  test("manual detection and connection tests warn about inaccessible engines without exposing stderr", async () => {
    const id = createSystem(["apt"]);
    const { sshManager } = fakeHost();
    const run = sshManager.runCommand.bind(sshManager);
    sshManager.runCommand = async (conn, command) => {
      if (command.includes("command -v docker ")) {
        return { stdout: "", stderr: "permission denied on /private/path\nLUDASH_ENGINE_PROBE_FAILED\n", exitCode: 1 };
      }
      if (command.includes("command -v podman ")) {
        return { stdout: "", stderr: "connection refused\nLUDASH_ENGINE_PROBE_FAILED\n", exitCode: 1 };
      }
      return run(conn, command);
    };
    const detectionWarnings = [
      { engine: "docker", reason: "permission_denied" },
      { engine: "podman", reason: "unavailable" },
    ];
    const preview = await (await detect(id)).json();
    expect(preview).toEqual({ detected: ["apt"], detectionRevision: expect.any(String), detectionWarnings });

    (sshManager as any).testConnection = async () => ({ success: true, message: "Connection successful" });
    const res = await app.request("/api/systems/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostname: "host.example", port: 22, credentialId: storedSystem(id).credentialId }),
    });
    const body = await res.json();
    expect(body).toMatchObject({ success: true, detectedManagers: ["apt"], detectionWarnings });
    expect(JSON.stringify(body)).not.toContain("/private/path");
  });

  test("keeps a known engine that is down, unless the connection test targets another machine", async () => {
    const id = createSystem(["apt", "docker"]);
    const { sshManager } = fakeHost();
    const run = sshManager.runCommand.bind(sshManager);
    sshManager.runCommand = async (conn, command) => command.includes("command -v docker ")
      ? { stdout: "", stderr: "Cannot connect\nLUDASH_ENGINE_PROBE_FAILED\n", exitCode: 1 }
      : run(conn, command);
    (sshManager as any).testConnection = async () => ({ success: true, message: "Connection successful" });
    const detectionWarnings = [{ engine: "docker", reason: "unavailable" }];
    const testConnection = async (hostname: string) => (await app.request("/api/systems/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostname, port: 22, credentialId: storedSystem(id).credentialId, systemId: id }),
    })).json();

    expect(await (await detect(id)).json()).toMatchObject({ detected: ["apt", "docker"], detectionWarnings });
    expect(await testConnection("managers.local"))
      .toMatchObject({ detectedManagers: ["apt", "docker"], detectionWarnings });
    expect(await testConnection("other.local")).toMatchObject({ detectedManagers: ["apt"], detectionWarnings });
  });

  test("reports an unreachable system as an error, never as no managers", async () => {
    const id = createSystem(["apt"]);
    const { sshManager } = fakeHost();
    (sshManager as any).connect = async () => {
      throw new Error("Connection refused");
    };

    const res = await detect(id);

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Connection refused" });
    expect(JSON.parse(storedSystem(id).detectedPkgManagers!)).toEqual(["apt"]);
  });

  test("rejects unknown systems and invalid IDs", async () => {
    fakeHost();
    expect((await detect(9999)).status).toBe(404);
    expect((await detect("abc")).status).toBe(400);
  });

  test("saves the detected list with the package manager settings", async () => {
    const id = createSystem(["snap", "apt"]);
    addLinuxbrew();
    getDb().insert(updateCache).values({
      systemId: id,
      pkgManager: "snap",
      packageName: "core",
      currentVersion: "1",
      newVersion: "2",
    }).run();

    const res = await save(id, {
      disabledPkgManagers: [],
      detectedPkgManagers: ["apt", "brewlinux", "gone-manager", "apt"],
    });

    expect(res.status).toBe(200);
    const row = storedSystem(id);
    // Unknown managers and duplicates are dropped; the order detection found is kept.
    expect(JSON.parse(row.detectedPkgManagers!)).toEqual(["apt", "brewlinux"]);
    expect(row.pkgManager).toBe("apt");
    // Updates found by a manager that is gone would stay listed otherwise.
    expect(getDb().select().from(updateCache).where(eq(updateCache.systemId, id)).all()).toEqual([]);
  });

  test("keeps the cached updates when the detected list did not change", async () => {
    const id = createSystem(["apt"]);
    getDb().insert(updateCache).values({
      systemId: id,
      pkgManager: "apt",
      packageName: "openssl",
      currentVersion: "1",
      newVersion: "2",
    }).run();

    expect((await save(id, { detectedPkgManagers: ["apt"] })).status).toBe(200);
    expect(getDb().select().from(updateCache).where(eq(updateCache.systemId, id)).all()).toHaveLength(1);
  });

  test("stores an empty result, and leaves the list alone when it is left out", async () => {
    const id = createSystem(["apt"]);

    expect((await save(id, { disabledPkgManagers: [] })).status).toBe(200);
    expect(JSON.parse(storedSystem(id).detectedPkgManagers!)).toEqual(["apt"]);

    expect((await save(id, { detectedPkgManagers: [] })).status).toBe(200);
    const row = storedSystem(id);
    expect(JSON.parse(row.detectedPkgManagers!)).toEqual([]);
    expect(row.pkgManager).toBeNull();

    expect((await save(id, { detectedPkgManagers: "apt" })).status).toBe(400);
    expect((await save(id, { detectedPkgManagers: [1] })).status).toBe(400);
  });

  test("leaves the managers out of a connection test whose detection failed", async () => {
    const credentialId = createCredential();
    const { sshManager } = fakeHost();
    (sshManager as any).testConnection = async () => ({ success: true, message: "Connection successful" });
    (sshManager as any).connect = async () => {
      throw new Error("Connection reset");
    };

    const res = await app.request("/api/systems/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostname: "host.example", port: 22, credentialId }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body).not.toHaveProperty("detectedManagers");
  });

  test("lists an empty result of a connection test whose detection found nothing", async () => {
    const credentialId = createCredential();
    const { sshManager } = fakeHost();
    (sshManager as any).testConnection = async () => ({ success: true, message: "Connection successful" });
    (sshManager as any).runCommand = async () => ({ stdout: "", stderr: "", exitCode: 1 });

    const res = await app.request("/api/systems/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostname: "host.example", port: 22, credentialId }),
    });

    expect((await res.json()).detectedManagers).toEqual([]);
  });

  test("leaves the managers out of a connection test whose detection timed out", async () => {
    const credentialId = createCredential();
    const { sshManager } = fakeHost();
    (sshManager as any).testConnection = async () => ({ success: true, message: "Connection successful" });
    // Every detection command times out, which on its own would read as "none found".
    (sshManager as any).runCommand = async () => ({ stdout: "", stderr: "Command timed out after 10s", exitCode: -1 });

    const res = await app.request("/api/systems/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostname: "host.example", port: 22, credentialId }),
    });

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body).not.toHaveProperty("detectedManagers");
  });
});
