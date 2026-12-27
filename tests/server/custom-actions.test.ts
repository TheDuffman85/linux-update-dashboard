import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { credentials, schedules, systemScriptOverrides, systems, updateHistory } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { EXIT_CANCELLED, initSSHManager } from "../../server/ssh/connection";
import updatesRoutes from "../../server/routes/updates";
import { clearActiveOperation, setActiveOperation } from "../../server/services/active-operation-store";
import { buildCommandReference } from "../../server/services/command-reference";
import * as scheduleService from "../../server/services/schedule-service";
import { schedulerTesting } from "../../server/services/scheduler";
import {
  NO_UPGRADE_SCRIPT,
  buildCustomActionKey,
  createScript,
  deleteScript,
  getScriptById,
  getSystemOverrides,
  listScriptUsages,
  listSystemCustomActions,
  removeSystemOverridesForPackageManagers,
  replaceSystemOverrides,
  resolveScript,
  setSystemOverrides,
  updateScript,
} from "../../server/services/script-service";
import { createSystem } from "../../server/services/system-service";
import * as updateService from "../../server/services/update-service";

type PersistentResult = { stdout: string; stderr: string; exitCode: number };

describe("custom actions", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-custom-actions-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function insertSystem(name: string): number {
    return getDb().insert(systems).values({
      name,
      hostname: `${name.toLowerCase()}.local`,
      port: 22,
      authType: "password",
      username: "root",
    }).returning({ id: systems.id }).get().id;
  }

  function createAction(name: string, options: { isDefault?: boolean; commands?: string[] } = {}): string {
    const commands = options.commands ?? ["docker compose up -d --force-recreate"];
    return createScript({
      name,
      description: `${name} description`,
      type: "system",
      operation: "custom_action",
      pkgManager: null,
      isDefault: options.isDefault ?? false,
      steps: commands.map((command, index) => ({ label: `Step ${index + 1}`, command })),
    }).id;
  }

  function assign(systemId: number, scriptId: string, value: string = scriptId): void {
    setSystemOverrides(systemId, { [buildCustomActionKey(scriptId)!]: value });
  }

  const names = (systemId: number) => listSystemCustomActions(systemId).map((script) => script.name);

  describe("availability", () => {
    test("offers an action only on systems it is assigned to", () => {
      const alpha = insertSystem("Alpha");
      const bravo = insertSystem("Bravo");
      const recreate = createAction("Recreate Nextcloud");
      createAction("Prune images");

      assign(alpha, recreate);

      expect(names(alpha)).toEqual(["Recreate Nextcloud"]);
      expect(names(bravo)).toEqual([]);
      expect(listScriptUsages(recreate)).toEqual([
        { systemId: alpha, systemName: "Alpha", operationKey: `system/custom_action/${recreate.split(":")[1]}` },
      ]);
      // A system can have many actions, so none is ever resolved by operation.
      expect(resolveScript(alpha, "custom_action")).toBeNull();
    });

    test("offers several actions on every system, except where a system opts out", () => {
      const alpha = insertSystem("Alpha");
      const bravo = insertSystem("Bravo");
      const recreate = createAction("Recreate Nextcloud", { isDefault: true });
      const prune = createAction("Prune images", { isDefault: true });

      // Unlike other defaults, one action on every system does not clear another.
      expect(getScriptById(recreate)?.isDefault).toBe(true);
      expect(getScriptById(prune)?.isDefault).toBe(true);

      assign(bravo, prune, NO_UPGRADE_SCRIPT);

      expect(names(alpha)).toEqual(["Prune images", "Recreate Nextcloud"]);
      expect(names(bravo)).toEqual(["Recreate Nextcloud"]);
      expect(listScriptUsages(prune).map((usage) => usage.systemName)).toEqual(["Alpha"]);
      expect(listScriptUsages(recreate).map((usage) => usage.systemName)).toEqual(["Alpha", "Bravo"]);
    });

    test("keeps action assignments when the system form replaces all overrides", () => {
      const alpha = insertSystem("Alpha");
      const recreate = createAction("Recreate Nextcloud");
      const key = buildCustomActionKey(recreate)!;

      replaceSystemOverrides(alpha, { [key]: recreate, "system/reboot": "builtin:system:reboot" });

      expect(getSystemOverrides(alpha)).toEqual({ [key]: recreate, "system/reboot": "builtin:system:reboot" });
      expect(names(alpha)).toEqual(["Recreate Nextcloud"]);
    });

    test("rejects assignments that do not match the action key", () => {
      const alpha = insertSystem("Alpha");
      const recreate = createAction("Recreate Nextcloud");
      const prune = createAction("Prune images");
      const postUpgrade = createScript({
        name: "Post",
        type: "system",
        operation: "post_upgrade",
        pkgManager: null,
        steps: [{ label: "Run", command: "true" }],
      }).id;

      expect(() => setSystemOverrides(alpha, { "system/custom_action": recreate })).toThrow(/system\/custom_action\/<id>/);
      expect(() => setSystemOverrides(alpha, { [buildCustomActionKey(recreate)!]: prune })).toThrow(/not compatible/);
      expect(() => setSystemOverrides(alpha, { [buildCustomActionKey(postUpgrade)!]: postUpgrade })).toThrow(/not compatible/);
      expect(() => setSystemOverrides(alpha, { "system/custom_action/abc": recreate })).toThrow(/Invalid operation key/);
      expect(getSystemOverrides(alpha)).toEqual({});
    });

    test("are not dropped with package managers that only look like the start of their key", () => {
      const alpha = insertSystem("Alpha");
      assign(alpha, createAction("Recreate Nextcloud"));
      const before = getSystemOverrides(alpha);
      expect(Object.keys(before)).toHaveLength(1);
      removeSystemOverridesForPackageManagers(alpha, ["system/custom_action", "system", ""]);
      expect(getSystemOverrides(alpha)).toEqual(before);
    });

    test("blocks deleting an action that systems offer and removes opt-outs once it is deleted", () => {
      const alpha = insertSystem("Alpha");
      const bravo = insertSystem("Bravo");
      const recreate = createAction("Recreate Nextcloud", { isDefault: true });
      assign(bravo, recreate, NO_UPGRADE_SCRIPT);

      expect(() => deleteScript(recreate)).toThrow(/assigned to one or more systems/);

      updateScript(recreate, { isDefault: false });
      deleteScript(recreate);

      expect(getScriptById(recreate)).toBeNull();
      expect(getDb().select().from(systemScriptOverrides).all()).toEqual([]);
      expect(names(alpha)).toEqual([]);
    });
  });

  describe("schedules", () => {
    test("accept only existing custom action scripts", () => {
      const recreate = createAction("Recreate Nextcloud");
      const reboot = createScript({
        name: "Reboot copy",
        type: "system",
        operation: "reboot",
        pkgManager: null,
        steps: [{ label: "Reboot", command: "reboot" }],
      }).id;

      expect(scheduleService.validateScheduleConfig("custom_action", { cron: "0 3 * * *" })).toMatch(/scriptId/);
      expect(scheduleService.validateScheduleConfig("custom_action", { cron: "0 3 * * *", scriptId: "custom:999" })).toMatch(/custom action script/);
      expect(scheduleService.validateScheduleConfig("custom_action", { cron: "0 3 * * *", scriptId: reboot })).toMatch(/custom action script/);
      expect(scheduleService.validateScheduleConfig("custom_action", { cron: "0 3 * * *", scriptId: recreate })).toBeNull();
    });

    test("keep the action they run from being deleted or changed to another operation", () => {
      const recreate = createAction("Recreate Nextcloud");
      scheduleService.createSchedule({
        name: "Nightly recreate",
        type: "custom_action",
        systemIds: null,
        config: { cron: "0 3 * * *", scriptId: recreate },
      });

      expect(() => deleteScript(recreate)).toThrow(/run by schedule Nightly recreate/);
      expect(() => updateScript(recreate, { operation: "post_upgrade" })).toThrow(/schedule runs it/);
      expect(() => updateScript(recreate, { name: "Recreate the stack" })).not.toThrow();
    });

    test("drop per-system opt-outs once a script is no longer a custom action", () => {
      const alpha = insertSystem("Alpha");
      const recreate = createAction("Recreate Nextcloud");
      assign(alpha, recreate, NO_UPGRADE_SCRIPT);

      updateScript(recreate, { operation: "post_upgrade" });

      expect(getSystemOverrides(alpha)).toEqual({});
    });

    test("fail without running anything when their configuration cannot be read", async () => {
      const alpha = insertSystem("Alpha");
      const recreate = createAction("Recreate Nextcloud", { isDefault: true });
      const runCustomAction = vi.spyOn(updateService, "runCustomAction").mockResolvedValue({ success: true, output: "done" });
      const id = scheduleService.createSchedule({
        name: "Nightly recreate", type: "custom_action", systemIds: [alpha], config: { cron: "0 3 * * *", scriptId: recreate },
      });
      getDb().update(schedules).set({ config: `{"cron":"0 3 * * *","scriptId":"${recreate}"` }).where(eq(schedules.id, id)).run();

      await schedulerTesting.runCustomActionSchedule(scheduleService.getSchedule(id)!);
      expect(runCustomAction).not.toHaveBeenCalled();
      expect(scheduleService.getSchedule(id)).toMatchObject({
        lastRunStatus: "failed",
        lastRunMessage: "No action run: the stored configuration cannot be read. Edit the schedule to correct it",
      });
    });

    test("run the action on targeted systems that offer it and skip the others", async () => {
      const alpha = insertSystem("Alpha");
      const bravo = insertSystem("Bravo");
      const recreate = createAction("Recreate Nextcloud");
      assign(alpha, recreate);
      const runCustomAction = vi
        .spyOn(updateService, "runCustomAction")
        .mockResolvedValue({ success: true, output: "done" });
      const id = scheduleService.createSchedule({
        name: "Nightly recreate",
        type: "custom_action",
        systemIds: [alpha, bravo],
        config: { cron: "0 3 * * *", scriptId: recreate },
      });

      await schedulerTesting.runCustomActionSchedule(scheduleService.getSchedule(id)!);

      expect(runCustomAction.mock.calls).toEqual([[alpha, recreate, "schedule"]]);
      const row = getDb().select().from(schedules).where(eq(schedules.id, id)).get();
      expect(row?.lastRunStatus).toBe("success");
      expect(row?.lastRunMessage).toBe("Ran Recreate Nextcloud on 1 system, skipped 1 without the action");
    });

    test("report failed runs", async () => {
      insertSystem("Alpha");
      insertSystem("Bravo");
      const recreate = createAction("Recreate Nextcloud", { isDefault: true });
      vi.spyOn(updateService, "runCustomAction")
        .mockResolvedValueOnce({ success: true, output: "done" })
        .mockResolvedValueOnce({ success: false, output: "exit 1" });
      const id = scheduleService.createSchedule({
        name: "Nightly recreate",
        type: "custom_action",
        systemIds: null,
        config: { cron: "0 3 * * *", scriptId: recreate },
      });

      await schedulerTesting.runCustomActionSchedule(scheduleService.getSchedule(id)!);

      const row = getDb().select().from(schedules).where(eq(schedules.id, id)).get();
      expect(row?.lastRunStatus).toBe("warning");
      expect(row?.lastRunMessage).toBe("Ran Recreate Nextcloud on 1 system, 1 failed");
    });
  });

  describe("running", () => {
    let commands: string[];
    let respond: ((command: string, signal: AbortSignal | null) => PersistentResult | Promise<PersistentResult>) | undefined;

    function installSsh(): void {
      commands = [];
      respond = undefined;
      const sshManager = initSSHManager(5, 1, 1, getEncryptor()) as any;
      sshManager.connect = async () => ({});
      sshManager.disconnect = () => {};
      sshManager.runPersistentCommand = async (
        _conn: unknown,
        command: string,
        _timeout: number,
        _sudoPassword: string | undefined,
        _onData: unknown,
        options?: { signal?: AbortSignal | null },
      ) => {
        commands.push(command);
        return respond ? respond(command, options?.signal ?? null) : { stdout: "ok\n", stderr: "", exitCode: 0 };
      };
    }

    function seedReachableSystem(): number {
      const db = getDb();
      const credentialId = db.insert(credentials).values({
        name: "Test password",
        kind: "usernamePassword",
        payload: JSON.stringify({ username: "testuser", password: getEncryptor().encrypt("testpass") }),
      }).returning({ id: credentials.id }).get().id;
      return createSystem({
        name: "Docker host",
        hostname: "127.0.0.1",
        port: 2299,
        credentialId,
        hostKeyVerificationEnabled: false,
      });
    }

    function history(systemId: number) {
      return getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all();
    }

    test("runs each step as its own command and records the action by name", async () => {
      installSsh();
      const systemId = seedReachableSystem();
      const recreate = createAction("Recreate Nextcloud", {
        commands: ["cd /opt/nextcloud", "docker compose up -d --force-recreate"],
      });
      assign(systemId, recreate);

      const result = await updateService.runCustomAction(systemId, recreate);

      expect(result).toMatchObject({ success: true });
      expect(commands).toHaveLength(2);
      expect(commands[0]).toContain("LUDASH_TRIGGER=manual;");
      expect(commands[1]).toContain("docker compose up -d --force-recreate");
      const [row] = history(systemId);
      expect(row).toMatchObject({ action: "custom_action", status: "success", packages: JSON.stringify(["Recreate Nextcloud"]) });
      expect(JSON.parse(row.steps ?? "[]").map((step: { label: string }) => step.label)).toEqual([
        "Recreate Nextcloud: Step 1",
        "Recreate Nextcloud: Step 2",
      ]);
      expect(updateService.getActiveOperation(systemId)).toBeNull();
    });

    test("stops at the first failed step", async () => {
      installSsh();
      const systemId = seedReachableSystem();
      const recreate = createAction("Recreate Nextcloud", { commands: ["false", "echo never"], isDefault: true });
      respond = () => ({ stdout: "", stderr: "boom", exitCode: 3 });

      const result = await updateService.runCustomAction(systemId, recreate, "schedule");

      expect(result.success).toBe(false);
      expect(result.output).toContain('Recreate Nextcloud failed at "Step 1" with exit code 3');
      expect(commands).toHaveLength(1);
      expect(commands[0]).toContain("LUDASH_TRIGGER=schedule;");
      expect(history(systemId)[0]).toMatchObject({ action: "custom_action", status: "failed" });
    });

    test("can be cancelled while a step runs", async () => {
      installSsh();
      const systemId = seedReachableSystem();
      const recreate = createAction("Recreate Nextcloud", { commands: ["sleep 600", "echo never"], isDefault: true });
      let started!: () => void;
      const stepStarted = new Promise<void>((resolve) => { started = resolve; });
      respond = (_command, signal) => new Promise((resolve) => {
        started();
        signal?.addEventListener("abort", () => {
          resolve({ stdout: "", stderr: "Operation cancelled", exitCode: EXIT_CANCELLED });
        }, { once: true });
      });

      const running = updateService.runCustomAction(systemId, recreate);
      await stepStarted;
      expect(updateService.getActiveOperation(systemId)).toMatchObject({
        type: "custom_action",
        scriptId: recreate,
        packageNames: ["Recreate Nextcloud"],
      });
      expect(updateService.cancelActiveOperation(systemId)).toBe(true);

      expect(await running).toMatchObject({ success: false, cancelled: true });
      expect(commands).toHaveLength(1);
      expect(history(systemId)[0]).toMatchObject({ action: "custom_action", status: "cancelled" });
    });

    test("does not run an action the system does not offer", async () => {
      installSsh();
      const systemId = seedReachableSystem();
      const recreate = createAction("Recreate Nextcloud");

      const result = await updateService.runCustomAction(systemId, recreate);

      expect(result).toEqual({ success: false, output: "This custom action is not available on this system" });
      expect(commands).toEqual([]);
      expect(history(systemId)).toEqual([]);
    });

    test("lists the steps of offered actions in the sudoers reference", () => {
      const systemId = insertSystem("Alpha");
      const recreate = createAction("Recreate Nextcloud", { commands: ["{{sudo:docker compose up -d}}"] });
      createAction("Not offered", { commands: ["{{sudo:docker system prune -f}}"] });
      assign(systemId, recreate);

      const entries = buildCommandReference({
        id: systemId,
        pkgManager: null,
        detectedPkgManagers: null,
        disabledPkgManagers: null,
      }).exact.filter((entry) => entry.category === "custom_action");

      expect(entries.map((entry) => entry.label)).toEqual(["Recreate Nextcloud: Step 1"]);
      expect(entries[0].command).toContain("docker compose up -d");
    });
  });

  describe("run route", () => {
    function app(): Hono {
      const instance = new Hono();
      instance.route("/api", updatesRoutes);
      return instance;
    }

    test("starts only actions the system offers and refuses while busy", async () => {
      const alpha = insertSystem("Alpha");
      const recreate = createAction("Recreate Nextcloud");
      const actionId = recreate.split(":")[1];
      const runCustomAction = vi
        .spyOn(updateService, "runCustomAction")
        .mockResolvedValue({ success: true, warning: true, output: "done" });

      expect((await app().request(`/api/systems/${alpha}/custom-actions/${actionId}/run`, { method: "POST" })).status).toBe(404);
      expect((await app().request(`/api/systems/${alpha}/custom-actions/x/run`, { method: "POST" })).status).toBe(400);

      assign(alpha, recreate);
      setActiveOperation(alpha, { type: "check", startedAt: "2026-01-01 00:00:00" });
      expect((await app().request(`/api/systems/${alpha}/custom-actions/${actionId}/run`, { method: "POST" })).status).toBe(409);
      clearActiveOperation(alpha);

      const routes = app();
      const started = await routes.request(`/api/systems/${alpha}/custom-actions/${actionId}/run`, { method: "POST" });
      expect(started.status).toBe(200);
      const { jobId } = await started.json();
      await vi.waitFor(async () => {
        const job = await (await routes.request(`/api/jobs/${jobId}`)).json();
        expect(job).toEqual({ status: "done", result: { status: "warning", output: "done" } });
      });
      expect(runCustomAction).toHaveBeenCalledWith(alpha, recreate);
    });
  });
});
