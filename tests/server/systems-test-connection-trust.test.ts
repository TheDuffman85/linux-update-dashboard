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
import systemsRoutes from "../../server/routes/systems";

describe("systems test-connection trust flow", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-system-test-connection-trust-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("returns a trust challenge and persists approved host keys on retry", async () => {
    const db = getDb();
    const credentialId = db.insert(credentials).values({
      name: "Ops password",
      kind: "usernamePassword",
      payload: JSON.stringify({
        username: "ops",
        password: "encrypted-password",
      }),
    }).returning({ id: credentials.id }).get().id;
    const systemId = db.insert(systems).values({
      name: "Ops",
      hostname: "host.example",
      port: 22,
      credentialId,
      authType: "password",
      username: "ops",
      hostKeyVerificationEnabled: 1,
    }).returning({ id: systems.id }).get().id;

    const challenge = {
      systemId,
      role: "target" as const,
      host: "host.example",
      port: 22,
      algorithm: "ssh-ed25519",
      fingerprintSha256: "SHA256:test-fingerprint",
      rawKey: "ZmFrZS1ob3N0LWtleQ==",
    };

    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).testConnection = async (_system: unknown, context: { approvedHostKeys?: unknown[] }) => {
      if (context.approvedHostKeys?.length) {
        return {
          success: true,
          message: "Connection successful",
        };
      }
      return {
        success: false,
        message: "SSH host key approval required",
        hostKeyChallenges: [challenge],
      };
    };
    (sshManager as any).connect = async () => {
      throw new Error("skip detection");
    };

    const app = new Hono();
    app.route("/api/systems", systemsRoutes);

    const firstRes = await app.request("/api/systems/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hostname: "host.example",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: true,
        systemId,
      }),
    });

    expect(firstRes.status).toBe(200);
    const firstBody = await firstRes.json();
    expect(firstBody.hostKeyChallenges).toEqual([challenge]);
    expect(firstBody.trustChallengeToken).toEqual(expect.any(String));

    const secondRes = await app.request("/api/systems/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hostname: "host.example",
        port: 22,
        credentialId,
        hostKeyVerificationEnabled: true,
        systemId,
        trustChallengeToken: firstBody.trustChallengeToken,
        approvedHostKeys: [challenge],
      }),
    });

    expect(secondRes.status).toBe(200);
    const secondBody = await secondRes.json();
    expect(secondBody.success).toBe(true);
    expect(secondBody.validatedConfigToken).toEqual(expect.any(String));

    const updatedSystem = db.select().from(systems).where(eq(systems.id, systemId)).get();
    expect(updatedSystem?.trustedHostKeyFingerprintSha256).toBe(
      challenge.fingerprintSha256
    );
    expect(updatedSystem?.trustedHostKeyAlgorithm).toBe(challenge.algorithm);
  });

  describe("approving keys", () => {
    let app: Hono;
    let credentialId: number;

    const insertSystem = (hostname: string) => getDb().insert(systems).values({
      name: hostname, hostname, port: 22, credentialId, authType: "password", username: "ops",
      hostKeyVerificationEnabled: 1, trustedHostKey: "b2xk", trustedHostKeyFingerprintSha256: "SHA256:old",
    }).returning({ id: systems.id }).get().id;
    const getTrustedKey = (id: number) =>
      getDb().select().from(systems).where(eq(systems.id, id)).get()?.trustedHostKey;
    const send = async (method: string, path: string, body: unknown) => {
      const res = await app.request(`/api/systems${path}`, {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    const challengeFor = (systemId: number, host: string) => ({
      systemId, role: "target" as const, host, port: 22,
      algorithm: "ssh-ed25519", fingerprintSha256: "SHA256:new", rawKey: "bmV3",
    });
    const mockChallenge = (challenge: unknown) => {
      const sshManager = initSSHManager(1, 1, 1, getEncryptor());
      (sshManager as any).testConnection = async (_system: unknown, context: { approvedHostKeys?: unknown[] }) =>
        context.approvedHostKeys?.length
          ? { success: true, message: "Connection successful" }
          : { success: false, message: "SSH host key approval required", hostKeyChallenges: [challenge] };
      (sshManager as any).connect = async () => {
        throw new Error("skip detection");
      };
    };

    beforeEach(() => {
      app = new Hono();
      app.route("/api/systems", systemsRoutes);
      credentialId = getDb().insert(credentials).values({
        name: "Ops", kind: "usernamePassword",
        payload: JSON.stringify({ username: "ops", password: getEncryptor().encrypt("secret") }),
      }).returning({ id: credentials.id }).get().id;
    });

    test("refuses keys that were not part of the challenge", async () => {
      const systemId = insertSystem("host.example");
      const other = insertSystem("other.example");
      const challenge = challengeFor(systemId, "host.example");
      mockChallenge(challenge);
      const config = { hostname: "host.example", port: 22, credentialId, systemId };
      const { body } = await send("POST", "/test-connection", config);
      const res = await send("POST", "/test-connection", {
        ...config, trustChallengeToken: body.trustChallengeToken,
        approvedHostKeys: [challenge, challengeFor(other, "other.example")],
      });
      expect(res.status).toBe(400);
      expect(getTrustedKey(systemId)).toBe("b2xk");
      expect(getTrustedKey(other)).toBe("b2xk");
    });

    test.each(["jump", "target"] as const)("refuses a %s key seen on another route", async (role) => {
      const [first, second, jump] = ["first.example", "second.example", "jump.example"].map(insertSystem);
      const route = (proxyJumpSystemId: number) =>
        getDb().update(systems).set({ proxyJumpSystemId }).where(eq(systems.id, jump)).run();
      route(first);
      const systemId = role === "jump" ? jump : insertSystem("host.example");
      const challenge = { ...challengeFor(systemId, role === "jump" ? "jump.example" : "host.example"), role };
      mockChallenge(challenge);
      const config = {
        hostname: "host.example", port: 22, credentialId, proxyJumpSystemId: jump,
        ...(role === "target" ? { systemId } : {}),
      };
      const { body } = await send("POST", "/test-connection", config);
      expect(body.trustChallengeToken).toEqual(expect.any(String));
      const approve = () => send("POST", "/test-connection", {
        ...config, trustChallengeToken: body.trustChallengeToken, approvedHostKeys: [challenge],
      });
      route(second);
      expect((await approve()).status).toBe(400);
      expect(getTrustedKey(systemId)).toBe("b2xk");

      route(first);
      expect((await approve()).body.success).toBe(true);
      expect(getTrustedKey(systemId)).toBe("bmV3");
    });
  });
});
