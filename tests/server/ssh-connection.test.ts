import { describe, expect, test, vi } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { randomBytes } from "crypto";
import { EventEmitter } from "events";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getRebootCommand } from "../../server/ssh/reboot";
import { getRestartServiceCommand } from "../../server/ssh/service-restart";
import { SERVICE_RESTART_SCAN_SCRIPT, SYSTEM_INFO_CMD } from "../../server/ssh/system-info";
import { decodePrintf, remoteScript } from "../helpers/remote-command";
import { getEncryptor, initEncryptor } from "../../server/security";
import {
  buildPersistentSetupCommand,
  buildTestConnectionFailureMessage,
  buildTailMonitorCommand,
  HostKeyVerificationError,
  initSSHManager,
  preparePersistentSudoCommand,
  wrapRemoteCommand,
} from "../../server/ssh/connection";

describe("wrapRemoteCommand", () => {
  test("wraps commands in a POSIX shell with PATH and locale setup", () => {
    const wrapped = wrapRemoteCommand("echo ok");
    expect(wrapped).toBe(
      "sh -c 'export LC_ALL=C LANG=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH; echo ok'"
    );
  });

  test("transports multiline scripts without csh quoting or history expansion", () => {
    const script = "echo 'first!'\nread value\necho \"$value\"";
    const wrapped = wrapRemoteCommand(script);
    expect(wrapped).not.toMatch(/[!\r\n]/);
    expect(remoteScript(wrapped)).toContain(script);
    // OpenWrt has no base64 command.
    expect(wrapped).not.toContain("base64");
  });

  test.each(["sh", "bash", "dash", "zsh", "fish", "tcsh", "csh"])("delivers any script unchanged through a %s login shell", (shell) => {
    if (spawnSync(shell, ["-c", "exit 0"]).status !== 0) return;
    const text = "it's \"fine\" `x` $HOME ${A} \\ \\\\ \\n \\0101 %s 100% ! !! # ~ * \t ünï 日本\\";
    const script = `cat <<'LUDASH_END'\n${text}\n\n  indented\nLUDASH_END\nread value\nprintf '%s|' "$value"`;
    const result = spawnSync(shell, ["-c", wrapRemoteCommand(script)], { input: "from stdin\n" });
    expect(result.stdout.toString()).toBe(`${text}\n\n  indented\nfrom stdin|`);
  });

  test("keeps the scripts OpenWrt runs below dropbear's command length limit", () => {
    for (const script of [SYSTEM_INFO_CMD, SERVICE_RESTART_SCAN_SCRIPT, getRestartServiceCommand(), getRebootCommand()]) {
      expect(wrapRemoteCommand(script).length).toBeLessThan(9000);
    }
  });

  test("does not invoke a login shell that would source profile files", () => {
    expect(wrapRemoteCommand("echo ok")).not.toContain("sh -lc");
  });

  test("escapes single quotes in the wrapped payload", () => {
    const wrapped = wrapRemoteCommand("printf '%s\\n' \"it's fine\"");
    expect(wrapped).toContain(`printf '"'"'%s\\n'"'"' "it'"'"'s fine"`);
  });
});

describe("preparePersistentSudoCommand", () => {
  test("returns command unchanged when sudo -S is absent", () => {
    const cmd = "apt-get update -qq 2>&1";
    expect(preparePersistentSudoCommand(cmd)).toBe(cmd);
  });

  test("replaces sudo -S with sudo -n and drops the prompt override", () => {
    const cmd =
      `if [ "$(id -u)" = "0" ]; then apt-get upgrade -y; elif command -v sudo >/dev/null 2>&1; then sudo -S -p '' apt-get upgrade -y; else apt-get upgrade -y; fi 2>&1`;
    const out = preparePersistentSudoCommand(cmd);
    expect(out).toContain("then sudo -n apt-get upgrade -y");
    expect(out).not.toContain("then sudo -S apt-get");
    expect(out).not.toContain("sudo -n -p ''");
  });

  test("replaces every sudo -S occurrence", () => {
    const out = preparePersistentSudoCommand(
      "sudo -S -p '' apt-get update && sudo -S -p '' apt-get upgrade"
    );
    expect((out.match(/sudo -n/g) || []).length).toBe(2);
    expect((out.match(/sudo -S/g) || []).length).toBe(0);
  });

  test("still produces a wrapped command without sudo stdin usage", () => {
    const prepared = preparePersistentSudoCommand(
      "sudo -S -p '' apt-get update && sudo -S -p '' apt-get upgrade"
    );
    const wrapped = wrapRemoteCommand(prepared);
    expect(wrapped).toContain("sh -c");
    expect(wrapped).toContain("sudo -n apt-get update && sudo -n apt-get upgrade");
    expect(wrapped).not.toContain("sudo -S");
  });
});

describe("buildPersistentSetupCommand", () => {
  test("uses a portable mktemp basename instead of a suffixed template", () => {
    const { setupCmd, useSudoStdin } = buildPersistentSetupCommand(
      "apk upgrade 2>&1",
      false
    );

    expect(useSudoStdin).toBe(false);
    expect(setupCmd).toContain('BASE=$(mktemp /tmp/ludash_XXXXXX)');
    expect(setupCmd).toContain('SCRIPT="${BASE}.sh"');
    expect(setupCmd).toContain('LOGFILE="${BASE}.log"');
    expect(setupCmd).toContain('EXITFILE="${BASE}.exit"');
    expect(setupCmd).toContain('rm -f "$BASE"');
    expect(setupCmd).toContain('chmod 700 "$SCRIPT"');
    expect(setupCmd).toContain('nohup sh "$1" "$2" > "$3" 2>&1 < /dev/null &');
    expect(setupCmd).not.toContain('mktemp /tmp/ludash_XXXXXX.sh');
  });

  test("keeps atomic sudo inside detached scripts when a password is provided", () => {
    const command =
      `if [ "$(id -u)" = "0" ]; then apk upgrade; elif command -v sudo >/dev/null 2>&1; then sudo -S -p '' apk upgrade; else apk upgrade; fi 2>&1`;
    const { setupCmd, useSudoStdin } = buildPersistentSetupCommand(
      command,
      true
    );

    expect(useSudoStdin).toBe(true);
    expect(setupCmd).not.toContain("sudo -S -p '' sh -c");
    expect(setupCmd).not.toContain('2>&1 < /dev/null &');
    expect(setupCmd).toContain('STDINFILE="${BASE}.stdin"');
    expect(setupCmd).toContain('mkfifo "$STDINFILE"');
    expect(setupCmd).toContain('chmod 600 "$STDINFILE"');
    expect(setupCmd).toContain('cat > "$4"');
    expect(setupCmd).toContain('rm -f "$4"');
    const encodedScript = setupCmd.match(/printf %b '([^']+)' > "\$SCRIPT"/)?.[1];
    expect(encodedScript).toBeDefined();
    const scriptBody = decodePrintf(encodedScript ?? "");
    expect(scriptBody).toContain("sudo -S -p '' apk upgrade");
  });

  test("uses non-interactive sudo inside detached scripts when no password is provided", () => {
    const command =
      `if [ "$(id -u)" = "0" ]; then apk upgrade; elif command -v sudo >/dev/null 2>&1; then sudo -S -p '' apk upgrade; else apk upgrade; fi 2>&1`;
    const { setupCmd, useSudoStdin } = buildPersistentSetupCommand(
      command,
      false
    );

    expect(useSudoStdin).toBe(false);
    const encodedScript = setupCmd.match(/printf %b '([^']+)' > "\$SCRIPT"/)?.[1];
    expect(encodedScript).toBeDefined();
    const scriptBody = decodePrintf(encodedScript ?? "");
    expect(scriptBody).toContain("sudo -n apk upgrade");
    expect(scriptBody).not.toContain("sudo -S -p '' apk upgrade");
  });

  test("isolates user commands so set -- and exit do not skip exit-file recording", () => {
    const { setupCmd } = buildPersistentSetupCommand(
      "set -- update\nexit 7",
      false
    );

    const encodedScript = setupCmd.match(/printf %b '([^']+)' > "\$SCRIPT"/)?.[1];
    expect(encodedScript).toBeDefined();
    const scriptBody = decodePrintf(encodedScript ?? "");
    expect(scriptBody).toContain("(\nset -- update\nexit 7\n)\nRC=$?");
    expect(scriptBody).toContain('printf "%s" "$RC" > "$1"');
  });
});

describe("buildPersistentSetupCommand without nohup", () => {
  test("starts the script in its own session and records its exit code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ludash-no-nohup-"));
    try {
      // The PATH holds what a stock OpenWrt has: setsid, but neither nohup nor base64.
      for (const tool of ["sh", "cat", "chmod", "mktemp", "rm", "setsid", "uname"]) {
        symlinkSync(execFileSync("sh", ["-c", `command -v ${tool}`]).toString().trim(), join(dir, tool));
      }
      const { setupCmd } = buildPersistentSetupCommand("echo \"it's done\"\nexit 7", false);
      const output = execFileSync("/bin/sh", ["-c", setupCmd], { env: { PATH: dir } }).toString();
      const [, log, exit] = /LOG=(\S+) EXIT=(\S+)/.exec(output) ?? [];
      await vi.waitFor(() => expect(readFileSync(exit, "utf8")).toBe("7"), { timeout: 5000 });
      expect(readFileSync(log, "utf8")).toBe("it's done\n");
      rmSync(log);
      rmSync(exit);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildTailMonitorCommand", () => {
  test("uses a BusyBox-compatible tail monitor", () => {
    const cmd = buildTailMonitorCommand("/tmp/ludash_abc.log", 1234);

    expect(cmd).toContain('tail -n +1 -F "$LOGFILE" 2>/dev/null &');
    expect(cmd).toContain('while kill -0 "$PID"');
    expect(cmd).toContain(" _ '/tmp/ludash_abc.log' '1234'");
    expect(cmd).toContain('kill "$TAILPID" 2>/dev/null || true');
    expect(cmd).not.toContain("tail --pid=");
    expect(cmd).not.toContain("&;");
  });
});

describe("buildTestConnectionFailureMessage", () => {
  test("explains loopback targets when Proxy Jump channel opening fails", () => {
    const message = buildTestConnectionFailureMessage(
      {
        hostname: "localhost",
        proxyJumpSystemId: 17,
      },
      new Error("(SSH) Channel open failure: Connection refused")
    );

    expect(message).toContain("Connection failed: (SSH) Channel open failure: Connection refused");
    expect(message).toContain("localhost is resolved from the jump host");
    expect(message).toContain("Use a host or IP that the jump host can reach instead of loopback");
  });

  test("leaves direct-connection failures unchanged", () => {
    const message = buildTestConnectionFailureMessage(
      {
        hostname: "localhost",
      },
      new Error("(SSH) Channel open failure: Connection refused")
    );

    expect(message).toBe("Connection failed: (SSH) Channel open failure: Connection refused");
  });
});

describe("SSHConnectionManager.runCommand", () => {
  test("closes stdin for non-interactive commands without sudo", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const stream = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      end: (input?: string) => void;
    };
    let endedWith: string | undefined;
    stream.stderr = new EventEmitter();
    stream.end = (input?: string) => {
      endedWith = input;
      queueMicrotask(() => stream.emit("close", 0));
    };

    const conn = new EventEmitter() as EventEmitter & {
      exec: (command: string, callback: (err: Error | null, channel: typeof stream) => void) => void;
    };
    conn.exec = (_command, callback) => {
      callback(null, stream);
    };

    const result = await manager.runCommand(conn as any, "echo ok", 1);

    expect(result.exitCode).toBe(0);
    expect(endedWith).toBeUndefined();
  });

  test("writes the sudo password and then closes stdin", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const stream = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      end: (input?: string) => void;
    };
    let endedWith: string | undefined;
    stream.stderr = new EventEmitter();
    stream.end = (input?: string) => {
      endedWith = input;
      queueMicrotask(() => stream.emit("close", 0));
    };

    const conn = new EventEmitter() as EventEmitter & {
      exec: (command: string, callback: (err: Error | null, channel: typeof stream) => void) => void;
    };
    conn.exec = (_command, callback) => {
      callback(null, stream);
    };

    const result = await manager.runCommand(conn as any, "sudo -S -p '' true", 1, "secret");

    expect(result.exitCode).toBe(0);
    expect(endedWith).toBe("secret\n");
  });

  test("returns a command failure when the SSH connection resets during execution", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const conn = new EventEmitter() as EventEmitter & {
      exec: (command: string, callback: (err: Error | null, stream: EventEmitter & {
        stderr: EventEmitter;
        end: () => void;
      }) => void) => void;
    };
    const stream = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      end: () => void;
    };
    stream.stderr = new EventEmitter();
    stream.end = () => {
      queueMicrotask(() => conn.emit("error", new Error("read ECONNRESET")));
    };
    conn.exec = (_command, callback) => {
      callback(null, stream);
    };

    const result = await manager.runCommand(conn as any, "sudo reboot", 1);

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("ECONNRESET");
  });
});

describe("SSHConnectionManager host-key aggregation", () => {
  test("requires approval of each hop before connecting to the next", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());

    const jumpChallenge = {
      systemId: 1,
      role: "jump" as const,
      host: "jump.local",
      port: 22,
      algorithm: "ssh-ed25519",
      fingerprintSha256: "SHA256:jump",
      rawKey: "anVtcC1rZXk=",
    };
    const targetChallenge = {
      systemId: 2,
      role: "target" as const,
      host: "target.local",
      port: 22,
      algorithm: "ssh-ed25519",
      fingerprintSha256: "SHA256:target",
      rawKey: "dGFyZ2V0LWtleQ==",
    };

    (manager as any).resolveChain = () => [
      {
        systemId: 1,
        role: "jump",
        hostname: "jump.local",
        port: 22,
        username: "root",
        authType: "password",
        hostKeyVerificationEnabled: true,
        trustedHostKey: null,
      },
      {
        systemId: 2,
        role: "target",
        hostname: "target.local",
        port: 22,
        username: "root",
        authType: "password",
        hostKeyVerificationEnabled: true,
        trustedHostKey: null,
      },
    ];

    (manager as any).openForwardStream = async () => ({});

    (manager as any).connectSingleHop = async (
      hop: { role: "jump" | "target" },
      _hopIndex: number,
      _hopCount: number,
      context: { approvedHostKeys?: Array<typeof jumpChallenge | typeof targetChallenge> },
    ) => {
      const approved = context.approvedHostKeys ?? [];
      const hasApproval = (challenge: typeof jumpChallenge | typeof targetChallenge) =>
        approved.some((entry) => (
          entry.role === challenge.role &&
          entry.host === challenge.host &&
          entry.port === challenge.port &&
          (entry.systemId ?? null) === (challenge.systemId ?? null) &&
          entry.rawKey === challenge.rawKey
        ));

      if (hop.role === "jump") {
        if (!hasApproval(jumpChallenge)) {
          throw new HostKeyVerificationError([jumpChallenge]);
        }
        return { end() {} };
      }

      if (!hasApproval(targetChallenge)) {
        throw new HostKeyVerificationError([targetChallenge]);
      }
      return { end() {} };
    };

    (manager as any).runCommand = async () => ({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
    });

    const result = await manager.testConnection(
      {
        hostname: "target.local",
        port: 22,
        proxyJumpSystemId: 1,
      },
      { systemId: 2 }
    );

    expect(result.success).toBe(false);
    expect(result.message).toBe("SSH host key approval required");
    expect(result.hostKeyChallenges).toEqual([jumpChallenge]);

    const next = await manager.testConnection(
      { hostname: "target.local", port: 22, proxyJumpSystemId: 1 },
      { systemId: 2, approvedHostKeys: [jumpChallenge] },
    );
    expect(next.hostKeyChallenges).toEqual([targetChallenge]);
    const approved = await manager.testConnection(
      { hostname: "target.local", port: 22, proxyJumpSystemId: 1 },
      { systemId: 2, approvedHostKeys: [jumpChallenge, targetChallenge] },
    );
    expect(approved.success).toBe(true);
  });
});

describe("SSHConnectionManager ProxyJump forward stream", () => {
  test("times out when the jump host never answers the channel open", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 0.05, 1, getEncryptor());
    let lateCallback: ((err: Error | undefined, stream: unknown) => void) | undefined;
    const lateStream = { closed: false, close() { this.closed = true; } };
    const jumpClient = {
      forwardOut: (
        _srcIP: string,
        _srcPort: number,
        _dstIP: string,
        _dstPort: number,
        callback: (err: Error | undefined, stream: unknown) => void,
      ) => {
        lateCallback = callback;
      },
    };

    await expect(
      (manager as any).openForwardStream(jumpClient, "10.0.0.5", 2222)
    ).rejects.toThrow("Jump host could not reach 10.0.0.5:2222 within 0.05s");

    // A channel that opens after the timeout is closed, not leaked.
    lateCallback?.(undefined, lateStream);
    expect(lateStream.closed).toBe(true);
  });

  test("resolves with the stream when the channel opens in time", async () => {
    initEncryptor(randomBytes(32).toString("base64"));
    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const stream = { close() {} };
    const jumpClient = {
      forwardOut: (
        _srcIP: string,
        _srcPort: number,
        _dstIP: string,
        _dstPort: number,
        callback: (err: Error | undefined, stream: unknown) => void,
      ) => {
        callback(undefined, stream);
      },
    };

    await expect(
      (manager as any).openForwardStream(jumpClient, "10.0.0.5", 2222)
    ).resolves.toBe(stream);
  });
});
