import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, rmSync } from "node:fs";
import type { Client } from "ssh2";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getEncryptor, initEncryptor } from "../../server/security";
import {
  ConnectionSettingsChangedError, EXIT_CANCELLED, EXIT_FILES_GONE, EXIT_MONITORING_LOST, initSSHManager, type PersistentCommandInfo,
} from "../../server/ssh/connection";

/** A connection that runs its commands on this machine, so the real process checks decide. */
function createLocalConn(): Client {
  const conn = new EventEmitter() as Client;
  conn.exec = ((command: string, callback: (error: Error | undefined, stream: unknown) => void) => {
    const child = spawn("sh", ["-c", command]);
    const stream = Object.assign(new EventEmitter(), {
      stderr: child.stderr,
      end: (data?: string) => child.stdin.end(data),
      close: () => child.kill(),
    });
    child.stdout.on("data", (data) => stream.emit("data", data));
    child.on("close", (code) => stream.emit("close", code));
    callback(undefined, stream);
  }) as unknown as Client["exec"];
  return conn;
}

// The process checks read the process table the way Linux hosts offer it.
describe.runIf(process.platform === "linux")("following a command that left no log or no result", () => {
  let groups: number[];
  let files: string[];

  beforeEach(() => {
    initEncryptor(randomBytes(32).toString("base64"));
    groups = [];
    files = [];
  });

  afterEach(() => {
    for (const pid of groups) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already ended */ }
    }
    for (const file of files) rmSync(file, { force: true });
  });

  /** Starts a command and drops the connection once it runs. */
  async function startAndDrop(command: string) {
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const conn = createLocalConn();
    const lost = await manager.runPersistentCommand(conn, command, 30, undefined, () => conn.emit("close"));
    expect(lost.exitCode).toBe(EXIT_MONITORING_LOST);
    const info = lost.persistentInfo!;
    files.push(info.logFile, info.exitFile, info.scriptFile!);
    groups.push(info.pid);
    return { manager, info };
  }

  async function startAndLoseLog(command: string) {
    const started = await startAndDrop(command);
    rmSync(started.info.logFile);
    return started;
  }

  /** A process group of its own, as every persistent command has. */
  function spawnGroup(command: string): ChildProcess {
    const child = spawn("sh", ["-c", command], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    groups.push(child.pid!);
    return child;
  }

  function missingFiles(pid: number): PersistentCommandInfo {
    const base = `/tmp/ludash_missing_${randomBytes(6).toString("hex")}`;
    return { pid, logFile: `${base}.log`, exitFile: `${base}.exit`, scriptFile: `${base}.sh` };
  }

  test("waits for a command that still runs and reads its result", async () => {
    const { manager, info } = await startAndLoseLog("echo started; sleep 2; exit 7");

    const result = await manager.resumePersistentCommand(createLocalConn(), info, 30);

    expect(result.exitCode).toBe(7);
    expect(existsSync(`/proc/${info.pid}`)).toBe(false);
  }, 20_000);

  test("can still cancel a command that runs", async () => {
    const { manager, info } = await startAndLoseLog("echo started; sleep 30");
    const controller = new AbortController();
    controller.abort();

    const result = await manager.resumePersistentCommand(createLocalConn(), info, 30, undefined, { signal: controller.signal });

    expect(result.exitCode).toBe(EXIT_CANCELLED);
    expect(existsSync(`/proc/${info.pid}`)).toBe(false);
  }, 20_000);

  test("does not report the command as ended while a child of it runs", async () => {
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const leader = spawnGroup("sleep 30 >/dev/null & echo started");
    await once(leader, "close");
    const info = missingFiles(leader.pid!);

    const result = await manager.resumePersistentCommand(createLocalConn(), info, 30);

    expect(result).toMatchObject({ exitCode: EXIT_MONITORING_LOST, persistentInfo: info });
  });

  test("reports the command as ended when its PID belongs to another process after a reboot", async () => {
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const other = spawnGroup("echo started; sleep 30; :");
    await once(other.stdout!, "data");

    const result = await manager.resumePersistentCommand(createLocalConn(), missingFiles(other.pid!), 30);

    expect(result.exitCode).toBe(EXIT_FILES_GONE);
  });

  test.each([
    ["reports it as ended over the route it was started on", "same.local", undefined],
    ["does not take another machine for the one it ran on", "other.local", ConnectionSettingsChangedError],
  ])("without any files, %s", async (_case, hostname, error) => {
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const internals = manager as unknown as { connectSingleHop(): Promise<Client> };
    vi.spyOn(internals, "connectSingleHop").mockImplementation(async () => Object.assign(createLocalConn(), { end() {} }) as Client);
    const started = await manager.connect({ hostname: "same.local", port: 22 });
    const { persistentInfo } = await manager.runPersistentCommand(started, "echo started; sleep 0.2", 30, undefined, () => started.emit("close"));
    files.push(persistentInfo!.logFile, persistentInfo!.exitFile, persistentInfo!.scriptFile!);
    manager.disconnect(started);
    await vi.waitFor(() => expect(existsSync(`/proc/${persistentInfo!.pid}`)).toBe(false), 5_000);
    for (const file of [persistentInfo!.logFile, persistentInfo!.exitFile]) rmSync(file, { force: true });

    // Stored and read again, as after a restart of the dashboard.
    const info = JSON.parse(JSON.stringify(persistentInfo)) as PersistentCommandInfo;
    const resumed = manager.resumePersistentCommand(await manager.connect({ hostname, port: 22 }), info, 30);
    if (error) await expect(resumed).rejects.toThrow(error);
    else expect((await resumed).exitCode).toBe(EXIT_FILES_GONE);
  });

  test("reads the result of a command that ended after its log had gone", async () => {
    const { manager, info } = await startAndLoseLog("echo started; sleep 0.3; exit 7");
    await vi.waitFor(() => expect(existsSync(`/proc/${info.pid}`)).toBe(false), 5_000);

    const result = await manager.resumePersistentCommand(createLocalConn(), info, 30);

    expect(result).toMatchObject({ exitCode: 7, stdout: "started\n" });
  });

  test("a resumed command that is killed counts as running while a child of it runs", async () => {
    const { manager, info } = await startAndDrop("echo started; sleep 30; :");

    const resumed = manager.resumePersistentCommand(createLocalConn(), info, 30);
    setTimeout(() => process.kill(info.pid, "SIGKILL"), 500);

    expect(await resumed).toMatchObject({ exitCode: EXIT_MONITORING_LOST, persistentInfo: info });
    expect(existsSync(info.logFile)).toBe(true);
  }, 20_000);

  test.each([
    ["while a child of it runs", (pid: number) => process.kill(pid, "SIGKILL"), EXIT_MONITORING_LOST],
    ["once all of it has ended", (pid: number) => process.kill(-pid, "SIGKILL"), -1],
  ])("a command that is killed without a lost connection, %s", async (_case, kill, exitCode) => {
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    let info: PersistentCommandInfo | undefined;

    const result = await manager.runPersistentCommand(
      createLocalConn(), "echo started; sleep 30; :", 30, undefined, () => kill(info!.pid),
      { onPersistentInfo: (started) => {
        info = started;
        groups.push(started.pid);
        files.push(started.logFile, started.exitFile, started.scriptFile!);
      } },
    );

    expect(result.exitCode).toBe(exitCode);
  }, 20_000);

  test("reports the command as ended when nothing of it is left", async () => {
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const ended = spawnGroup("exit 0");
    await once(ended, "close");

    const result = await manager.resumePersistentCommand(createLocalConn(), missingFiles(ended.pid!), 30);

    expect(result.exitCode).toBe(EXIT_FILES_GONE);
  });
});
