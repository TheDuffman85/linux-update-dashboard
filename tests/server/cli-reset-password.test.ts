import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import BetterSqlite3 from "better-sqlite3";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase, openExistingDatabase } from "../../server/db";
import { settings, users, webauthnCredentials } from "../../server/db/schema";
import { hashPassword, validatePassword, verifyPassword } from "../../server/auth/password";
import { getPasswordLoginState, resetAuthConfig } from "../../server/auth/auth-config";
import { createLocalUser } from "../../server/services/user-service";
import { parseCliArgs } from "../../server/cli/args";
import {
  generateTemporaryPassword,
  listUsersCommand,
  resetPasswordCommand,
} from "../../server/cli/commands";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    out,
    err,
  };
}

function temporaryPasswordFrom(lines: string[]): string {
  const line = lines.find((entry) => entry.includes("Temporary password:"));
  return line!.split("Temporary password:")[1].trim();
}

function setSetting(key: string, value: string) {
  getDb()
    .insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
}

function getUser(id: number) {
  return getDb().select().from(users).where(eq(users.id, id)).get()!;
}

const reset = (username: string, flags: Partial<{ resetMfa: boolean; enablePasswordLogin: boolean }> = {}) => ({
  username,
  resetMfa: false,
  enablePasswordLogin: false,
  ...flags,
});

describe("command-line password reset", () => {
  let tempDir: string;
  let adminId: number;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-cli-"));
    initDatabase(join(tempDir, "dashboard.db"));
    resetAuthConfig();
    adminId = createLocalUser({
      username: "admin",
      passwordHash: await hashPassword("Forgotten1"),
      role: "admin",
      passwordChangeRequired: false,
    })!.id;
  });

  afterEach(() => {
    closeDatabase();
    resetAuthConfig();
    delete process.env.LUDASH_PASSWORD_LOGIN_ENABLED;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("sets a temporary password that must be changed and ends existing sessions", async () => {
    const before = getUser(adminId);
    const { io, out, err } = capture();

    expect(await resetPasswordCommand(reset("admin"), io)).toBe(0);
    expect(err).toEqual([]);

    const after = getUser(adminId);
    const password = temporaryPasswordFrom(out);
    expect(await verifyPassword(password, after.passwordHash!)).toBe(true);
    expect(await verifyPassword("Forgotten1", after.passwordHash!)).toBe(false);
    expect(after.passwordChangeRequired).toBe(1);
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
  });

  test("keeps second factors unless asked to remove them", async () => {
    getDb().update(users).set({ totpEnabled: 1, totpSecret: "secret" }).where(eq(users.id, adminId)).run();
    getDb().insert(webauthnCredentials).values({ userId: adminId, credentialId: "key", publicKey: "pk" }).run();

    const kept = capture();
    expect(await resetPasswordCommand(reset("admin"), kept.io)).toBe(0);
    expect(getUser(adminId).totpEnabled).toBe(1);
    expect(kept.out.join("\n")).toContain("--reset-mfa");

    const removed = capture();
    expect(await resetPasswordCommand(reset("admin", { resetMfa: true }), removed.io)).toBe(0);
    expect(getUser(adminId)).toMatchObject({ totpEnabled: 0, totpSecret: null });
    expect(getDb().select().from(webauthnCredentials).all()).toEqual([]);
  });

  test("refuses unknown, SSO-only and disabled accounts without changing anything", async () => {
    getDb().insert(users).values({ username: "sso", authProvider: "oidc", oidcIssuer: "https://idp", oidcSubject: "s" }).run();
    const disabledId = createLocalUser({
      username: "gone",
      passwordHash: await hashPassword("Password1"),
      role: "admin",
      passwordChangeRequired: false,
    })!.id;
    getDb().update(users).set({ disabled: 1 }).where(eq(users.id, disabledId)).run();
    const before = getDb().select().from(users).all();

    for (const username of ["nobody", "sso", "gone"]) {
      const { io, out, err } = capture();
      expect(await resetPasswordCommand(reset(username), io)).toBe(1);
      expect(out).toEqual([]);
      expect(err).toHaveLength(1);
    }
    expect(getDb().select().from(users).all()).toEqual(before);
  });

  test("warns when password login is off and can turn it back on", async () => {
    setSetting("oidc_issuer", "https://idp.example.com");
    setSetting("oidc_client_id", "dashboard");
    setSetting("disable_password_login", "true");
    expect(getPasswordLoginState().disabled).toBe(true);

    const warned = capture();
    expect(await resetPasswordCommand(reset("admin"), warned.io)).toBe(0);
    expect(warned.out.join("\n")).toContain("--enable-password-login");
    expect(getPasswordLoginState().disabled).toBe(true);

    const enabled = capture();
    expect(await resetPasswordCommand(reset("admin", { enablePasswordLogin: true }), enabled.io)).toBe(0);
    expect(enabled.out.join("\n")).not.toContain("Warning");
    expect(getPasswordLoginState().disabled).toBe(false);
  });

  test("does not override password login pinned by the environment", async () => {
    process.env.LUDASH_PASSWORD_LOGIN_ENABLED = "false";
    resetAuthConfig();
    setSetting("oidc_issuer", "https://idp.example.com");
    setSetting("oidc_client_id", "dashboard");
    const before = getUser(adminId);

    const { io, err } = capture();
    expect(await resetPasswordCommand(reset("admin", { enablePasswordLogin: true }), io)).toBe(1);
    expect(err.join("\n")).toContain("LUDASH_PASSWORD_LOGIN_ENABLED");
    expect(getUser(adminId)).toEqual(before);
  });

  test("lists accounts with their sign-in methods", async () => {
    getDb().update(users).set({ totpEnabled: 1, totpSecret: "secret" }).where(eq(users.id, adminId)).run();
    getDb().insert(users).values({ username: "sso", authProvider: "oidc", role: "read-only" }).run();

    const { io, out } = capture();
    expect(listUsersCommand(io)).toBe(0);
    expect(out[0]).toMatch(/^USERNAME\s+ROLE\s+SIGN-IN\s+STATUS$/);
    expect(out.find((line) => line.startsWith("admin"))).toMatch(/admin\s+password, TOTP\s+enabled/);
    expect(out.find((line) => line.startsWith("sso"))).toMatch(/read-only\s+SSO\s+enabled/);
    expect(out.at(-1)).toBe("Password login: enabled");
  });
});

describe("temporary passwords", () => {
  test("always meet the password rules", () => {
    const passwords = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const password = generateTemporaryPassword();
      expect(validatePassword(password)).toBeNull();
      expect(password).toHaveLength(20);
      passwords.add(password);
    }
    expect(passwords.size).toBe(200);
  });
});

describe("command-line arguments", () => {
  test("parses commands and options", () => {
    expect(parseCliArgs([])).toEqual({ command: "help" });
    expect(parseCliArgs(["list-users"])).toEqual({ command: "list-users" });
    expect(parseCliArgs(["reset-password", "admin", "--reset-mfa"])).toEqual({
      command: "reset-password",
      username: "admin",
      resetMfa: true,
      enablePasswordLogin: false,
    });
    // pnpm run cli -- <command> passes the separator on.
    expect(parseCliArgs(["--", "reset-password", "admin", "--enable-password-login"])).toEqual({
      command: "reset-password",
      username: "admin",
      resetMfa: false,
      enablePasswordLogin: true,
    });
  });

  test("rejects unknown commands, options and missing usernames", () => {
    expect(parseCliArgs(["reset"])).toHaveProperty("error");
    expect(parseCliArgs(["reset-password"])).toHaveProperty("error");
    expect(parseCliArgs(["reset-password", "a", "b"])).toHaveProperty("error");
    expect(parseCliArgs(["reset-password", "admin", "--force"])).toHaveProperty("error");
    expect(parseCliArgs(["list-users", "--reset-mfa"])).toHaveProperty("error");
  });
});

describe("opening an existing database", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-cli-db-"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("refuses a missing or never set up database", () => {
    expect(() => openExistingDatabase(join(tempDir, "missing.db"))).toThrow();

    const emptyPath = join(tempDir, "empty.db");
    new BetterSqlite3(emptyPath).close();
    expect(() => openExistingDatabase(emptyPath)).toThrow(/Start the dashboard once/);
  });

  test("opens a database the server set up", () => {
    const dbPath = join(tempDir, "dashboard.db");
    initDatabase(dbPath);
    closeDatabase();

    openExistingDatabase(dbPath);
    expect(getDb().select().from(users).all()).toEqual([]);
  });
});
