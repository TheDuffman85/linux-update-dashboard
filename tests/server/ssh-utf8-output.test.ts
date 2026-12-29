import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getEncryptor, initEncryptor } from "../../server/security";
import { initSSHManager } from "../../server/ssh/connection";
import { SecretInput } from "../../server/ssh/secret-input";

const SECRET = "geheimes-Paßwort";
const OUTPUT = `Größe ✓ token: ${SECRET}\nfertig für heute 📦\n`;
const MASKED = OUTPUT.replace(SECRET, "***");
const BYTES = Buffer.from(OUTPUT);
const LOG = "/tmp/utf8.log";
const EXIT = "/tmp/utf8.exit";
const LAUNCH_LINE = `LUDASH_BG PID=123 LOG=${LOG} EXIT=${EXIT} SCRIPT=/tmp/utf8.sh\n`;

function createManager() {
  initEncryptor(randomBytes(32).toString("base64"));
  return initSSHManager(1, 1, 1, getEncryptor());
}

const createSecretInput = () => new SecretInput([{ envVar: "TOKEN", value: SECRET }]);

/** A connection whose commands print these chunks. The first command is the setup when `launch` is set. */
function fakeConn(chunks: Buffer[], options: { channel?: "stdout" | "stderr"; launch?: boolean; lose?: boolean } = {}) {
  const commands: string[] = [];
  const conn = new EventEmitter() as EventEmitter & { exec: unknown };
  conn.exec = (command: string, callback: (error: Error | null, stream: unknown) => void) => {
    const stream = new EventEmitter() as EventEmitter & { stderr: EventEmitter; close: () => void; end: () => void };
    stream.stderr = new EventEmitter();
    stream.close = () => {};
    stream.end = () => {};
    const launching = options.launch && commands.length === 0;
    commands.push(command);
    callback(null, stream);
    queueMicrotask(() => {
      const target = options.channel === "stderr" ? stream.stderr : stream;
      for (const chunk of launching ? [Buffer.from(LAUNCH_LINE)] : chunks) target.emit("data", chunk);
      if (options.lose && !launching) conn.emit("close");
      else stream.emit("close", 0);
    });
  };
  return conn as any;
}

afterEach(() => vi.restoreAllMocks());

describe("SSH output with characters split between chunks", () => {
  test.each(["stdout", "stderr"] as const)("keeps characters and masks secrets on %s wherever a chunk ends", async (channel) => {
    const manager = createManager();
    for (let cut = 1; cut < BYTES.length; cut++) {
      const streamed: string[] = [];
      const result = await manager.runCommand(
        fakeConn([BYTES.subarray(0, cut), BYTES.subarray(cut)], { channel }),
        "true", 10, undefined, (chunk) => streamed.push(chunk), null,
        { secretInput: createSecretInput(), keepRawOutput: true },
      );
      expect(result[channel]).toBe(MASKED);
      expect(result[channel === "stdout" ? "rawStdout" : "rawStderr"]).toBe(OUTPUT);
      expect(streamed.join("")).toBe(MASKED);
    }
  });

  test("shows a character that was cut off at the end of the output", async () => {
    const result = await createManager().runCommand(fakeConn([Buffer.from("für").subarray(0, 2)]), "true", 10);
    expect(result.stdout).toBe("f\ufffd");
  });

  test.each([
    ["is still running", false],
    ["has finished", true],
  ])("continues at a whole character when the command %s on reconnect", async (_name, finished) => {
    for (let cut = 1; cut < BYTES.length; cut++) {
      const manager = createManager();
      vi.spyOn(manager, "runCommand").mockImplementation(async (_conn, command) => {
        const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
        if (command.startsWith("test -f")) return ok(command.includes(EXIT) && !finished ? "gone\n" : "exists\n");
        if (command.includes("kill -0")) return ok("alive\n");
        if (command.startsWith("cat ")) return ok(command.includes(EXIT) ? "0" : OUTPUT);
        return ok("");
      });
      const monitor = vi.spyOn(manager as any, "runTailMonitor");
      const secretInput = createSecretInput();
      const streamed: string[] = [];
      const onData = (chunk: string) => streamed.push(chunk);

      const lost = await manager.runPersistentCommand(
        fakeConn([BYTES.subarray(0, cut)], { launch: true, lose: true }), "true", 10, undefined, onData, { secretInput },
      );
      const { bytesRead } = await monitor.mock.results[0].value as { bytesRead: number };
      expect(BYTES.subarray(0, bytesRead).toString()).not.toContain("\ufffd");

      // The remote tail continues at the byte the first monitor reported.
      const resumed = await manager.resumePersistentCommand(
        fakeConn([BYTES.subarray(bytesRead)]), lost.persistentInfo!, 10, onData, { secretInput },
      );
      if (!finished) expect(monitor.mock.calls[1][6]).toBe(bytesRead);
      expect(resumed).toMatchObject({ exitCode: 0, stdout: MASKED });
      expect(streamed.join("")).toBe(MASKED);
      vi.restoreAllMocks();
    }
  });

  describe("a persistent command whose output ends in the middle of a character", () => {
    const TRUNCATED = Buffer.from("fertig für").subarray(0, 9);
    const SHOWN = "fertig f\ufffd";

    /** Answers the checks of a command that ends as soon as its monitor does. */
    function mockChecks(manager: ReturnType<typeof createManager>, state: { log: boolean; exit: boolean; exitReadable: boolean }) {
      vi.spyOn(manager, "runCommand").mockImplementation(async (_conn, command) => {
        const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
        if (command.includes("mktemp")) return ok(LAUNCH_LINE);
        if (command.startsWith("test -f")) return ok((command.includes(EXIT) ? state.exit : state.log) ? "exists\n" : "gone\n");
        if (command.includes("kill -0")) return ok("alive\n");
        if (command.startsWith("cat ") && command.includes(EXIT)) {
          return state.exitReadable ? ok("0") : { stdout: "", stderr: "SSH connection closed", exitCode: -1 };
        }
        if (command.startsWith("cat ")) return ok(TRUNCATED.toString());
        return ok("");
      });
    }

    test.each([["without", null], ["with", createSecretInput()]])("shows the end on completion %s secrets", async (_name, secretInput) => {
      const manager = createManager();
      mockChecks(manager, { log: true, exit: true, exitReadable: true });
      const streamed: string[] = [];
      const result = await manager.runPersistentCommand(
        fakeConn([TRUNCATED], { launch: !!secretInput }), "true", 10, undefined, (chunk) => streamed.push(chunk), { secretInput },
      );
      expect(result).toMatchObject({ exitCode: 0, stdout: SHOWN });
      expect(streamed.join("")).toBe(SHOWN);
    });

    test("shows the held-back start of a secret before the cut-off character", async () => {
      const manager = createManager();
      mockChecks(manager, { log: true, exit: true, exitReadable: true });
      const end = Buffer.from(SECRET).subarray(0, Buffer.from("geheimes-Paß").length - 1);
      const streamed: string[] = [];
      const result = await manager.runPersistentCommand(
        fakeConn([end], { launch: true }), "true", 10, undefined, (chunk) => streamed.push(chunk), { secretInput: createSecretInput() },
      );
      expect(result.stdout).toBe("geheimes-Pa\ufffd");
      expect(streamed.join("")).toBe(result.stdout);
    });

    test.each([
      ["the command still runs", { log: true, exit: false }, [TRUNCATED.subarray(8)]],
      ["the command still runs and its log is gone", { log: false, exit: false }, []],
      ["the command has finished", { log: true, exit: true }, []],
      ["the command has finished and its log is gone", { log: false, exit: true }, []],
    ])("shows the end once after a reconnect when %s", async (_name, files, chunks) => {
      const manager = createManager();
      const state = { ...files, exitReadable: false };
      mockChecks(manager, state);
      const streamed: string[] = [];
      const onData = (chunk: string) => streamed.push(chunk);
      const lost = await manager.runPersistentCommand(fakeConn([TRUNCATED], { lose: true }), "true", 10, undefined, onData);
      expect(streamed.join("")).toBe("fertig f");

      state.exitReadable = true;
      const resumed = await manager.resumePersistentCommand(fakeConn(chunks), lost.persistentInfo!, 10, onData);
      expect(resumed).toMatchObject({ exitCode: 0, stdout: SHOWN });
      expect(streamed.join("")).toBe(SHOWN);
    });
  });
});
