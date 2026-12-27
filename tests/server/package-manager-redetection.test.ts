import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { credentials, systems } from "../../server/db/schema";
import { initEncryptor, getEncryptor } from "../../server/security";
import { initSSHManager } from "../../server/ssh/connection";
import scriptsRoutes from "../../server/routes/scripts";
import systemsRoutes from "../../server/routes/systems";
import {
  createCustomPackageManager,
  createScript,
  detectPackageManagersWithScripts,
  markPackageManagerDetectionStale,
  setSystemOverrides,
  updateCustomPackageManager,
  updateScript,
} from "../../server/services/script-service";
import { checkUpdates } from "../../server/services/update-service";
import { updateCredential } from "../../server/services/credential-service";
import {
  createSystem as createSystemRecord,
  clearTrustedHostKey,
  detectAndStorePkgManager,
  needsPkgManagerDetection,
  getDetectionRevision,
  persistTrustedHostKey,
  updateSystem,
  updateSystemPackageManagers,
} from "../../server/services/system-service";

function createSystem(name: string, detected: string[] = ["apt"]): number {
  return getDb().insert(systems).values({
    name,
    hostname: `${name}.local`,
    username: "root",
    pkgManager: detected[0] ?? null,
    detectedPkgManagers: JSON.stringify(detected),
  }).returning({ id: systems.id }).get().id;
}

function stored(id: number) {
  return getDb().select().from(systems).where(eq(systems.id, id)).get()!;
}

function stale(id: number): boolean {
  return stored(id).pkgManagersDetectionStale === 1;
}

const detectScript = (pkgManager: string, command = `command -v ${pkgManager} >/dev/null 2>&1 && echo 'found'`) => ({
  name: `Detect ${pkgManager}`,
  type: "package_manager" as const,
  operation: "detect" as const,
  pkgManager,
  steps: [{ label: "Detect", command }],
});

/** A host that answers detection for the given commands; `unanswered` ones never finish. */
function fakeHost(found: string[], unanswered: string[] = []) {
  const sshManager = initSSHManager(1, 1, 1, getEncryptor());
  (sshManager as any).connect = async () => ({});
  (sshManager as any).disconnect = () => {};
  (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
    const name = /command -v (\S+) /.exec(command)?.[1] ?? "";
    if (unanswered.includes(name)) return { stdout: "", stderr: "Command timed out after 10s", exitCode: -1 };
    return found.includes(name)
      ? { stdout: "found\n", stderr: "", exitCode: 0 }
      : { stdout: "", stderr: "", exitCode: 1 };
  };
  return sshManager;
}

describe("detecting package managers again after detection changed", () => {
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-redetection-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    app = new Hono();
    app.route("/api/scripts", scriptsRoutes);
    app.route("/api/systems", systemsRoutes);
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

  test("marks every system when a detection script is created, changed or deleted", async () => {
    const first = createSystem("first");
    const second = createSystem("second");
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });

    const created = await json("POST", "/api/scripts", detectScript("brewlinux"));
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    expect(stale(first) && stale(second)).toBe(true);

    getDb().update(systems).set({ pkgManagersDetectionStale: 0 }).run();
    const updated = await json("PUT", `/api/scripts/${createdBody.script.id}`, {
      steps: [{ label: "Detect", command: "test -x /home/linuxbrew/.linuxbrew/bin/brew && echo found" }],
    });
    expect(updated.status).toBe(200);
    expect(stale(first) && stale(second)).toBe(true);

    getDb().update(systems).set({ pkgManagersDetectionStale: 0 }).run();
    const deleted = await json("DELETE", `/api/scripts/${createdBody.script.id}`);
    expect(deleted.status).toBe(200);
    expect(stale(first) && stale(second)).toBe(true);
  });

  test("leaves systems alone for scripts that do not detect", async () => {
    const id = createSystem("plain");

    const res = await json("POST", "/api/scripts", {
      name: "APT check",
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "apt",
      steps: [{ label: "Run", command: "apt list --upgradable" }],
    });

    expect(res.status).toBe(201);
    expect(stale(id)).toBe(false);
  });

  test("marks every system when an imported package manager brings a detection script", async () => {
    const id = createSystem("importing");

    const res = await json("POST", "/api/scripts/package-managers/import", {
      format: "ludash.custom-package-manager.v1",
      packageManager: { name: "hermes", label: "Hermes", parserConfig: null, configEntries: [] },
      scripts: [detectScript("hermes")],
    });

    expect(res.status).toBe(200);
    expect(stale(id)).toBe(true);
  });

  test("marks only the system whose own detection script changed", () => {
    const changed = createSystem("changed");
    const other = createSystem("other");
    const script = createScript(detectScript("apt", "command -v apt-get >/dev/null 2>&1 && echo 'found'"));
    getDb().update(systems).set({ pkgManagersDetectionStale: 0 }).run();

    setSystemOverrides(changed, { "apt/detect": script.id });
    expect(stale(changed)).toBe(true);
    expect(stale(other)).toBe(false);

    getDb().update(systems).set({ pkgManagersDetectionStale: 0 }).run();
    // Overrides of other operations do not touch detection.
    setSystemOverrides(changed, { "system/pre_upgrade": "none" });
    expect(stale(changed)).toBe(false);

    setSystemOverrides(changed, { "apt/detect": null });
    expect(stale(changed)).toBe(true);
  });

  test("detects again at the next check, and stores what it finds", async () => {
    const id = createSystem("checked", ["apt", "snap"]);
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    getDb().update(systems).set({ pkgManagersDetectionStale: 1 }).where(eq(systems.id, id)).run();
    createScript(detectScript("brewlinux", "command -v brew >/dev/null 2>&1 && echo 'found'"));

    expect(needsPkgManagerDetection(stored(id))).toBe(true);
    const detected = await detectAndStorePkgManager(id, fakeHost(["apt", "brew"]), {} as never);

    expect(detected).toEqual(["apt", "brewlinux"]);
    const row = stored(id);
    expect(JSON.parse(row.detectedPkgManagers!)).toEqual(["apt", "brewlinux"]);
    expect(row.pkgManager).toBe("apt");
    expect(row.pkgManagersDetectionStale).toBe(0);
    expect(needsPkgManagerDetection(row)).toBe(false);
  });

  test("detects using saved or draft project paths and saves only the confirmed preview", async () => {
    const id = createSystem("project");
    const manager = { name: "compose", label: "Compose", configEntries: [
      { key: "projectPath", description: "", defaultValue: "/default" },
    ] };
    createCustomPackageManager(manager);
    createScript(detectScript("compose", "command -v {{config.projectPath}} && echo found"));
    const path = `/api/systems/${id}`;
    const settings = { pkgManagerConfigs: { compose: { projectPath: "/saved" } } };
    expect((await json("PUT", path + "/package-managers", settings)).status).toBe(200);
    const ssh = fakeHost(["apt", "/saved"]);
    expect(await detectAndStorePkgManager(id, ssh, {} as never)).toEqual(["apt", "compose"]);
    const preview = await (await json("POST", path + "/detect-package-managers")).json();
    expect(preview.detected).toEqual(["apt", "compose"]);

    fakeHost(["apt", "/draft"]);
    const draft = { pkgManagerConfigs: { compose: { projectPath: "/draft" } } };
    const result = await (await json("POST", path + "/detect-package-managers", draft)).json();
    expect(result.detected).toEqual(["apt", "compose"]);
    expect(JSON.parse(stored(id).pkgManagerConfigs!)).toEqual(settings.pkgManagerConfigs);
    expect((await json("PUT", path + "/package-managers", {
      ...draft, detectedPkgManagers: result.detected, detectionRevision: result.detectionRevision,
    })).status).toBe(200);
    expect(stale(id)).toBe(false);

    // A fresh revision for one set of settings cannot settle detection for another.
    const fresh = await (await json("POST", path + "/detect-package-managers", draft)).json();
    await json("PUT", path + "/package-managers", {
      ...settings, detectedPkgManagers: fresh.detected, detectionRevision: fresh.detectionRevision,
    });
    expect(stale(id)).toBe(true);
    await detectAndStorePkgManager(id, ssh, {} as never);
    await json("PUT", path + "/package-managers", draft);
    expect(stale(id)).toBe(true);
  });

  test("a connection test detects with unsaved settings, which saving the form with them settles", async () => {
    createCustomPackageManager({ name: "compose", label: "Compose", configEntries: [
      { key: "projectPath", description: "", defaultValue: "/default" },
    ] });
    createScript(detectScript("compose", "command -v {{config.projectPath}} && echo found"));
    const credentialId = getDb().insert(credentials).values({
      name: "Ops", kind: "usernamePassword", payload: JSON.stringify({ username: "ops", password: "encrypted" }),
    }).returning({ id: credentials.id }).get().id;
    (fakeHost(["apt", "/draft"]) as any).testConnection = async () => ({ success: true, message: "ok" });
    const connection = { hostname: "form.local", port: 22, credentialId, hostKeyVerificationEnabled: false };
    const draft = { pkgManagerConfigs: { compose: { projectPath: "/draft" } } };
    const testConnection = async (extra: object) =>
      (await json("POST", "/api/systems/test-connection", { ...connection, ...extra })).json();
    const detection = (result: { detectedManagers: string[]; detectionRevision: string }) =>
      ({ detectedPkgManagers: result.detectedManagers, detectionRevision: result.detectionRevision });

    expect((await testConnection({})).detectedManagers).toEqual(["apt"]);
    const added = await testConnection(draft);
    expect(added.detectedManagers).toEqual(["apt", "compose"]);
    const created = await json("POST", "/api/systems", {
      ...connection, ...draft, ...detection(added), name: "form", checkForUpdates: false,
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect(stale(id)).toBe(false);

    // Editing: the saved settings unless others are sent.
    expect((await testConnection({ systemId: id })).detectedManagers).toEqual(["apt", "compose"]);
    const other = { pkgManagerConfigs: { compose: { projectPath: "/other" } } };
    const edited = await testConnection({ systemId: id, ...other });
    expect(edited.detectedManagers).toEqual(["apt"]);
    await json("PUT", `/api/systems/${id}`, { ...connection, ...other, ...detection(edited), name: "form" });
    expect(stale(id)).toBe(false);
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt"]);

    const invalid = await json("POST", "/api/systems/test-connection", {
      ...connection, pkgManagerConfigs: { docker: { watchtowerMinImageAgeHours: -1 } },
    });
    expect(invalid.status).toBe(400);
  });

  test("a changed manager default is used at the next check", async () => {
    const id = createSystem("defaults");
    const entry = { key: "path", description: "", defaultValue: "/old" };
    createCustomPackageManager({ name: "compose", label: "Compose", configEntries: [entry] });
    createScript(detectScript("compose", "command -v {{config.path}} && echo found"));
    const ssh = fakeHost(["apt", "/new"]);
    expect(await detectAndStorePkgManager(id, ssh, {} as never)).toEqual(["apt"]);
    expect(stale(id)).toBe(false);
    updateCustomPackageManager("compose", { label: "Compose", configEntries: [{ ...entry, defaultValue: "/new" }] });
    expect(stale(id)).toBe(true);
    expect(await detectAndStorePkgManager(id, ssh, {} as never)).toEqual(["apt", "compose"]);
    expect(stale(id)).toBe(false);
  });

  test("overlapping checks on separate hosts both finish current", async () => {
    const first = createSystem("first");
    const second = createSystem("second");
    markPackageManagerDetectionStale();
    const ssh = fakeHost(["apt"]);
    await Promise.all([first, second].map((id) => detectAndStorePkgManager(id, ssh, {} as never)));
    expect([stale(first), stale(second)]).toEqual([false, false]);
    const preview = await (await json("POST", `/api/systems/${first}/detect-package-managers`)).json();
    await detectAndStorePkgManager(second, ssh, {} as never);
    await json("PUT", `/api/systems/${first}/package-managers`, {
      detectedPkgManagers: preview.detected, detectionRevision: preview.detectionRevision,
    });
    expect(stale(first)).toBe(false);
  });

  test("keeps a manager whose detection could not finish", async () => {
    const id = createSystem("flaky", ["apt", "flatpak"]);

    // flatpak's check timed out; snap's did too, but the system never had it.
    const detected = await detectPackageManagersWithScripts(
      id,
      fakeHost(["apt"], ["flatpak", "snap"]),
      {} as never,
      ["apt", "flatpak"],
    );

    expect(detected).toEqual({ detected: ["apt", "flatpak"], unanswered: ["flatpak", "snap"] });
  });

  test("tries again at the next check when a detection did not finish", async () => {
    const id = createSystem("retried", ["apt"]);
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    createScript(detectScript("brewlinux", "command -v brew >/dev/null 2>&1 && echo 'found'"));
    expect(stale(id)).toBe(true);

    // The new manager's detection times out: what was found is kept, and so is the mark.
    expect(await detectAndStorePkgManager(id, fakeHost(["apt", "brew"], ["brew"]), {} as never)).toEqual(["apt"]);
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt"]);
    expect(stale(id)).toBe(true);
    expect(needsPkgManagerDetection(stored(id))).toBe(true);

    // The next check finds it.
    expect(await detectAndStorePkgManager(id, fakeHost(["apt", "brew"]), {} as never)).toEqual(["apt", "brewlinux"]);
    expect(stale(id)).toBe(false);
  });

  test("refuses to hand the dialog an incomplete detection", async () => {
    const id = createSystem("dialog", ["apt", "flatpak"]);
    fakeHost(["apt"], ["flatpak"]);

    const res = await json("POST", `/api/systems/${id}/detect-package-managers`);

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ unanswered: ["flatpak"] });
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt", "flatpak"]);
  });

  test("clears the mark when the dialog saves a detected list found under the current revision", async () => {
    const id = createSystem("saved");
    getDb().update(systems).set({ pkgManagersDetectionStale: 1 }).where(eq(systems.id, id)).run();
    fakeHost(["apt"]);
    const detection = await (await json("POST", `/api/systems/${id}/detect-package-managers`)).json();

    expect((await json("PUT", `/api/systems/${id}/package-managers`, {
      detectedPkgManagers: detection.detected,
      detectionRevision: detection.detectionRevision,
    })).status).toBe(200);
    expect(stale(id)).toBe(false);

    // Saving without a detected list leaves the mark for the next check.
    getDb().update(systems).set({ pkgManagersDetectionStale: 1 }).where(eq(systems.id, id)).run();
    expect((await json("PUT", `/api/systems/${id}/package-managers`, { disabledPkgManagers: [] })).status).toBe(200);
    expect(stale(id)).toBe(true);

    // So does a detected list without its revision: nothing says it is current.
    expect((await json("PUT", `/api/systems/${id}/package-managers`, { detectedPkgManagers: ["apt"] })).status).toBe(200);
    expect(stale(id)).toBe(true);
  });

  test("keeps a mark set while the dialog's detection result waited to be saved", async () => {
    const id = createSystem("raced", ["apt"]);
    fakeHost(["apt", "brew"]);
    const detection = await (await json("POST", `/api/systems/${id}/detect-package-managers`)).json();
    expect(detection.detected).toEqual(["apt"]);

    // A detection script for a new manager arrives before the dialog is saved.
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    createScript(detectScript("brewlinux", "command -v brew >/dev/null 2>&1 && echo 'found'"));
    expect(stale(id)).toBe(true);

    expect((await json("PUT", `/api/systems/${id}/package-managers`, {
      detectedPkgManagers: detection.detected,
      detectionRevision: detection.detectionRevision,
    })).status).toBe(200);

    // The older result is saved, but the next check still looks for the new manager.
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt"]);
    expect(stale(id)).toBe(true);
    expect(await detectAndStorePkgManager(id, fakeHost(["apt", "brew"]), {} as never)).toEqual(["apt", "brewlinux"]);
    expect(stale(id)).toBe(false);
  });

  test("marks the system again when an older dialog result overwrites a newer check", async () => {
    const id = createSystem("overwritten", ["apt"]);
    fakeHost(["apt"]);
    const detection = await (await json("POST", `/api/systems/${id}/detect-package-managers`)).json();

    // While the dialog waits, flatpak is installed and a check detects it.
    getDb().update(systems).set({ pkgManagersDetectionStale: 1 }).where(eq(systems.id, id)).run();
    await detectAndStorePkgManager(id, fakeHost(["apt", "flatpak"]), {} as never);
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt", "flatpak"]);
    expect(stale(id)).toBe(false);

    // Saving the dialog's older result loses flatpak for now, but marks the system.
    expect((await json("PUT", `/api/systems/${id}/package-managers`, {
      detectedPkgManagers: detection.detected,
      detectionRevision: detection.detectionRevision,
    })).status).toBe(200);
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt"]);
    expect(stale(id)).toBe(true);

    // The next check finds it again.
    expect(await detectAndStorePkgManager(id, fakeHost(["apt", "flatpak"]), {} as never)).toEqual(["apt", "flatpak"]);
    expect(stale(id)).toBe(false);
  });

  test("marks the system again when an older dialog result follows a check after a script change", async () => {
    const id = createSystem("after-check", ["apt"]);
    fakeHost(["apt"]);
    const detection = await (await json("POST", `/api/systems/${id}/detect-package-managers`)).json();

    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    createScript(detectScript("brewlinux", "command -v brew >/dev/null 2>&1 && echo 'found'"));
    await detectAndStorePkgManager(id, fakeHost(["apt", "brew"]), {} as never);
    expect(stale(id)).toBe(false);

    expect((await json("PUT", `/api/systems/${id}/package-managers`, {
      detectedPkgManagers: detection.detected,
      detectionRevision: detection.detectionRevision,
    })).status).toBe(200);
    expect(stale(id)).toBe(true);
  });

  test("marks a system whose first detection did not finish", async () => {
    const id = getDb().insert(systems).values({
      name: "first",
      hostname: "first.local",
      username: "root",
    }).returning({ id: systems.id }).get().id;
    expect(stale(id)).toBe(false);

    // APT answers, flatpak times out: what was found is stored, and the next check tries again.
    expect(await detectAndStorePkgManager(id, fakeHost(["apt"], ["flatpak"]), {} as never)).toEqual(["apt"]);
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt"]);
    expect(stale(id)).toBe(true);
    expect(needsPkgManagerDetection(stored(id))).toBe(true);
  });

  test("keeps the mark when a detection script changes while a check detects", async () => {
    const id = createSystem("during", ["apt"]);
    getDb().update(systems).set({ pkgManagersDetectionStale: 1 }).where(eq(systems.id, id)).run();
    const sshManager = fakeHost(["apt"]);
    const runCommand = (sshManager as any).runCommand;
    let changed = false;
    (sshManager as any).runCommand = async (conn: unknown, command: string) => {
      if (!changed) {
        changed = true;
        markPackageManagerDetectionStale();
      }
      return runCommand(conn, command);
    };

    await detectAndStorePkgManager(id, sshManager, {} as never);

    expect(stale(id)).toBe(true);
  });

  test("marks a new system whose detection result may be out of date", async () => {
    const credentialId = getDb().insert(credentials).values({
      name: "Ops",
      kind: "usernamePassword",
      payload: JSON.stringify({ username: "ops", password: "encrypted-password" }),
    }).returning({ id: credentials.id }).get().id;
    const create = (hostname: string, detectionRevision?: string) => createSystemRecord({
      name: hostname,
      hostname,
      port: 22,
      credentialId,
      hostKeyVerificationEnabled: false,
      detectedPkgManagers: ["apt"],
      detectionRevision,
    });

    const revision = (hostname: string) =>
      getDetectionRevision(null, null, { hostname, port: 22, credentialId, hostKeyVerificationEnabled: false });
    expect(stale(create("current.local", revision("current.local")))).toBe(false);
    const older = revision("older.local");
    markPackageManagerDetectionStale();
    expect(stale(create("older.local", older))).toBe(true);
    expect(stale(create("unknown.local"))).toBe(true);
  });

  test("leaves systems alone when a detection script changes in a way detection does not see", () => {
    const first = createSystem("first");
    const second = createSystem("second");
    const unused = createScript(detectScript("apt", "command -v apt-get >/dev/null 2>&1 && echo 'found'"));
    getDb().update(systems).set({ pkgManagersDetectionStale: 0 }).run();

    // No system runs it: the built-in APT detection stays the standard.
    updateScript(unused.id, { description: "Typo fixed" });
    updateScript(unused.id, { steps: [{ label: "Detect", command: "test -x /usr/bin/apt && echo found" }] });
    expect([stale(first), stale(second)]).toEqual([false, false]);

    // One system runs it: only that one detects again when its steps change.
    setSystemOverrides(first, { "apt/detect": unused.id });
    getDb().update(systems).set({ pkgManagersDetectionStale: 0 }).run();
    updateScript(unused.id, { name: "Renamed" });
    expect(stale(first)).toBe(false);
    updateScript(unused.id, { steps: [{ label: "Detect", command: "command -v apt >/dev/null && echo found" }] });
    expect([stale(first), stale(second)]).toEqual([true, false]);

    // Made the default, it reaches every system that follows the standard.
    getDb().update(systems).set({ pkgManagersDetectionStale: 0 }).run();
    updateScript(unused.id, { isDefault: true });
    expect([stale(first), stale(second)]).toEqual([false, true]);
  });

  test("keeps an older system's manager when its detection cannot finish", async () => {
    const id = getDb().insert(systems).values({
      name: "legacy",
      hostname: "legacy.local",
      username: "root",
      pkgManager: "apt",
      detectedPkgManagers: null,
    }).returning({ id: systems.id }).get().id;

    expect(await detectAndStorePkgManager(id, fakeHost([], ["apt"]), {} as never)).toEqual(["apt"]);
    expect(stored(id).pkgManager).toBe("apt");
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt"]);
    expect(stale(id)).toBe(true);
  });

  describe("a container engine that cannot be reached", () => {
    const hostKey = (name: string) => ({
      systemId: 0, role: "target" as const, host: "h", port: 22,
      algorithm: "ssh-ed25519", fingerprintSha256: `SHA256:${name}`, rawKey: name,
    });
    /** Docker's CLI is there, but its daemon does not answer this login. */
    const engineDown = (stderr = "permission denied") => {
      const sshManager = fakeHost(["apt"]);
      const run = (sshManager as any).runCommand;
      (sshManager as any).runCommand = async (conn: unknown, command: string) => command.includes("command -v docker ")
        ? { stdout: "", stderr: `${stderr}\nLUDASH_ENGINE_PROBE_FAILED\n`, exitCode: 1 }
        : run(conn, command);
      return sshManager;
    };
    /** Runs a normal check, which detects only if the system is marked for it. */
    const check = async (sshManager = engineDown()) => {
      const run = (sshManager as any).runCommand;
      let detections = 0;
      (sshManager as any).runCommand = async (conn: unknown, command: string) => {
        if (command.includes("command -v docker ")) detections++;
        // Everything but detection succeeds without output.
        return /command -v [\s\S]*found/.test(command) ? run(conn, command) : { stdout: "", stderr: "", exitCode: 0 };
      };
      await checkUpdates(id);
      return { detections, managers: JSON.parse(stored(id).detectedPkgManagers!) };
    };

    let credentialId: number;
    let jump: number;
    let id: number;
    const target = () => ({ name: "moved", hostname: "moved.local", port: 22, credentialId, proxyJumpSystemId: jump });
    const jumpTarget = () => ({ name: "jump", hostname: "jump.local", port: 22, credentialId: jumpCredentialId });
    let jumpCredentialId: number;

    beforeEach(() => {
      const credential = (name: string) => getDb().insert(credentials).values({
        name,
        kind: "usernamePassword",
        payload: JSON.stringify({ username: name, password: getEncryptor().encrypt("secret") }),
      }).returning({ id: credentials.id }).get().id;
      credentialId = credential("ops");
      jumpCredentialId = credential("jumper");
      jump = createSystemRecord(jumpTarget());
      id = createSystemRecord({
        ...target(), detectedPkgManagers: ["apt", "docker"], detectionRevision: getDetectionRevision(null, null, target()),
      });
      persistTrustedHostKey(id, hostKey("old"));
      // Settled on the machine as it is now.
      getDb().update(systems).set({ pkgManagersFromOldTarget: 0, pkgManagersDetectionStale: 0 }).run();
    });

    test("is kept while the system stays the same machine", async () => {
      updateSystem(id, { ...target(), name: "renamed" });
      persistTrustedHostKey(id, hostKey("old"));
      expect(await check()).toEqual({ detections: 0, managers: ["apt", "docker"] });
      for (const reason of ["permission denied", "Cannot connect"]) {
        markPackageManagerDetectionStale(id);
        expect(await check(engineDown(reason))).toEqual({ detections: 1, managers: ["apt", "docker"] });
      }
    });

    test.each<[string, () => void]>([
      ["another hostname", () => updateSystem(id, { ...target(), hostname: "new.local" })],
      ["another port", () => updateSystem(id, { ...target(), port: 2222 })],
      ["another login", () => updateSystem(id, { ...target(), credentialId: jumpCredentialId })],
      ["no jump host", () => updateSystem(id, { ...target(), proxyJumpSystemId: null })],
      ["a jump host at another address", () => updateSystem(jump, { ...jumpTarget(), hostname: "new-jump.local" })],
      ["another host key", () => persistTrustedHostKey(id, hostKey("new"))],
      ["a revoked host key", () => clearTrustedHostKey(id)],
      ["a renamed login in its credential", () => updateCredential(credentialId, {
        name: "ops", payload: { username: "renamed", password: "secret" },
      })],
    ])("is dropped after a change to %s", async (_change, change) => {
      change();
      // The old list stays until the machine is checked.
      expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt", "docker"]);

      engineDown();
      const preview = await (await json("POST", `/api/systems/${id}/detect-package-managers`)).json();
      expect(preview).toMatchObject({ detected: ["apt"], detectionWarnings: [{ engine: "docker" }] });

      expect(await check()).toEqual({ detections: 1, managers: ["apt"] });
      expect(stored(id)).toMatchObject({ pkgManagersFromOldTarget: 0, pkgManagersDetectionStale: 0 });
      expect((await check()).detections).toBe(0);
    });

    test("is kept again once it was found on the new machine", async () => {
      updateSystem(id, { ...target(), hostname: "new.local" });
      expect((await check(fakeHost(["apt", "docker"]))).managers).toEqual(["apt", "docker"]);
      markPackageManagerDetectionStale(id);
      expect((await check()).managers).toEqual(["apt", "docker"]);

      // A list the form found on the new machine counts as well.
      updateSystem(id, {
        ...target(), hostname: "newer.local", detectedPkgManagers: ["apt", "docker"],
        detectionRevision: getDetectionRevision(stored(id), null, { ...target(), hostname: "newer.local" }),
      });
      expect(await check()).toEqual({ detections: 0, managers: ["apt", "docker"] });
      markPackageManagerDetectionStale(id);
      expect((await check()).managers).toEqual(["apt", "docker"]);
    });

    test("is not settled by a detection during which the machine changed again", async () => {
      updateSystem(id, { ...target(), hostname: "new.local" });
      const sshManager = fakeHost(["apt", "docker"]);
      const run = (sshManager as any).runCommand;
      (sshManager as any).runCommand = async (conn: unknown, command: string) => {
        if (command.includes("command -v docker ")) persistTrustedHostKey(id, hostKey("new"));
        return run(conn, command);
      };
      expect((await check(sshManager)).managers).toEqual(["apt", "docker"]);
      expect(stored(id)).toMatchObject({ pkgManagersFromOldTarget: 1, pkgManagersDetectionStale: 1 });
      expect(await check()).toEqual({ detections: 1, managers: ["apt"] });
    });

    test("stays unconfirmed when the first detection of the new machine does not finish", async () => {
      updateSystem(id, { ...target(), hostname: "new.local" });
      expect((await check(fakeHost(["apt"], ["docker"]))).managers).toEqual(["apt"]);
      expect(stale(id)).toBe(true);
      expect(await check(fakeHost(["apt", "docker"]))).toEqual({ detections: 1, managers: ["apt", "docker"] });
    });
  });

  test("detects again after the host changed unless the form brings a new detection", () => {
    const credentialId = getDb().insert(credentials).values({
      name: "Ops",
      kind: "usernamePassword",
      payload: JSON.stringify({ username: "ops", password: "encrypted-password" }),
    }).returning({ id: credentials.id }).get().id;
    const connection = (hostname: string) => ({ hostname, port: 22, credentialId, hostKeyVerificationEnabled: false });
    const id = createSystemRecord({
      name: "moved",
      hostname: "debian.local",
      port: 22,
      credentialId,
      hostKeyVerificationEnabled: false,
      detectedPkgManagers: ["apt"],
      detectionRevision: getDetectionRevision(null, null, connection("debian.local")),
    });
    expect(stale(id)).toBe(false);
    const update = (hostname: string, extra: Partial<Parameters<typeof updateSystem>[1]> = {}) =>
      updateSystem(id, { name: "moved", hostname, port: 22, credentialId, hostKeyVerificationEnabled: false, ...extra });

    update("debian.local");
    expect(stale(id)).toBe(false);

    update("fedora.local");
    expect(stale(id)).toBe(true);
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["apt"]);

    const found = (hostname: string, managers: string[]) => ({
      detectedPkgManagers: managers, detectionRevision: getDetectionRevision(stored(id), null, connection(hostname)),
    });
    update("arch.local", found("arch.local", ["pacman"]));
    expect(stale(id)).toBe(false);

    // Pointed elsewhere while a form was open: what that found is not of this machine.
    for (const save of [
      () => update("arch.local", found("debian.local", ["apt"])),
      () => updateSystemPackageManagers(id, found("debian.local", ["apt"])),
      () => updateSystemPackageManagers(id, {
        ...found("arch.local", ["apt"]),
        detectionRevision: getDetectionRevision(stored(id), null, { ...connection("arch.local"), hostKeyVerificationEnabled: true }),
      }),
    ]) {
      update("arch.local", found("arch.local", ["pacman"]));
      expect(stale(id)).toBe(false);
      save();
      expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["pacman"]);
      expect(stale(id)).toBe(true);
    }

    // Asked for explicitly, with a list that is current or without one.
    update("arch.local", found("arch.local", ["pacman"]));
    updateSystemPackageManagers(id, { redetectPkgManagers: true });
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["pacman"]);
    expect(stale(id)).toBe(true);
    update("arch.local", { ...found("arch.local", ["pacman", "flatpak"]), redetectPkgManagers: true });
    expect(JSON.parse(stored(id).detectedPkgManagers!)).toEqual(["pacman", "flatpak"]);
    expect(stale(id)).toBe(true);
  });

  test("saving unchanged settings of an older system does not detect again", async () => {
    const id = createSystem("unchanged");
    getDb().update(systems).set({ autoHideKeptBackUpdates: 1, pkgManagerConfigs: null }).where(eq(systems.id, id)).run();

    // What the dialog sends for it: the older column's setting under APT.
    expect((await json("PUT", `/api/systems/${id}/package-managers`, {
      pkgManagerConfigs: { apt: { autoHideKeptBackUpdates: true } },
    })).status).toBe(200);
    expect(stale(id)).toBe(false);

    // Stored in another key order, the same settings are still the same.
    getDb().update(systems).set({
      pkgManagerConfigs: JSON.stringify({ flatpak: { refreshAppstreamOnCheck: false }, apt: { autoHideKeptBackUpdates: true } }),
    }).where(eq(systems.id, id)).run();
    expect((await json("PUT", `/api/systems/${id}/package-managers`, {
      pkgManagerConfigs: { apt: { autoHideKeptBackUpdates: true }, flatpak: { refreshAppstreamOnCheck: false } },
    })).status).toBe(200);
    expect(stale(id)).toBe(false);

    expect((await json("PUT", `/api/systems/${id}/package-managers`, {
      pkgManagerConfigs: { apt: { autoHideKeptBackUpdates: false } },
    })).status).toBe(200);
    expect(stale(id)).toBe(true);
  });
});
