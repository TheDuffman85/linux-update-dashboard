import { describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { EventEmitter } from "events";
import { inspect } from "util";
import { getEncryptor, initEncryptor } from "../../server/security";
import {
  EXIT_MONITORING_LOST,
  buildPersistentSetupCommand,
  initSSHManager,
} from "../../server/ssh/connection";
import {
  redactSecretValues,
  SecretInput,
  StreamRedactor,
} from "../../server/ssh/secret-input";

const TOKEN = "ghp_exampleTokenValue1234567890";

// Inspect the script as sh receives it, after the login-shell transport.
function remoteScript(command: string): string {
  const match = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d/.exec(command);
  return match ? Buffer.from(match[1], "base64").toString() : command;
}

function fakeExec() {
  const stream = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    end: (input?: string) => void;
  };
  stream.stderr = new EventEmitter();
  const calls: { command: string; stdin: string | undefined }[] = [];
  const conn = new EventEmitter() as EventEmitter & {
    exec: (command: string, callback: (err: Error | null, channel: typeof stream) => void) => void;
  };
  let pendingOutput: Array<[string, string]> = [];
  conn.exec = (command, callback) => {
    stream.end = (input?: string) => {
      calls[calls.length - 1].stdin = input;
      queueMicrotask(() => {
        for (const [channel, chunk] of pendingOutput) {
          if (channel === "stdout") stream.emit("data", Buffer.from(chunk));
          else stream.stderr.emit("data", Buffer.from(chunk));
        }
        stream.emit("close", 0);
      });
    };
    calls.push({ command, stdin: undefined });
    callback(null, stream);
  };
  return {
    conn,
    calls,
    setOutput(output: Array<[string, string]>) {
      pendingOutput = output;
    },
  };
}

describe("SecretInput", () => {
  test("builds a preamble with variable names only", () => {
    const input = new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]);
    const preamble = input.preamble();

    expect(preamble).toContain("IFS= read -r DEBGET_TOKEN");
    expect(preamble).toContain("export DEBGET_TOKEN");
    expect(preamble).not.toContain(TOKEN);
    expect(input.stdinPrefix()).toBe(`${TOKEN}\n`);
  });

  test("never serializes values", () => {
    const input = new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]);

    expect(JSON.stringify({ input })).not.toContain(TOKEN);
    expect(String(input)).not.toContain(TOKEN);
    expect(inspect(input)).not.toContain(TOKEN);
  });

  test("rejects invalid names and multi-line values", () => {
    expect(() => new SecretInput([{ envVar: "bad-name", value: "x" }])).toThrow();
    expect(() => new SecretInput([{ envVar: "TOKEN", value: "a\nb" }])).toThrow();
    expect(() => new SecretInput([
      { envVar: "TOKEN", value: "a" },
      { envVar: "TOKEN", value: "b" },
    ])).toThrow();
  });
});

describe("secret redaction", () => {
  test("redacts complete values", () => {
    expect(redactSecretValues(`auth ${TOKEN} ok`, [TOKEN])).toBe("auth *** ok");
  });

  test("redacts values split across chunks without delaying normal output", () => {
    const redactor = new StreamRedactor([TOKEN]);
    const emitted = [
      redactor.push("plain line\n"),
      redactor.push(`token=${TOKEN.slice(0, 10)}`),
      redactor.push(`${TOKEN.slice(10)} done\n`),
      redactor.flush(),
    ];

    expect(emitted[0]).toBe("plain line\n");
    expect(emitted.join("")).toBe("plain line\ntoken=*** done\n");
    expect(emitted.join("")).not.toContain(TOKEN.slice(0, 10));
  });

  test("flushes a held-back prefix that never completes a secret", () => {
    const redactor = new StreamRedactor([TOKEN]);
    const out = redactor.push("ends with ghp_") + redactor.flush();
    expect(out).toBe("ends with ghp_");
  });

  test("redacts short values when asked to, such as a sudo password", () => {
    expect(redactSecretValues("pw: abc", ["abc"], { minLength: 1 })).toBe("pw: ***");
    const redactor = new StreamRedactor(["abc"], { minLength: 1 });
    expect(redactor.push("pw: a") + redactor.push("bc\n") + redactor.flush()).toBe("pw: ***\n");
  });

  test("does not redact very short values", () => {
    expect(redactSecretValues("a b c", ["b"])).toBe("a b c");
  });
});

describe("SSHConnectionManager.runCommand with secrets", () => {
  test("prepends the preamble and sends secrets before the sudo password", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const { conn, calls } = fakeExec();
    const secretInput = new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]);

    const result = await manager.runCommand(
      conn as any,
      "sudo -S -p '' deb-get show obsidian",
      1,
      "sudo-pass",
      undefined,
      undefined,
      { secretInput },
    );

    expect(result.exitCode).toBe(0);
    expect(remoteScript(calls[0].command)).toContain("IFS= read -r DEBGET_TOKEN");
    expect(calls[0].command).not.toContain(TOKEN);
    expect(remoteScript(calls[0].command)).not.toContain(TOKEN);
    expect(calls[0].stdin).toBe(`${TOKEN}\nsudo-pass\n`);
  });

  test("returns unmasked stdout only on request", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const secretInput = new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]);
    const run = (options: object) => {
      const { conn, setOutput } = fakeExec();
      setOutput([["stdout", `name ${TOKEN}\n`]]);
      return manager.runCommand(conn as any, "true", 1, undefined, undefined, undefined, { secretInput, ...options });
    };
    expect(await run({})).not.toHaveProperty("rawStdout");
    expect(await run({ keepRawStdout: true })).toMatchObject({ stdout: "name ***\n", rawStdout: `name ${TOKEN}\n` });
  });

  test("redacts secret values from streamed and returned output", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const { conn, setOutput } = fakeExec();
    setOutput([
      ["stdout", `Authorization: token ${TOKEN.slice(0, 7)}`],
      ["stdout", `${TOKEN.slice(7)}\n`],
      ["stderr", `curl: header ${TOKEN}\n`],
    ]);
    const secretInput = new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]);
    const streamed: string[] = [];

    const result = await manager.runCommand(
      conn as any,
      "deb-get show obsidian",
      1,
      undefined,
      (chunk) => streamed.push(chunk),
      undefined,
      { secretInput },
    );

    expect(result.stdout).toBe("Authorization: token ***\n");
    expect(result.stderr).toBe("curl: header ***\n");
    expect(streamed.join("")).not.toContain(TOKEN.slice(0, 7) + TOKEN.slice(7, 10));
    expect(streamed.join("")).toContain("***");
  });

  test("returns the sudo password unmasked, so parsers read what the host printed", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const { conn, setOutput } = fakeExec();
    // A password such as "security" must not change how an update is classified.
    setOutput([["stdout", "Inst openssl [3.0.1] (3.0.2 Debian-Security:12/stable-security [amd64])\n"]]);

    const result = await manager.runCommand(conn as any, "apt-get -s upgrade", 1, "security");

    expect(result.stdout).toContain("stable-security");
  });

  test("keeps the existing behavior without secrets", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const { conn, calls } = fakeExec();

    await manager.runCommand(conn as any, "echo ok", 1, undefined, undefined, undefined, {
      secretInput: new SecretInput([]),
    });

    expect(calls[0].command).not.toContain("read -r");
    expect(calls[0].stdin).toBeUndefined();
  });
});

describe("a persistent command whose monitor loses its connection mid-secret", () => {
  const LAUNCH_LINE = "LUDASH_BG PID=123 LOG=/tmp/mask.log EXIT=/tmp/mask.exit SCRIPT=/tmp/mask.sh\n";
  const INFO = { pid: 123, logFile: "/tmp/mask.log", exitFile: "/tmp/mask.exit", scriptFile: "/tmp/mask.sh" };

  /** Answers setup with the launch line; the tail monitor prints `chunks`, then ends or loses the connection. */
  function tailConn(chunks: string[], lose: boolean) {
    const conn = new EventEmitter() as EventEmitter & { exec: unknown };
    conn.exec = (command: string, callback: (error: Error | null, stream: unknown) => void) => {
      const stream = new EventEmitter() as EventEmitter & { stderr: EventEmitter; close: () => void; end: () => void };
      stream.stderr = new EventEmitter();
      stream.close = () => {};
      stream.end = () => {};
      callback(null, stream);
      if (remoteScript(command).includes("mktemp")) {
        queueMicrotask(() => {
          stream.emit("data", Buffer.from(LAUNCH_LINE));
          stream.emit("close", 0);
        });
        return;
      }
      queueMicrotask(() => {
        for (const chunk of chunks) stream.emit("data", Buffer.from(chunk));
        if (lose) conn.emit("close");
        else stream.emit("close");
      });
    };
    return conn;
  }

  function mockChecks(manager: ReturnType<typeof initSSHManager>, state: { finished: boolean; failLogRead?: boolean }) {
    vi.spyOn(manager, "runCommand").mockImplementation(async (_conn, command) => {
      if (command.includes("LUDASH_BG") || command.includes("mktemp")) return { stdout: LAUNCH_LINE, stderr: "", exitCode: 0 };
      if (command.includes(INFO.logFile) && command.startsWith("test -f")) return { stdout: "exists\n", stderr: "", exitCode: 0 };
      if (command.includes(INFO.exitFile) && command.startsWith("test -f")) {
        return { stdout: state.finished ? "exists\n" : "gone\n", stderr: "", exitCode: 0 };
      }
      if (command.includes("kill -0")) return { stdout: "alive\n", stderr: "", exitCode: 0 };
      if (command.startsWith("cat ") && command.includes(INFO.exitFile)) return { stdout: "0", stderr: "", exitCode: 0 };
      if (command.startsWith("cat ") && command.includes(INFO.logFile)) {
        if (state.failLogRead) return { stdout: "", stderr: "SSH connection closed", exitCode: -1 };
        return { stdout: `token: ${TOKEN}\ndone\n`, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
  }

  test("keeps a pending secret and the remote files if reading the completed log fails", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const state = { finished: true, failLogRead: true };
    mockChecks(manager, state);
    const options = { secretInput: new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]) };
    const streamed: string[] = [];
    const onData = (chunk: string) => streamed.push(chunk);
    const lost = await manager.runPersistentCommand(
      tailConn([`token: ${TOKEN.slice(0, -1)}`], true) as any, "deb-get upgrade", 10, undefined, onData, options,
    );
    const resume = () => manager.resumePersistentCommand(
      tailConn([], false) as any, lost.persistentInfo!, 10, onData, options,
    );

    expect(await resume()).toMatchObject({ exitCode: EXIT_MONITORING_LOST, stdout: "token: " });
    expect(streamed.join("")).toBe("token: ");
    expect(vi.mocked(manager.runCommand).mock.calls.some(([, command]) => command.startsWith("rm "))).toBe(false);

    state.failLogRead = false;
    expect(await resume()).toMatchObject({ exitCode: 0, stdout: "token: ***\ndone\n" });
    expect(streamed.join("")).toBe("token: ***\ndone\n");
  });

  test.each([
    ["is still running", false],
    ["has finished", true],
  ])("never shows the secret whole when the command %s on reconnect", async (_name, finished) => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    mockChecks(manager, { finished });
    const secretInput = new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]);
    const streamed: string[] = [];
    const onData = (chunk: string) => streamed.push(chunk);
    const firstHalf = `token: ${TOKEN.slice(0, 10)}`;

    const lost = await manager.runPersistentCommand(
      tailConn([firstHalf], true) as any,
      "deb-get upgrade",
      10,
      undefined,
      onData,
      { secretInput },
    );
    const resumed = await manager.resumePersistentCommand(
      tailConn([`${TOKEN.slice(10)}\ndone\n`], false) as any,
      lost.persistentInfo!,
      10,
      onData,
      { secretInput },
    );

    expect(lost.exitCode).not.toBe(0);
    expect(resumed.exitCode).toBe(0);
    expect(streamed.join("")).toBe("token: ***\ndone\n");
    expect(resumed.stdout).toBe("token: ***\ndone\n");
  });
});

test("never shows a secret whole when the monitor ends but the result cannot be read", async () => {
  const LAUNCH_LINE = "LUDASH_BG PID=123 LOG=/tmp/exit.log EXIT=/tmp/exit.exit SCRIPT=/tmp/exit.sh\n";
  initEncryptor(randomBytes(32).toString("base64"));
  const manager = initSSHManager(1, 1, 1, getEncryptor());
  let exitReads = 0;
  vi.spyOn(manager, "runCommand").mockImplementation(async (_conn, command) => {
    if (command.startsWith("test -f")) return { stdout: "exists\n", stderr: "", exitCode: 0 };
    if (command.startsWith("cat ") && command.includes("/tmp/exit.exit")) {
      // The connection drops right after the monitor ended.
      exitReads += 1;
      return exitReads === 1
        ? { stdout: "", stderr: "SSH connection closed", exitCode: -1 }
        : { stdout: "0", stderr: "", exitCode: 0 };
    }
    if (command.startsWith("cat ") && command.includes("/tmp/exit.log")) {
      return { stdout: `token: ${TOKEN}\n`, stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  });
  const conn = new EventEmitter() as EventEmitter & { exec: unknown };
  conn.exec = (command: string, callback: (error: Error | null, stream: unknown) => void) => {
    const stream = new EventEmitter() as EventEmitter & { stderr: EventEmitter; close: () => void; end: () => void };
    stream.stderr = new EventEmitter();
    stream.close = () => {};
    stream.end = () => {};
    callback(null, stream);
    queueMicrotask(() => {
      // Setup prints the launch line; the monitor reads part of the secret and ends normally.
      stream.emit("data", Buffer.from(remoteScript(command).includes("mktemp") ? LAUNCH_LINE : `token: ${TOKEN.slice(0, 10)}`));
      stream.emit("close", 0);
    });
  };
  const secretInput = new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]);
  const streamed: string[] = [];
  const onData = (chunk: string) => streamed.push(chunk);

  const lost = await manager.runPersistentCommand(conn as any, "deb-get upgrade", 10, undefined, onData, { secretInput });
  const resumed = await manager.resumePersistentCommand(new EventEmitter() as any, lost.persistentInfo!, 10, onData, { secretInput });

  expect(lost.exitCode).toBe(EXIT_MONITORING_LOST);
  expect(resumed.exitCode).toBe(0);
  expect(streamed.join("")).toBe("token: ***\n");
});

describe("buildPersistentSetupCommand with secrets", () => {
  test("pipes stdin into the script even without a sudo password", () => {
    const preamble = new SecretInput([{ envVar: "DEBGET_TOKEN", value: TOKEN }]).preamble();
    const { setupCmd, useSudoStdin, useStdinPipe } = buildPersistentSetupCommand(
      "sudo -S -p '' deb-get upgrade --dg-only 2>&1",
      false,
      preamble,
    );
    const script = Buffer.from(/printf '%s' '([^']+)'/.exec(setupCmd)![1], "base64").toString();

    expect(useSudoStdin).toBe(false);
    expect(useStdinPipe).toBe(true);
    expect(setupCmd).toContain('mkfifo "$STDINFILE"');
    expect(setupCmd).toContain('< "$4"');
    expect(script).toContain("IFS= read -r DEBGET_TOKEN");
    expect(script).toContain("sudo -n deb-get upgrade --dg-only");
    expect(script).not.toContain(TOKEN);
    expect(setupCmd).not.toContain(TOKEN);
  });

  test("keeps /dev/null stdin when there is neither a secret nor a password", () => {
    const { setupCmd, useStdinPipe } = buildPersistentSetupCommand("apk upgrade 2>&1", false);

    expect(useStdinPipe).toBe(false);
    expect(setupCmd).toContain("< /dev/null");
    expect(setupCmd).not.toContain("mkfifo");
  });
});
