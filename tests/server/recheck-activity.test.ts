/**
 * What a check runs to prepare (system info, the service restart scans, and
 * package-manager detection) is recorded in its activity entry. For the silent
 * check that follows an operation, it goes into that operation's entry.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { and, eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems, updateHistory } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { EXIT_FILES_GONE, EXIT_MONITORING_LOST, getSSHManager } from "../../server/ssh/connection";
import { SYSTEM_INFO_CMD } from "../../server/ssh/system-info";
import * as outputStream from "../../server/services/output-stream";
import { deriveLiveActivitySteps } from "../../client/lib/activity-steps";
import { forgetSystemSecrets } from "../../server/services/secret-registry";
import {
  applyAutoremove,
  applyUpgradeAll,
  applyUpgradePackages,
  cancelActiveOperation,
  checkUpdates,
  solvePackageManagerIssue,
} from "../../server/services/update-service";
import { upsertPackageManagerIssue } from "../../server/services/package-manager-issue-service";
import {
  HEALTHY_APK_SIMULATION,
  PERSISTENT_INFO,
  SYSTEM_INFO_OUTPUT,
  apkCheckReplies,
  cacheUpdate,
  insertSystem,
  installSsh,
  resetSystemCounter,
  type Harness,
} from "../helpers/script-harness";

const SCAN = "Find services that need a restart";
const SYSTEM_INFO = "Collect system information";
const SCAN_OUTPUT = [
  "===RESTART_SERVICES===",
  "INIT=openrc",
  "STATUS=ok",
  "SERVICE\tnginx\t812\tnginx\t/usr/lib/libssl.so.3",
  "",
].join("\n");

function withScan(run: Harness["run"]): Harness["run"] {
  return (command) => command.includes("===RESTART_SERVICES===") ? { stdout: SCAN_OUTPUT } : run(command);
}

/** Collects what the live activity view receives. */
function watchLive(systemId: number): outputStream.WsMessage[] {
  const messages: outputStream.WsMessage[] = [];
  outputStream.subscribe(systemId, {
    send: (json: string) => {
      const message = JSON.parse(json) as outputStream.WsMessage;
      if (message.type === "reset") messages.length = 0;
      else messages.push(message);
    },
  } as never);
  return messages;
}

function enableDetection(systemId: number): void {
  getDb().update(systems).set({ serviceRestartEnabled: 1 }).where(eq(systems.id, systemId)).run();
}

type StoredStep = Record<string, unknown> & { label: string | null };

function entries(systemId: number, action: string): Array<{ status: string; steps: StoredStep[] }> {
  return getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all()
    .filter((entry) => entry.action === action)
    .map((entry) => ({ status: entry.status, steps: JSON.parse(entry.steps || "[]") }));
}

function labels(systemId: number, action: string): Array<Array<string | null>> {
  return entries(systemId, action).map((entry) => entry.steps.map((step) => step.label));
}

describe("check preparation in activity", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-recheck-activity-"));
    resetSystemCounter();
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    // Remembered passwords outlive the database of a test, and ids start over.
    forgetSystemSecrets();
    vi.useRealTimers();
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("checks", () => {
    test("cancelling detection stops the running command and skips all manager writes", async () => {
      const harness = installSsh();
      const systemId = insertSystem("apk", []);
      getDb().update(systems).set({ pkgManager: null }).where(eq(systems.id, systemId)).run();
      const live = watchLive(systemId);
      const run = vi.spyOn(getSSHManager(), "runCommand");
      harness.run = () => {
        cancelActiveOperation(systemId);
        return { stdout: "found\n" };
      };

      await expect(checkUpdates(systemId)).rejects.toThrow("Operation cancelled");

      expect(run).toHaveBeenCalledTimes(2); // System info, then the first detection.
      expect(run.mock.calls[1][5]?.aborted).toBe(true);
      expect(getDb().select().from(systems).where(eq(systems.id, systemId)).get()).toMatchObject({
        pkgManager: null, detectedPkgManagers: "[]",
      });
      expect(entries(systemId, "check")[0].steps.at(-1)).toMatchObject({ label: "Detect APT", status: "cancelled" });
      expect(deriveLiveActivitySteps(live).at(-1)).toMatchObject({
        label: "Detect APT", status: "cancelled", error: "Operation cancelled",
      });
    });

    test("reports a cancelled service scan just once in live activity", async () => {
      const harness = installSsh();
      const systemId = insertSystem("apk");
      enableDetection(systemId);
      const live = watchLive(systemId);
      harness.run = () => {
        cancelActiveOperation(systemId);
        return { stdout: SCAN_OUTPUT };
      };

      await expect(checkUpdates(systemId)).rejects.toThrow("Operation cancelled");

      expect(live.filter((message) => message.type === "warning")).toEqual([
        { type: "warning", message: "Operation cancelled" },
      ]);
      expect(deriveLiveActivitySteps(live).at(-1)).toMatchObject({
        label: SCAN, status: "cancelled", error: "Operation cancelled",
      });
    });

    test("record detection for each package manager when it runs", async () => {
      const harness = installSsh();
      const apk = apkCheckReplies(HEALTHY_APK_SIMULATION);
      harness.run = (command) => command.includes("the APK command exists") ? { stdout: "found\n" } : apk(command);
      const systemId = insertSystem("apk", []);
      getDb().update(systems).set({ pkgManager: null }).where(eq(systems.id, systemId)).run();

      await checkUpdates(systemId);

      const [entry] = entries(systemId, "check");
      expect(entry.steps[0]).toMatchObject({ label: SYSTEM_INFO, pkgManager: "system", status: "success" });
      const detections = entry.steps.filter((step) => step.label?.startsWith("Detect "));
      expect(detections.find((step) => step.pkgManager === "apk")).toMatchObject({
        label: "Detect APK",
        status: "success",
        output: "Found",
      });
      expect(detections.find((step) => step.pkgManager === "apt")).toMatchObject({
        label: "Detect APT",
        status: "success",
        output: "Not found",
      });
      // The check itself follows detection.
      expect(entry.steps.at(-1)?.pkgManager).toBe("apk");
    });

    test("reports denied Docker access in live and saved activity while checking other managers", async () => {
      const harness = installSsh();
      const apk = apkCheckReplies(HEALTHY_APK_SIMULATION);
      harness.run = (command) => {
        if (command.includes("command -v apk ")) return { stdout: "found\n" };
        if (command.includes("command -v docker ")) {
          return { exitCode: 1, stderr: "permission denied\nLUDASH_ENGINE_PROBE_FAILED\n" };
        }
        return apk(command);
      };
      const systemId = insertSystem("apk", []);
      const live = watchLive(systemId);
      await checkUpdates(systemId);

      const [entry] = entries(systemId, "check");
      expect(entry.status).toBe("warning");
      expect(entry.steps.at(-1)?.pkgManager).toBe("apk");
      for (const steps of [entry.steps, deriveLiveActivitySteps(live)]) {
        expect(steps.find(step => step.label === "Detect Docker")).toMatchObject({
          status: "warning", error: expect.stringContaining("docker group"),
        });
      }
    });

    test("keep a known container engine while its daemon is down", async () => {
      const harness = installSsh();
      const apk = apkCheckReplies(HEALTHY_APK_SIMULATION);
      harness.run = (command) => {
        if (command.includes("command -v apk ")) return { stdout: "found\n" };
        if (command.includes("command -v docker ") || command.includes("command -v podman ")) {
          return { exitCode: 1, stderr: "Cannot connect to the daemon\nLUDASH_ENGINE_PROBE_FAILED\n" };
        }
        if (command.includes("docker")) return { exitCode: 1, stderr: "Cannot connect to the daemon\n" };
        return apk(command);
      };
      const systemId = insertSystem("apk", ["apk", "docker"]);
      getDb().update(systems).set({ pkgManagersDetectionStale: 1 }).where(eq(systems.id, systemId)).run();

      await checkUpdates(systemId);

      // Podman fails the same way but was never detected, so it is not added.
      const row = getDb().select().from(systems).where(eq(systems.id, systemId)).get()!;
      expect(JSON.parse(row.detectedPkgManagers!)).toEqual(["apk", "docker"]);
      expect(row.pkgManagersDetectionStale).toBe(0);
      const [entry] = entries(systemId, "check");
      expect(entry.steps.find((step) => step.label === "Detect Docker")).toMatchObject({
        status: "warning", error: expect.stringContaining("so it is kept"),
      });
      expect(entry.steps.find((step) => step.label === "Detect Podman")?.error).not.toContain("so it is kept");
      expect(entry.steps.some((step) => step.pkgManager === "apk" && !step.label?.startsWith("Detect "))).toBe(true);
    });

    test("drop a known container engine whose CLI is gone", async () => {
      const harness = installSsh();
      const apk = apkCheckReplies(HEALTHY_APK_SIMULATION);
      harness.run = (command) => {
        if (command.includes("command -v apk ")) return { stdout: "found\n" };
        if (command.includes("command -v docker ")) return { exitCode: 1 };
        return apk(command);
      };
      const systemId = insertSystem("apk", ["apk", "docker"]);
      getDb().update(systems).set({ pkgManagersDetectionStale: 1 }).where(eq(systems.id, systemId)).run();

      await checkUpdates(systemId);

      const row = getDb().select().from(systems).where(eq(systems.id, systemId)).get()!;
      expect(JSON.parse(row.detectedPkgManagers!)).toEqual(["apk"]);
    });

    test("do not repeat detection while the managers are known", async () => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      const systemId = insertSystem("apk");

      await checkUpdates(systemId);

      expect(labels(systemId, "check")[0].some((label) => label?.startsWith("Detect "))).toBe(false);
    });

    test("record system info output without its section as a failed step and keep the details", async () => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      const systemId = insertSystem("apk");
      const sshManager = getSSHManager() as any;
      const runCommand = sshManager.runCommand;
      sshManager.runCommand = async (conn: unknown, command: string, ...rest: unknown[]) => command === SYSTEM_INFO_CMD
        ? { stdout: "", stderr: "sh: cat: not found\n", exitCode: 127 }
        : runCommand(conn, command, ...rest);

      await checkUpdates(systemId);

      expect(entries(systemId, "check")[0].steps[0]).toMatchObject({
        label: SYSTEM_INFO,
        status: "failed",
        output: "sh: cat: not found",
        error: expect.stringContaining("===OS==="),
      });
    });

    test("show a failed system info step as failed live, as stored", async () => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      const systemId = insertSystem("apk");
      const sshManager = getSSHManager() as any;
      const runCommand = sshManager.runCommand;
      sshManager.runCommand = async (conn: unknown, command: string, ...rest: unknown[]) => command === SYSTEM_INFO_CMD
        ? { stdout: "", stderr: "sh: cat: not found\n", exitCode: 127 }
        : runCommand(conn, command, ...rest);
      const live = watchLive(systemId);

      await checkUpdates(systemId);

      const liveStep = deriveLiveActivitySteps(live).find((step) => step.label === SYSTEM_INFO);
      expect(liveStep).toMatchObject({ status: "failed", error: expect.stringContaining("===OS===") });
      expect(entries(systemId, "check")[0].steps[0]).toMatchObject({ label: SYSTEM_INFO, status: "failed" });
    });

    test("record a check that found no active package manager and end it live", async () => {
      installSsh();
      const systemId = insertSystem("apk", []);
      getDb().update(systems).set({ pkgManager: null }).where(eq(systems.id, systemId)).run();
      const live = watchLive(systemId);

      await checkUpdates(systemId);

      const [entry] = entries(systemId, "check");
      expect(entry.status).toBe("success");
      expect(entry.steps[0]).toMatchObject({ label: SYSTEM_INFO, status: "success" });
      expect(entry.steps.some((step) => step.label?.startsWith("Detect "))).toBe(true);
      expect(live.at(-1)).toMatchObject({ type: "done", success: true });
    });

    test.each([
      ["with", "apk"],
      ["without", null],
    ] as const)("report a failed service scan as a warning %s an active package manager", async (_, pkgManager) => {
      const harness = installSsh();
      const apk = apkCheckReplies(HEALTHY_APK_SIMULATION);
      harness.run = (command) => command.includes("===RESTART_SERVICES===")
        ? { stdout: "", stderr: "scan broke", exitCode: 2 }
        : apk(command);
      const systemId = insertSystem("apk", pkgManager ? undefined : []);
      if (!pkgManager) getDb().update(systems).set({ pkgManager: null }).where(eq(systems.id, systemId)).run();
      enableDetection(systemId);
      outputStream.removeStream(systemId);
      const live = watchLive(systemId);

      await checkUpdates(systemId);

      const [entry] = entries(systemId, "check");
      expect(entry.steps.find((step) => step.label === SCAN)).toMatchObject({ status: "failed" });
      expect(entry.status).toBe("warning");
      expect(live.at(-1)).toMatchObject({ type: "done", success: true, warning: true });
    });

    test("keep the system info step when it could not run and the check failed", async () => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      const systemId = insertSystem("apk");
      const sshManager = getSSHManager() as any;
      sshManager.runCommand = async () => {
        throw new Error("SSH connection closed");
      };

      await checkUpdates(systemId);

      expect(entries(systemId, "check")).toEqual([{
        status: "failed",
        steps: [expect.objectContaining({
          label: SYSTEM_INFO,
          status: "failed",
          error: "The step could not run: SSH connection closed",
        })],
      }]);
    });
  });

  describe("sudo password masking", () => {
    function setSudoPassword(systemId: number, password: string): void {
      getDb().update(systems).set({ encryptedSudoPassword: getEncryptor().encrypt(password) })
        .where(eq(systems.id, systemId)).run();
    }

    test("parsers read the raw output while history masks it", async () => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      const systemId = insertSystem("apk");
      // A password that the output happens to contain, and one no longer than a word.
      setSudoPassword(systemId, "Alpine");

      await checkUpdates(systemId);

      // Parsing saw "Alpine Linux": the masking is only for what people read.
      expect(getDb().select().from(systems).where(eq(systems.id, systemId)).get()?.osName).toContain("Alpine Linux");
      const [entry] = entries(systemId, "check");
      expect(entry.steps[0]).toMatchObject({ label: SYSTEM_INFO, output: expect.stringContaining("*** Linux") });
      expect(JSON.stringify(entry.steps)).not.toContain("Alpine");
    });

    test("a password that matches a secret pattern's keyword does not stop that pattern", async () => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      const systemId = insertSystem("apk");
      setSudoPassword(systemId, "password");
      const sshManager = getSSHManager() as any;
      const runCommand = sshManager.runCommand;
      sshManager.runCommand = async (conn: unknown, command: string, ...rest: unknown[]) => command === SYSTEM_INFO_CMD
        ? { stdout: "", stderr: "export password=hunter22\n", exitCode: 127 }
        : runCommand(conn, command, ...rest);
      outputStream.removeStream(systemId);
      const live = watchLive(systemId);

      await checkUpdates(systemId);
      // After the check, which resets the stream.
      outputStream.publish(systemId, { type: "output", data: "password=hunter22\n", stream: "stdout" });

      const stored = JSON.stringify(entries(systemId, "check"));
      expect(stored).toContain("***=***");
      expect(stored).not.toContain("hunter22");
      expect(JSON.stringify(live)).toContain("***=***");
      expect(JSON.stringify(live)).not.toContain("hunter22");
    });

    test("a password with a space is masked whole where a secret pattern would cut it", async () => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      const systemId = insertSystem("apk");
      setSudoPassword(systemId, "opal quartz");
      const leak = 'PASSWORD="opal quartz" PASSWORD=opal quartz https://admin:opal quartz@host\n';
      const sshManager = getSSHManager() as any;
      const runCommand = sshManager.runCommand;
      sshManager.runCommand = async (conn: unknown, command: string, ...rest: unknown[]) => command === SYSTEM_INFO_CMD
        ? { stdout: "", stderr: leak, exitCode: 127 }
        : runCommand(conn, command, ...rest);
      outputStream.removeStream(systemId);
      const live = watchLive(systemId);

      await checkUpdates(systemId);
      // After the check, which resets the stream.
      outputStream.publish(systemId, { type: "output", data: leak, stream: "stdout" });

      const stored = JSON.stringify(entries(systemId, "check"));
      expect(stored).toContain("PASSWORD=*** PASSWORD=***");
      for (const shown of [stored, JSON.stringify(live)]) {
        expect(shown).not.toContain("opal");
        expect(shown).not.toContain("quartz");
      }
    });

    test("cleans scan output and timeout errors before trimming surrounding whitespace", async () => {
      const harness = installSsh();
      const systemId = insertSystem("apk");
      enableDetection(systemId);
      const password = "  padded-fixture  ";
      setSudoPassword(systemId, password);
      const apk = apkCheckReplies(HEALTHY_APK_SIMULATION);
      harness.run = (command) => command.includes("===RESTART_SERVICES===")
        ? { stdout: password, stderr: password, exitCode: -1 }
        : apk(command);
      const live = watchLive(systemId);

      await checkUpdates(systemId);

      const step = entries(systemId, "check")[0].steps[0];
      expect(step).toMatchObject({ output: "***\n***", error: expect.stringContaining("***") });
      expect(JSON.stringify([step, live])).not.toContain("padded-fixture");
    });

    test.each(["stdout", "stderr"] as const)("masks interleaved chunks of %s in both history fields", async (stream) => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      const systemId = insertSystem("apk");
      setSudoPassword(systemId, "opal-quartz");
      const manager = getSSHManager();
      const original = manager.runCommand.bind(manager);
      vi.spyOn(manager, "runCommand").mockImplementation(async (...args) => {
        const [, command, , , onData] = args;
        if (!command.includes("apk update")) return original(...args);
        const other = stream === "stdout" ? "stderr" : "stdout";
        onData?.("opal-", stream);
        onData?.("notice\n", other);
        onData?.("quartz\n", stream);
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      await checkUpdates(systemId);

      const row = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).get();
      for (const text of [row?.output, row?.steps]) {
        expect(text).toContain("***");
        expect(text).toContain("notice");
        expect(text).not.toMatch(/opal-|quartz/);
      }
    });

    test("stored output is masked before it is clipped, so no part of the password is left", async () => {
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      // Long enough to be clipped, with the password everywhere a cut could fall.
      harness.persistent = () => ({ stdout: "sesame12".repeat(2000) });
      const systemId = insertSystem("apk");
      setSudoPassword(systemId, "sesame12");
      cacheUpdate(systemId, "apk", "zlib");

      await applyUpgradeAll(systemId);

      const row = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).all()
        .find((entry) => entry.action === "upgrade_all");
      const kept = (row?.output ?? "").replace(/\[… \d+ characters omitted …\]\n?/, "");
      expect(row?.output).toContain("characters omitted");
      // Only masks are left, and the line break the clip adds after a cut.
      expect(kept).toMatch(/^[*\n]*$/);
    });

    test("masks split assignments on both streams before sending or replaying output", () => {
      const systemId = insertSystem("apk");
      setSudoPassword(systemId, "sesame12");
      outputStream.removeStream(systemId);
      const live = watchLive(systemId);
      outputStream.publish(systemId, { type: "output", stream: "stdout", data: "ready\npassword=s" });
      outputStream.publish(systemId, { type: "output", stream: "stderr", data: "TOKEN=other" });
      expect(live).toEqual([{ type: "output", stream: "stdout", data: "ready\n" }]);
      outputStream.publish(systemId, { type: "output", stream: "stdout", data: "esame12\n" });
      outputStream.publish(systemId, { type: "output", stream: "stderr", data: "value" });
      outputStream.publish(systemId, { type: "done", success: true, completedAt: "now" });

      expect(live.filter((message) => message.type === "output").map((message) => message.data))
        .toEqual(["ready\n", "password=***\n", "TOKEN=***"]);
      expect(watchLive(systemId)).toEqual(live);
    });

    test.each(["-----END PRIVATE KEY-----", ""])("keeps split private keys hidden at EOF with ending %j", (ending) => {
      const systemId = insertSystem("apk");
      outputStream.removeStream(systemId);
      const live = watchLive(systemId);
      for (const data of ["-----BEGIN PRIVATE KEY-----\n", "sensitive\n", ending]) {
        outputStream.publish(systemId, { type: "output", stream: "stdout", data });
      }
      outputStream.publish(systemId, { type: "done", success: true, completedAt: "now" });
      expect(live.filter((message) => message.type === "output").map((message) => message.data))
        .toEqual(["[REDACTED PRIVATE KEY]"]);
    });

    test("the live view never shows a password split across a reconnect", () => {
      const systemId = insertSystem("apk");
      setSudoPassword(systemId, "pw1");
      // Streams outlive the database of a test, and ids start over.
      outputStream.removeStream(systemId);
      const live = watchLive(systemId);

      outputStream.publish(systemId, { type: "started", command: "upgrade", pkgManager: "apk", startedAt: "now" });
      outputStream.publish(systemId, { type: "output", data: "echo p", stream: "stdout" });
      outputStream.publish(systemId, { type: "warning", message: "SSH connection lost. Attempting to reconnect..." });
      outputStream.publish(systemId, { type: "output", data: "w1\npw", stream: "stdout" });
      outputStream.publish(systemId, { type: "error", message: "sudo: pw1 is wrong" });
      outputStream.publish(systemId, { type: "done", success: false, completedAt: "now" });

      const [step] = deriveLiveActivitySteps(live);
      expect(step.output).toBe("echo ***\npw");
      expect(step.error).toContain("sudo: *** is wrong");
      expect(JSON.stringify(live)).not.toContain("pw1");
    });
  });

  describe("operations", () => {
    test("an upgrade's completion time includes the appended recheck", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const harness = installSsh();
      const systemId = insertSystem("apk");
      enableDetection(systemId);
      cacheUpdate(systemId, "apk", "zlib");
      const run = withScan(apkCheckReplies(HEALTHY_APK_SIMULATION));
      harness.run = (command) => {
        if (command.includes("===RESTART_SERVICES===")) vi.setSystemTime(Date.now() + 5000);
        return run(command);
      };

      await applyUpgradeAll(systemId);

      const row = getDb().select().from(updateHistory).where(eq(updateHistory.systemId, systemId)).get()!;
      const steps = JSON.parse(row.steps!);
      expect(steps.at(-1).label).toBe(SYSTEM_INFO);
      expect(steps.at(-1).completedAt > steps[0].completedAt).toBe(true);
      expect(row.completedAt).toBe(steps.at(-1).completedAt);
    });

    test("an upgrade shows its recheck's scan and system info after the upgrade step", async () => {
      const harness = installSsh();
      harness.run = withScan(apkCheckReplies(HEALTHY_APK_SIMULATION));
      harness.persistent = () => ({ stdout: "OK\n" });
      const systemId = insertSystem("apk");
      enableDetection(systemId);
      cacheUpdate(systemId, "apk", "zlib");

      const result = await applyUpgradeAll(systemId);

      expect(result.success).toBe(true);
      const [entry] = entries(systemId, "upgrade_all");
      expect(entry.status).toBe("success");
      expect(entry.steps).toMatchObject([
        { label: null, pkgManager: "apk", status: "success" },
        {
          label: SCAN,
          pkgManager: "system",
          status: "success",
          output: "1 service needs a restart: nginx",
          command: expect.stringContaining("===RESTART_SERVICES==="),
        },
        { label: SYSTEM_INFO, pkgManager: "system", status: "success", output: expect.stringContaining("Alpine Linux") },
      ]);
      // The silent recheck still writes no entry of its own.
      expect(entries(systemId, "check")).toEqual([]);
    });

    test("an upgrade of several package managers shows them once, on its last entry", async () => {
      const harness = installSsh();
      harness.run = withScan(apkCheckReplies(HEALTHY_APK_SIMULATION));
      harness.persistent = () => ({ stdout: "OK\n" });
      const systemId = insertSystem("apk", ["apk", "flatpak"]);
      enableDetection(systemId);
      cacheUpdate(systemId, "apk", "zlib");
      cacheUpdate(systemId, "flatpak", "org.example.App");

      await applyUpgradeAll(systemId);

      expect(labels(systemId, "upgrade_all")).toEqual([[null], [null, SCAN, SYSTEM_INFO]]);
    });

    test("a selected-package upgrade shows its recheck", async () => {
      const harness = installSsh();
      harness.run = withScan(apkCheckReplies(HEALTHY_APK_SIMULATION));
      harness.persistent = () => ({ stdout: "OK\n" });
      const systemId = insertSystem("apk");
      enableDetection(systemId);
      cacheUpdate(systemId, "apk", "zlib");

      await applyUpgradePackages(systemId, ["zlib"]);

      expect(labels(systemId, "upgrade_package")).toEqual([[null, SCAN, SYSTEM_INFO]]);
    });

    test("autoremove shows its recheck", async () => {
      const harness = installSsh();
      harness.run = withScan(() => undefined);
      harness.persistent = () => ({ stdout: "Removing packages\n" });
      const systemId = insertSystem("apt");
      enableDetection(systemId);

      await applyAutoremove(systemId);

      expect(labels(systemId, "autoremove")).toEqual([[null, SCAN, SYSTEM_INFO]]);
    });

    test("a repair shows its recheck", async () => {
      const harness = installSsh();
      harness.run = withScan(() => undefined);
      const systemId = insertSystem("apt");
      enableDetection(systemId);
      const issue = upsertPackageManagerIssue(systemId, {
        pkgManager: "apt",
        issueKey: "apt_dpkg_interrupted",
        title: "APT needs repair",
        message: "dpkg was interrupted",
        repairCommand: "dpkg --configure -a",
      });

      await solvePackageManagerIssue(systemId, issue.id);

      expect(labels(systemId, "package_manager_repair")).toEqual([["Repair APT issue", SCAN, SYSTEM_INFO]]);
    });

    test("an upgrade that rebooted the host shows the check that inferred its result", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const harness = installSsh();
      harness.run = withScan(apkCheckReplies(HEALTHY_APK_SIMULATION));
      harness.persistent = () => ({ stderr: "lost", exitCode: EXIT_MONITORING_LOST, persistentInfo: PERSISTENT_INFO });
      harness.resume = () => ({ exitCode: EXIT_FILES_GONE });
      const systemId = insertSystem("apk");
      enableDetection(systemId);
      cacheUpdate(systemId, "apk", "zlib");

      const running = applyUpgradeAll(systemId);
      await vi.advanceTimersByTimeAsync(20_000);
      await running;

      // Only the check after the reboot runs; the upgrade does not recheck again.
      expect(harness.commands.filter((command) => command.includes("===RESTART_SERVICES==="))).toHaveLength(1);
      expect(labels(systemId, "upgrade_all")).toEqual([[null, SCAN, SYSTEM_INFO]]);
    });

    test.each([
      ["the boot ID changed", "earlier-boot", true, "Server rebooted during upgrade."],
      ["the boot ID is the same", "boot-id", true, "The upgrade left no result, although the server did not reboot."],
      ["no earlier boot ID is known", null, true, "The upgrade left no result. The server may have rebooted."],
      // The stored ID is kept then, so it must not count as proof against a reboot.
      ["the check collected no boot ID", "boot-id", false, "The upgrade left no result. The server may have rebooted."],
    ])("an upgrade without a result only blames a reboot it can confirm: %s", async (_case, bootId, collected, expected) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const harness = installSsh();
      harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
      harness.persistent = () => ({ stderr: "lost", exitCode: EXIT_MONITORING_LOST, persistentInfo: PERSISTENT_INFO });
      harness.resume = () => ({ exitCode: EXIT_FILES_GONE });
      const systemId = insertSystem("apk");
      getDb().update(systems)
        .set({ bootId, systemInfoUpdatedAt: "2026-01-01 00:00:00" })
        .where(eq(systems.id, systemId))
        .run();
      cacheUpdate(systemId, "apk", "zlib");
      if (!collected) {
        const sshManager = getSSHManager() as any;
        const runCommand = sshManager.runCommand;
        const stdout = SYSTEM_INFO_OUTPUT.replace("===BOOT_ID===\nboot-id\n", "");
        sshManager.runCommand = async (conn: unknown, command: string, ...rest: unknown[]) => command === SYSTEM_INFO_CMD
          ? { stdout, stderr: "", exitCode: 0 }
          : runCommand(conn, command, ...rest);
      }

      const running = applyUpgradeAll(systemId);
      await vi.advanceTimersByTimeAsync(20_000);
      await running;

      const stored = getDb().select().from(systems).where(eq(systems.id, systemId)).get();
      expect(stored).toMatchObject({ bootId: "boot-id" });
      expect(stored?.systemInfoUpdatedAt).not.toBe("2026-01-01 00:00:00");
      const entry = getDb().select().from(updateHistory)
        .where(and(eq(updateHistory.systemId, systemId), eq(updateHistory.action, "upgrade_all"))).get();
      expect(entry?.output?.startsWith(`${expected} Update check: 1 updates before, `)).toBe(true);
    });

    test("an upgrade whose check after a reboot is cancelled keeps that check's steps and reconnects no more", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const harness = installSsh();
      const apk = apkCheckReplies(HEALTHY_APK_SIMULATION);
      let systemId = 0;
      harness.run = (command) => {
        if (command.includes("===RESTART_SERVICES===")) {
          // The user cancels while the check after the reboot scans.
          cancelActiveOperation(systemId);
          return { stdout: SCAN_OUTPUT };
        }
        return apk(command);
      };
      harness.persistent = () => ({ stderr: "lost", exitCode: EXIT_MONITORING_LOST, persistentInfo: PERSISTENT_INFO });
      let resumes = 0;
      harness.resume = () => {
        resumes++;
        return { exitCode: EXIT_FILES_GONE };
      };
      systemId = insertSystem("apk");
      enableDetection(systemId);
      cacheUpdate(systemId, "apk", "zlib");

      const running = applyUpgradeAll(systemId);
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await running;

      expect(result).toMatchObject({ success: false, cancelled: true });
      expect(resumes).toBe(1);
      const [entry] = entries(systemId, "upgrade_all");
      expect(entry.status).toBe("cancelled");
      expect(entry.steps.map((step) => [step.label, step.status])).toEqual([
        [null, "cancelled"],
        [SCAN, "cancelled"],
      ]);
    });

    test("a post-upgrade script resumed after a restart still shows the recheck", async () => {
      const harness = installSsh();
      harness.run = withScan(apkCheckReplies(HEALTHY_APK_SIMULATION));
      const systemId = insertSystem("apk");
      enableDetection(systemId);
      const historyId = getDb().insert(updateHistory).values({
        systemId,
        action: "upgrade_all",
        pkgManager: "apk",
        status: "success",
        steps: JSON.stringify([{ label: null, pkgManager: "apk", command: "apk upgrade", output: null, error: null, status: "success", startedAt: null, completedAt: null }]),
      }).returning({ id: updateHistory.id }).get().id;

      await applyUpgradeAll(systemId, {
        resumeHook: {
          phase: "post_upgrade",
          steps: [],
          stepIndex: 0,
          persistentInfo: null,
          upgradeResult: { success: true, output: "OK" },
          completion: { recheck: true },
          historyId,
        },
      });

      expect(labels(systemId, "upgrade_all")).toEqual([[null, SCAN, SYSTEM_INFO]]);
    });

    test("a recheck cancelled partway keeps what it ran in the upgrade's entry", async () => {
      const harness = installSsh();
      const apk = apkCheckReplies(HEALTHY_APK_SIMULATION);
      let systemId = 0;
      harness.run = (command) => {
        if (command.includes("===RESTART_SERVICES===")) {
          // The user cancels while the recheck scans.
          cancelActiveOperation(systemId);
          return { stdout: SCAN_OUTPUT };
        }
        return apk(command);
      };
      harness.persistent = () => ({ stdout: "OK\n" });
      systemId = insertSystem("apk");
      enableDetection(systemId);
      cacheUpdate(systemId, "apk", "zlib");

      await applyUpgradeAll(systemId).catch(() => undefined);

      const [entry] = entries(systemId, "upgrade_all");
      expect(entry.steps.map((step) => [step.label, step.status])).toEqual([
        [null, "success"],
        [SCAN, "cancelled"],
      ]);
    });

    test("a repair whose recheck is cancelled ends live and keeps the recheck's steps", async () => {
      const harness = installSsh();
      let systemId = 0;
      harness.run = (command) => {
        if (command.includes("===RESTART_SERVICES===")) {
          cancelActiveOperation(systemId);
          return { stdout: SCAN_OUTPUT };
        }
        return undefined;
      };
      systemId = insertSystem("apt");
      enableDetection(systemId);
      const issue = upsertPackageManagerIssue(systemId, {
        pkgManager: "apt",
        issueKey: "apt_dpkg_interrupted",
        title: "APT needs repair",
        message: "dpkg was interrupted",
        repairCommand: "dpkg --configure -a",
      });
      outputStream.removeStream(systemId);
      const live = watchLive(systemId);

      const result = await solvePackageManagerIssue(systemId, issue.id);

      expect(result).toMatchObject({ success: false, cancelled: true });
      expect(live.at(-1)).toMatchObject({ type: "done", success: false });
      const steps = deriveLiveActivitySteps(live);
      expect(steps.map((step) => step.status)).not.toContain("started");
      expect(steps.at(-1)).toMatchObject({ label: "Refreshing updates", status: "cancelled" });
      expect(entries(systemId, "package_manager_repair")[0].steps.map((step) => [step.label, step.status]))
        .toEqual([[expect.anything(), "success"], [SCAN, "cancelled"]]);
    });

    test("an upgrade on a system without restart detection shows only system info", async () => {
      const harness = installSsh();
      harness.run = withScan(apkCheckReplies(HEALTHY_APK_SIMULATION));
      harness.persistent = () => ({ stdout: "OK\n" });
      const systemId = insertSystem("apk");
      cacheUpdate(systemId, "apk", "zlib");

      await applyUpgradeAll(systemId);

      expect(labels(systemId, "upgrade_all")).toEqual([[null, SYSTEM_INFO]]);
      expect(harness.commands.some((command) => command.includes("===RESTART_SERVICES==="))).toBe(false);
    });
  });
});
