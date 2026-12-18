import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems, updateHistory } from "../../server/db/schema";
import { initEncryptor, getEncryptor } from "../../server/security";
import { initSSHManager } from "../../server/ssh/connection";
import { getProxmoxBackupGuardCommand, getRebootCommand } from "../../server/ssh/reboot";
import { buildOperationKey, createScript, setSystemOverrides } from "../../server/services/script-service";
import { rebootSystem } from "../../server/services/update-service";
import * as upgradeBatchService from "../../server/services/upgrade-batch-service";
import systemsRoutes from "../../server/routes/systems";

const sshConnectStep = {
  label: "Connect over SSH",
  pkgManager: "system",
  command: "",
  status: "success",
};

describe("rebootSystem", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-reboot-test-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("group reboot refuses systems whose reboot status, visibility, or group changed", async () => {
    const db = getDb();
    const { id } = db.insert(systems).values({
      name: "Debian", hostname: "debian.local", username: "ops", needsReboot: 0,
    }).returning({ id: systems.id }).get();
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const connect = vi.spyOn(manager, "connect");

    expect(await rebootSystem(id, { onlyIfRequired: true, dashboardGroupId: null })).toMatchObject({ success: false, blocked: true });
    db.update(systems).set({ needsReboot: 1, hidden: 1 }).where(eq(systems.id, id)).run();
    expect(await rebootSystem(id, { onlyIfRequired: true, dashboardGroupId: null })).toMatchObject({ success: false, blocked: true });
    db.update(systems).set({ hidden: 0 }).where(eq(systems.id, id)).run();
    expect(await rebootSystem(id, { onlyIfRequired: true, dashboardGroupId: 123 })).toMatchObject({ success: false, blocked: true });
    expect(connect).not.toHaveBeenCalled();
  });

  test("group reboot does not queue behind another operation", async () => {
    const { id } = getDb().insert(systems).values({
      name: "Busy", hostname: "busy.local", username: "ops", needsReboot: 1,
    }).returning({ id: systems.id }).get();
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    let rejectConnection!: (error: Error) => void;
    vi.spyOn(manager, "connect").mockImplementation(() => new Promise((_resolve, reject) => {
      rejectConnection = reject;
    }));
    const ongoing = rebootSystem(id);
    await vi.waitFor(() => expect(rejectConnection).toBeDefined());

    expect(await rebootSystem(id, { onlyIfRequired: true, dashboardGroupId: null }))
      .toMatchObject({ success: false, blocked: true });
    rejectConnection(new Error("test connection ended"));
    await ongoing;
  });

  test("group reboot route validates the group and rejects stale reboot status", async () => {
    const { id } = getDb().insert(systems).values({
      name: "Debian", hostname: "debian.local", username: "ops", needsReboot: 0,
    }).returning({ id: systems.id }).get();
    const app = new Hono().route("/systems", systemsRoutes);
    const post = (body: object) => app.request(`/systems/${id}/reboot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    expect((await post({ onlyIfRequired: true })).status).toBe(400);
    expect((await post({ dashboardGroupId: null })).status).toBe(400);
    expect((await app.request(`/systems/${id}/reboot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    })).status).toBe(400);
    const response = await post({ onlyIfRequired: true, dashboardGroupId: null });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ blocked: true });

    vi.spyOn(upgradeBatchService, "getQueuedOrRunningOperation").mockReturnValue({
      type: "upgrade_all", startedAt: "2026-01-01 00:00:00", phase: "queued",
    });
    const queued = await post({ onlyIfRequired: true, dashboardGroupId: null });
    expect(queued.status).toBe(409);
    expect(await queued.json()).toMatchObject({ error: "An upgrade is queued or running on this system" });
  });

  test("explains rejected SSH logins without sending a command or clearing the reboot warning", async () => {
    const db = getDb();
    const { id } = db.insert(systems).values({
      name: "Debian",
      hostname: "debian.local",
      username: "ops",
      needsReboot: 1,
      isReachable: 1,
    }).returning({ id: systems.id }).get();
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    vi.spyOn(manager, "connect").mockRejectedValue(Object.assign(
      new Error("All configured authentication methods failed"),
      { level: "client-authentication" },
    ));
    const run = vi.spyOn(manager, "runCommand");

    const result = await rebootSystem(id);

    expect(result.success).toBe(false);
    expect(result.message).toContain("SSH authentication failed");
    expect(result.message).toContain("No reboot command was sent");
    expect(result.message).toContain("Test Connection");
    expect(run).not.toHaveBeenCalled();
    expect(db.select().from(systems).get()).toMatchObject({ needsReboot: 1, isReachable: 1 });
    const history = db.select().from(updateHistory).get();
    expect(history).toMatchObject({ status: "failed", error: result.message });
    expect(JSON.parse(history!.steps!)).toMatchObject([
      { ...sshConnectStep, status: "failed", error: result.message },
    ]);
  });

  test("returns failure when reboot command exits non-zero", async () => {
    const db = getDb();
    const encryptor = getEncryptor();
    const inserted = db.insert(systems).values({
      name: "CentOS",
      hostname: "localhost",
      port: 2003,
      authType: "password",
      username: "testuser",
      encryptedPassword: encryptor.encrypt("testpass"),
    }).returning({ id: systems.id }).get();

    const sshManager = initSSHManager(1, 1, 1, encryptor);
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command.includes("/cluster/tasks")) {
        return { stdout: "[]", stderr: "", exitCode: 0 };
      }
      return {
        stdout: "",
        stderr: "Failed to talk to init daemon.\n",
        exitCode: 1,
      };
    };

    const result = await rebootSystem(inserted.id);
    expect(result.success).toBe(false);
    expect(result.message).toContain("Failed to talk to init daemon");

    const system = db.select().from(systems).where(eq(systems.id, inserted.id)).get();
    expect(system?.isReachable).toBe(0);

    const history = db.select()
      .from(updateHistory)
      .where(eq(updateHistory.systemId, inserted.id))
      .all()
      .at(-1);
    expect(JSON.parse(history?.steps || "[]")).toMatchObject([
      sshConnectStep,
      { label: "Pre-reboot safety checks", pkgManager: "system", status: "success" },
      {
        pkgManager: "system",
        status: "failed",
        command: getRebootCommand(),
        error: "Reboot failed: Failed to talk to init daemon.\n",
      },
    ]);
  });

  test("treats an SSH reset during reboot as a sent reboot command", async () => {
    const db = getDb();
    const encryptor = getEncryptor();
    const inserted = db.insert(systems).values({
      name: "Debian",
      hostname: "localhost",
      port: 2004,
      authType: "password",
      username: "testuser",
      encryptedPassword: encryptor.encrypt("testpass"),
    }).returning({ id: systems.id }).get();

    const sshManager = initSSHManager(1, 1, 1, encryptor);
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      if (command.includes("/cluster/tasks")) {
        return { stdout: "[]", stderr: "", exitCode: 0 };
      }
      return {
        stdout: "",
        stderr: "read ECONNRESET",
        exitCode: -1,
      };
    };

    const result = await rebootSystem(inserted.id);
    expect(result).toEqual({ success: true, message: "Reboot command sent" });

    const system = db.select().from(systems).where(eq(systems.id, inserted.id)).get();
    expect(system?.isReachable).toBe(-1);

    const history = db.select()
      .from(updateHistory)
      .where(eq(updateHistory.systemId, inserted.id))
      .all()
      .at(-1);
    expect(history?.status).toBe("success");
    expect(JSON.parse(history?.steps || "[]")).toMatchObject([
      sshConnectStep,
      { label: "Pre-reboot safety checks", pkgManager: "system", status: "success" },
      {
        pkgManager: "system",
        status: "success",
        command: expect.stringContaining("reboot"),
        error: null,
      },
    ]);
  });

  test("uses a Proxmox backup guard compatible with pvesh versions without task filters", () => {
    const command = getProxmoxBackupGuardCommand();

    expect(command).toContain("pvesh get /cluster/tasks --output-format json");
    expect(command).not.toContain("--typefilter");
    expect(command).not.toContain("--statusfilter");
    expect(command).toContain("exists $task->{pid}");
    expect(command).toContain('($task->{status} // "") eq "running"');
  });

  test("blocks reboot when Proxmox backup activity is detected", async () => {
    const db = getDb();
    const encryptor = getEncryptor();
    const inserted = db.insert(systems).values({
      name: "Proxmox",
      hostname: "localhost",
      port: 2006,
      authType: "password",
      username: "testuser",
      encryptedPassword: encryptor.encrypt("testpass"),
    }).returning({ id: systems.id }).get();

    const sshManager = initSSHManager(1, 1, 1, encryptor);
    const commands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      return {
        stdout: 'Reboot blocked: Proxmox backup task is running.\n[{"type":"vzdump","status":"running"}]\n',
        stderr: "",
        exitCode: 1,
      };
    };

    const result = await rebootSystem(inserted.id);

    expect(result).toEqual({
      success: false,
      message: "Reboot blocked: Proxmox backup task is running.",
      blocked: true,
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("/cluster/tasks");

    const system = db.select().from(systems).where(eq(systems.id, inserted.id)).get();
    expect(system?.isReachable).toBe(0);

    const history = db.select()
      .from(updateHistory)
      .where(eq(updateHistory.systemId, inserted.id))
      .all()
      .at(-1);
    expect(history?.status).toBe("failed");
    expect(history?.error).toBe("Reboot blocked: Proxmox backup task is running.");
    expect(JSON.parse(history?.steps || "[]")).toMatchObject([
      sshConnectStep,
      {
        label: "Pre-reboot safety checks",
        pkgManager: "system",
        status: "failed",
        error: "Reboot blocked: Proxmox backup task is running.",
      },
    ]);
  });

  test("runs the configured reboot script command", async () => {
    const db = getDb();
    const encryptor = getEncryptor();
    const inserted = db.insert(systems).values({
      name: "Debian",
      hostname: "localhost",
      port: 2005,
      authType: "password",
      username: "testuser",
      encryptedPassword: encryptor.encrypt("testpass"),
    }).returning({ id: systems.id }).get();
    const script = createScript({
      name: "Custom reboot",
      type: "system",
      operation: "reboot",
      steps: [{ label: "Custom reboot", command: "echo custom-reboot" }],
    });
    setSystemOverrides(inserted.id, {
      [buildOperationKey("reboot")]: script.id,
    });

    const sshManager = initSSHManager(1, 1, 1, encryptor);
    const commands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      return { stdout: "ok", stderr: "", exitCode: 0 };
    };

    const result = await rebootSystem(inserted.id);

    expect(result).toEqual({ success: true, message: "Reboot command sent" });
    expect(commands).toEqual(["echo custom-reboot"]);
  });

  test("stops multi-step reboot scripts before later steps when an earlier step fails", async () => {
    const db = getDb();
    const encryptor = getEncryptor();
    const inserted = db.insert(systems).values({
      name: "Debian",
      hostname: "localhost",
      port: 2007,
      authType: "password",
      username: "testuser",
      encryptedPassword: encryptor.encrypt("testpass"),
    }).returning({ id: systems.id }).get();
    const script = createScript({
      name: "Guarded reboot",
      type: "system",
      operation: "reboot",
      steps: [
        { label: "Local preflight", command: "echo custom-preflight" },
        { label: "Custom reboot", command: "echo custom-reboot" },
      ],
    });
    setSystemOverrides(inserted.id, {
      [buildOperationKey("reboot")]: script.id,
    });

    const sshManager = initSSHManager(1, 1, 1, encryptor);
    const commands: string[] = [];
    (sshManager as any).connect = async () => ({});
    (sshManager as any).disconnect = () => {};
    (sshManager as any).runCommand = async (_conn: unknown, command: string) => {
      commands.push(command);
      if (command.includes("/cluster/tasks")) {
        return { stdout: "[]", stderr: "", exitCode: 0 };
      }
      if (command === "echo custom-preflight") {
        return { stdout: "", stderr: "preflight failed", exitCode: 2 };
      }
      return { stdout: "should not run", stderr: "", exitCode: 0 };
    };

    const result = await rebootSystem(inserted.id);

    expect(result).toEqual({ success: false, message: "Reboot failed: preflight failed", blocked: false });
    expect(commands).toEqual(["echo custom-preflight"]);
  });
});
