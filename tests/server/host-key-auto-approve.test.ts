import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import ssh2, { type Client } from "ssh2";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { getSystem } from "../../server/services/system-service";
import {
  initSSHManager,
  isHostKeyAutoApproveEnabled,
} from "../../server/ssh/connection";

const HOST_KEY = Buffer.from("rebuilt-container-host-key");

function stubConnectWithHostKey(key: Buffer) {
  vi.spyOn(ssh2.Client.prototype, "connect").mockImplementation(function (
    this: Client,
    options,
  ) {
    queueMicrotask(() => {
      if ((options.hostVerifier as (key: Buffer) => boolean)(key)) this.emit("ready");
      else this.emit("error", new Error("Host denied"));
    });
    return this;
  });
}

describe("isHostKeyAutoApproveEnabled", () => {
  test("needs both test mode and the opt-in", () => {
    expect(isHostKeyAutoApproveEnabled({})).toBe(false);
    expect(
      isHostKeyAutoApproveEnabled({ LUDASH_TEST_AUTO_APPROVE_HOST_KEYS: "true" }),
    ).toBe(false);
    expect(isHostKeyAutoApproveEnabled({ LUDASH_TEST_MODE: "true" })).toBe(false);
    expect(
      isHostKeyAutoApproveEnabled({
        LUDASH_TEST_MODE: "true",
        LUDASH_TEST_AUTO_APPROVE_HOST_KEYS: "true",
      }),
    ).toBe(true);
  });

  test("is never on in production", () => {
    expect(
      isHostKeyAutoApproveEnabled({
        NODE_ENV: "production",
        LUDASH_TEST_MODE: "true",
        LUDASH_TEST_AUTO_APPROVE_HOST_KEYS: "true",
      }),
    ).toBe(false);
  });
});

describe("host key auto-approve in test mode", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-host-key-auto-approve-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function insertSystem(trustedHostKey: string | null) {
    return getDb()
      .insert(systems)
      .values({
        name: "Test container",
        hostname: "ludash-test.invalid",
        port: 22,
        authType: "password",
        username: "root",
        encryptedPassword: getEncryptor().encrypt("pw"),
        hostKeyVerificationEnabled: 1,
        trustedHostKey,
      })
      .returning()
      .get();
  }

  test("still asks for approval without the opt-in", async () => {
    vi.stubEnv("LUDASH_TEST_MODE", "true");
    const system = insertSystem(null);
    stubConnectWithHostKey(HOST_KEY);

    const result = await initSSHManager(1, 1, 1, getEncryptor()).testConnection(system, {
      systemId: system.id,
    });

    expect(result.success).toBe(false);
    expect(result.hostKeyChallenges).toHaveLength(1);
    expect(getSystem(system.id)?.trustedHostKey).toBeNull();
  });

  test("trusts and stores a changed host key", async () => {
    vi.stubEnv("LUDASH_TEST_MODE", "true");
    vi.stubEnv("LUDASH_TEST_AUTO_APPROVE_HOST_KEYS", "true");
    const system = insertSystem(Buffer.from("old-key").toString("base64"));
    stubConnectWithHostKey(HOST_KEY);

    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const conn = await manager.connect(system, { systemId: system.id });
    manager.disconnect(conn);

    const stored = getSystem(system.id);
    expect(stored?.trustedHostKey).toBe(HOST_KEY.toString("base64"));
    expect(stored?.trustedHostKeyFingerprintSha256).toMatch(/^SHA256:/);
    expect(stored?.hostKeyTrustedAt).toBeTruthy();
  });

  test("does not store a key for an address the system is not saved with", async () => {
    vi.stubEnv("LUDASH_TEST_MODE", "true");
    vi.stubEnv("LUDASH_TEST_AUTO_APPROVE_HOST_KEYS", "true");
    const system = insertSystem(null);
    stubConnectWithHostKey(HOST_KEY);

    const manager = initSSHManager(1, 1, 1, getEncryptor());
    const conn = await manager.connect(
      { ...system, hostname: "edited-not-saved.invalid" },
      { systemId: system.id },
    );
    manager.disconnect(conn);

    expect(getSystem(system.id)?.trustedHostKey).toBeNull();
  });
});
