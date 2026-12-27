import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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

    test("keeps a new system's approved key when its connection is tested again", async () => {
      const { systemId: _, ...challenge } = challengeFor(0, "new.example");
      const sshManager = initSSHManager(1, 1, 1, getEncryptor());
      (sshManager as any).testConnection = async (
        system: { trustedHostKey: string | null },
        context: { approvedHostKeys?: { rawKey: string }[] },
      ) => [system.trustedHostKey, ...(context.approvedHostKeys ?? []).map((key) => key.rawKey)].includes(challenge.rawKey)
        ? { success: true, message: "Connection successful" }
        : { success: false, message: "SSH host key approval required", hostKeyChallenges: [challenge] };
      (sshManager as any).connect = async () => {
        throw new Error("skip detection");
      };
      const config = { hostname: "new.example", port: 22, credentialId, hostKeyVerificationEnabled: true };
      const testAgain = (extra: object) => send("POST", "/test-connection", { ...config, ...extra });

      const { trustChallengeToken } = (await testAgain({})).body;
      const approved = (await testAgain({ trustChallengeToken, approvedHostKeys: [challenge] })).body.validatedConfigToken;
      const again = (await testAgain({ validatedConfigToken: approved })).body;
      expect(again.success).toBe(true);

      // It is only good for the connection it was approved for, and not without the token.
      expect((await testAgain({ validatedConfigToken: approved, port: 2222 })).body.hostKeyChallenges).toHaveLength(1);
      expect((await testAgain({ validatedConfigToken: "unknown" })).body.hostKeyChallenges).toHaveLength(1);
      expect((await testAgain({})).body.hostKeyChallenges).toHaveLength(1);
      expect((await testAgain({ validatedConfigToken: 1 })).status).toBe(400);

      const created = await send("POST", "", {
        ...config, name: "New", validatedConfigToken: again.validatedConfigToken, checkForUpdates: false,
      });
      expect(created.status).toBe(201);
      expect(getTrustedKey(created.body.id)).toBe(challenge.rawKey);
    });

    describe("for a saved system", () => {
      let systemId: number;
      const connection = (hostname: string) =>
        ({ hostname, port: 22, credentialId, systemId, hostKeyVerificationEnabled: true });
      const trusted = (hostname: string) => {
        const challenge = challengeFor(systemId, hostname);
        const sshManager = initSSHManager(1, 1, 1, getEncryptor());
        (sshManager as any).testConnection = async (
          system: { trustedHostKey: string | null }, context: { approvedHostKeys?: unknown[] },
        ) => loginWorks && (system.trustedHostKey === challenge.rawKey || context.approvedHostKeys?.length)
          ? { success: true, message: "Connection successful" }
          : context.approvedHostKeys?.length
            ? { success: false, message: "Authentication failed" }
            : { success: false, message: "SSH host key approval required", hostKeyChallenges: [challenge] };
        (sshManager as any).connect = async () => {
          throw new Error("skip detection");
        };
        return challenge;
      };
      const approve = async (hostname: string) => {
        const challenge = trusted(hostname);
        const { trustChallengeToken } = (await send("POST", "/test-connection", connection(hostname))).body;
        return (await send("POST", "/test-connection", {
          ...connection(hostname), trustChallengeToken, approvedHostKeys: [challenge],
        })).body;
      };
      let loginWorks: boolean;

      beforeEach(() => {
        loginWorks = true;
        systemId = insertSystem("host.example");
      });

      test("does not accept a key again that was revoked", async () => {
        const { validatedConfigToken, hostKeyApproval } = await approve("host.example");
        expect(hostKeyApproval).toBe("stored");
        expect(getTrustedKey(systemId)).toBe("bmV3");
        await send("POST", `/${systemId}/revoke-host-key`, {});

        const again = await send("POST", "/test-connection", { ...connection("host.example"), validatedConfigToken });
        expect(again.body.hostKeyChallenges).toHaveLength(1);
        const saved = await send("PUT", `/${systemId}`, { ...connection("host.example"), name: "host", validatedConfigToken });
        expect(saved.status).toBe(200);
        expect(getTrustedKey(systemId)).toBeNull();
      });

      test("stores the key of another address only when it is saved", async () => {
        const { validatedConfigToken, hostKeyApproval } = await approve("other.example");
        expect(hostKeyApproval).toBe("pending");
        expect(getTrustedKey(systemId)).toBe("b2xk");

        const again = (await send("POST", "/test-connection", { ...connection("other.example"), validatedConfigToken })).body;
        expect(again).toMatchObject({ success: true, hostKeyApproval: "pending" });
        await send("PUT", `/${systemId}`, {
          ...connection("other.example"), name: "host", validatedConfigToken: again.validatedConfigToken,
        });
        expect(getTrustedKey(systemId)).toBe("bmV3");
      });

      test("says when an approved key was not kept because the login failed", async () => {
        loginWorks = false;
        const lost = await approve("other.example");
        expect(lost.success).toBe(false);
        expect(lost).not.toHaveProperty("hostKeyApproval");
        expect(lost).not.toHaveProperty("validatedConfigToken");
        // The one of the saved address is stored whether or not the login works.
        expect((await approve("host.example")).hostKeyApproval).toBe("stored");
      });

      test("a duplicate at the same address takes over its key, one elsewhere does not", async () => {
        const duplicate = async (hostname: string, port: number) => (await send("POST", "", {
          name: "Copy", hostname, port, credentialId, sourceSystemId: systemId, proxyJumpSystemId: insertSystem(`jump-${hostname}`),
          hostKeyVerificationEnabled: true, checkForUpdates: false,
        })).body.id;
        expect(getTrustedKey(await duplicate("host.example", 22))).toBe("b2xk");
        expect(getTrustedKey(await duplicate("copy.example", 22))).toBeNull();
      });
    });

    test.each(["true", null, 0])("refuses %j for host key verification instead of turning it off", async (value) => {
      const testConnection = vi.fn();
      (initSSHManager(1, 1, 1, getEncryptor()) as any).testConnection = testConnection;
      const res = await send("POST", "/test-connection", {
        hostname: "new.example", port: 22, credentialId, hostKeyVerificationEnabled: value,
      });
      expect(res.status).toBe(400);
      expect(testConnection).not.toHaveBeenCalled();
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
      if (role === "target") getDb().update(systems).set({ proxyJumpSystemId: jump }).where(eq(systems.id, systemId)).run();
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
