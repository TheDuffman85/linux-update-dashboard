import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import type { EventEmitter } from "events";

type Scenario = (conn: EventEmitter & { end(): void }, config: Record<string, unknown>) => void;

const fake = vi.hoisted(() => ({
  scenario: null as Scenario | null,
  configs: [] as Record<string, unknown>[],
}));

vi.mock("ssh2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ssh2") & { default: typeof import("ssh2") }>();
  const { EventEmitter } = await import("events");
  class FakeClient extends EventEmitter {
    connect(config: Record<string, unknown>) {
      fake.configs.push(config);
      queueMicrotask(() => fake.scenario?.(this as never, config));
    }
    forwardOut(_src: string, _port: number, _dst: string, _dstPort: number, done: (err: null, channel: object) => void) {
      done(null, {});
    }
    end() {}
  }
  return { ...actual, default: { ...actual.default, Client: FakeClient } };
});

const { getEncryptor, initEncryptor } = await import("../../server/security");
const { closeDatabase, getDb, initDatabase } = await import("../../server/db");
const { systems } = await import("../../server/db/schema");
const { createCredential, updateCredential } = await import("../../server/services/credential-service");
const { createSystem, DuplicateSystemConnectionError } = await import("../../server/services/system-service");
const { rebootSystem } = await import("../../server/services/update-service");
const {
  buildAuthenticationTimeoutMessage,
  initSSHManager,
  normalizeServerBanner,
} = await import("../../server/ssh/connection");

function sshError(message: string, level: string): Error & { level: string } {
  return Object.assign(new Error(message), { level });
}

function createManager() {
  initEncryptor(randomBytes(32).toString("base64"));
  return initSSHManager(1, 30, 10, getEncryptor());
}

function directSystem() {
  return {
    hostname: "100.101.101.104",
    port: 22,
    username: "nick",
    authType: "password",
    encryptedPassword: getEncryptor().encrypt("secret"),
    hostKeyVerificationEnabled: false,
  };
}

const TAILSCALE_BANNER =
  "# Tailscale SSH requires an additional check.\r\n" +
  "# To authenticate, visit: https://login.tailscale.com/a/abc123\r\n";

describe("SSH with stored credentials", () => {
  beforeEach(() => {
    initDatabase(":memory:");
    fake.configs = [];
    fake.scenario = (conn) => conn.emit("ready");
  });

  afterEach(() => {
    closeDatabase();
  });

  test("reboots with the current username and password after editing a shared credential", async () => {
    const manager = createManager();
    const credentialId = createCredential({
      name: "Ops", kind: "usernamePassword", payload: { username: "old", password: "original" },
    });
    const id = createSystem({ name: "Test", hostname: "test.local", port: 22, credentialId });
    updateCredential(credentialId, { name: "Ops", payload: { username: "new", password: "replacement" } });
    const run = vi.spyOn(manager, "runCommand").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });

    expect((await rebootSystem(id)).success).toBe(true);
    expect(fake.configs).toMatchObject([{ username: "new", password: "replacement" }]);
    expect(run).toHaveBeenCalledWith(
      expect.anything(), expect.stringContaining("reboot"), 30, "replacement", expect.any(Function), expect.anything(),
    );
  });

  test("uses each hop's assigned login even with stale usernames, auth types and inline secrets", async () => {
    const manager = createManager();
    const jumpCredential = createCredential({
      name: "Jump", kind: "usernamePassword", payload: { username: "jump", password: "jump-password" },
    });
    const proxyJumpSystemId = createSystem({
      name: "Jump", hostname: "jump.local", port: 22, credentialId: jumpCredential,
    });
    getDb().update(systems).set({ username: "stale", encryptedPassword: getEncryptor().encrypt("old") }).run();
    const credentialId = createCredential({
      name: "Target", kind: "sshKey", payload: { username: "target", privateKey: "test-key", passphrase: "pass" },
    });
    const conn = await manager.connect({ ...directSystem(), proxyJumpSystemId, credentialId });
    manager.disconnect(conn);

    expect(fake.configs).toMatchObject([
      { username: "jump", password: "jump-password" },
      { username: "target", privateKey: "test-key", passphrase: "pass" },
    ]);
    expect(fake.configs[1]).not.toHaveProperty("password");
  });

  test("refuses a stale login that would duplicate another system", async () => {
    const manager = createManager();
    const credentialId = createCredential({
      name: "Ops", kind: "usernamePassword", payload: { username: "current", password: "example" },
    });
    const target = { ...directSystem(), credentialId };
    createSystem({ name: "Existing", hostname: target.hostname, port: target.port, credentialId });
    const stale = getDb().insert(systems).values({
      name: "Stale", hostname: target.hostname, username: target.username, credentialId,
    }).returning().get();
    await expect(manager.connect(stale)).rejects.toThrow(DuplicateSystemConnectionError);
    expect(fake.configs).toEqual([]);
  });

  test("rejects an invalid credential reference without trying inline secrets", async () => {
    const manager = createManager();
    await expect(manager.connect({ ...directSystem(), credentialId: 123 }))
      .rejects.toThrow("assigned credential");
    expect(fake.configs).toEqual([]);
  });
});

describe("normalizeServerBanner", () => {
  test("keeps line breaks and strips terminal control sequences", () => {
    expect(normalizeServerBanner("\x1b[1mWelcome\x1b[0m\r\nline\x07 two\r\n")).toBe(
      "Welcome\nline two"
    );
  });

  test("ignores empty or non-string banners", () => {
    expect(normalizeServerBanner(" \r\n ")).toBeUndefined();
    expect(normalizeServerBanner(undefined)).toBeUndefined();
  });

  test("redacts secrets and caps the length", () => {
    expect(normalizeServerBanner("token=abc")).toBe("token=***");
    const long = normalizeServerBanner("x".repeat(5000));
    expect(long?.length).toBe(1001);
    expect(long?.endsWith("…")).toBe(true);
  });
});

describe("SSHConnectionManager connect attempt diagnostics", () => {
  beforeEach(() => {
    fake.scenario = null;
    fake.configs = [];
  });

  test("reports a stalled login after a completed handshake and surfaces the banner", async () => {
    const manager = createManager();
    fake.scenario = (conn) => {
      conn.emit("handshake", {});
      conn.emit("banner", TAILSCALE_BANNER);
      conn.emit("error", sshError("Timed out while waiting for handshake", "client-timeout"));
    };

    const result = await manager.testConnection(directSystem());

    expect(result.success).toBe(false);
    expect(result.message).toBe(
      `Connection failed: ${buildAuthenticationTimeoutMessage(30)}`
    );
    expect(result.serverBanner).toBe(
      "# Tailscale SSH requires an additional check.\n" +
        "# To authenticate, visit: https://login.tailscale.com/a/abc123"
    );
    expect(result.debugRef).toBeTruthy();
  });

  test("keeps the original timeout message when the handshake never completed", async () => {
    const manager = createManager();
    fake.scenario = (conn) => {
      conn.emit("error", sshError("Timed out while waiting for handshake", "client-timeout"));
    };

    const result = await manager.testConnection(directSystem());

    expect(result.message).toBe("Connection failed: Timed out while waiting for handshake");
    expect(result.serverBanner).toBeUndefined();
  });

  // ssh2 emits a second error when the socket closes before the server's SSH
  // header arrived. Unhandled, it would end the whole dashboard process.
  test.each([
    ["a handshake timeout", "Timed out while waiting for handshake", "client-timeout"],
    ["a connection reset", "read ECONNRESET", "client-socket"],
  ])("survives the second ssh2 error after %s", async (_case, message, level) => {
    const manager = createManager();
    let emitLateError: (() => void) | undefined;
    fake.scenario = (conn) => {
      emitLateError = () => {
        conn.emit("error", sshError("Connection lost before handshake", "protocol"));
      };
      conn.emit("error", sshError(message, level));
    };

    const result = await manager.testConnection(directSystem());

    expect(result.message).toBe(`Connection failed: ${message}`);
    expect(emitLateError).toBeDefined();
    expect(emitLateError).not.toThrow();
  });

  test("includes the banner with authentication failures", async () => {
    const manager = createManager();
    fake.scenario = (conn) => {
      conn.emit("handshake", {});
      conn.emit("banner", "Authorized users only\n");
      conn.emit(
        "error",
        sshError("All configured authentication methods failed", "client-authentication")
      );
    };

    const result = await manager.testConnection(directSystem());

    expect(result.message).toBe("Permission denied (check credentials)");
    expect(result.serverBanner).toBe("Authorized users only");
  });
});
