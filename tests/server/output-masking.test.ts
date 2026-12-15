import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems } from "../../server/db/schema";
import { createLogger } from "../../server/logger";
import { getEncryptor, initEncryptor } from "../../server/security";
import { cleanSystemOutput, maskSystemsValue, sanitizeAndMask } from "../../server/services/output-masking";
import { clearActiveOperation, setActiveOperation } from "../../server/services/active-operation-store";
import { forgetSystemSecrets, holdSystemSecrets, rememberedSystemSecrets } from "../../server/services/secret-registry";
import { getSudoPassword, getSystem } from "../../server/services/system-service";

describe("sudo password masking", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-output-masking-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    forgetSystemSecrets();
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function insertSystem(password: string): number {
    return getDb().insert(systems).values({
      name: "Debian",
      hostname: "debian.local",
      port: 22,
      authType: "password",
      username: "root",
      encryptedSudoPassword: getEncryptor().encrypt(password),
    }).returning({ id: systems.id }).get().id;
  }

  function setPassword(systemId: number, password: string): void {
    getDb().update(systems).set({ encryptedSudoPassword: getEncryptor().encrypt(password) })
      .where(eq(systems.id, systemId)).run();
  }

  test("keeps masking the password an operation sent after the credentials change, then forgets it", () => {
    const systemId = insertSystem("old-pass-1");
    setActiveOperation(systemId, { type: "upgrade_all", startedAt: "2026-01-01 00:00:00" });
    // Read to be sent, as an operation does before it starts a command.
    getSudoPassword(getSystem(systemId) as Record<string, unknown>);
    // Changed again and again while it runs: the first password is not pushed out.
    for (let index = 0; index < 6; index += 1) {
      setPassword(systemId, `changed-pass-${index}`);
      getSudoPassword(getSystem(systemId) as Record<string, unknown>);
    }

    expect(cleanSystemOutput(systemId, "echo old-pass-1 changed-pass-5")).toBe("echo *** ***");

    clearActiveOperation(systemId);
    // Nothing is kept once the operation has ended.
    expect(rememberedSystemSecrets(systemId)).toEqual([]);
    expect(cleanSystemOutput(systemId, "echo old-pass-1")).toBe("echo old-pass-1");
  });

  test("keeps the passwords while a job still masks its result after the operation", () => {
    const systemId = insertSystem("job-pass-4");
    const release = holdSystemSecrets(systemId);
    setActiveOperation(systemId, { type: "check", startedAt: "2026-01-01 00:00:00" });
    getSudoPassword(getSystem(systemId) as Record<string, unknown>);
    setPassword(systemId, "new-pass-5");
    clearActiveOperation(systemId);

    expect(cleanSystemOutput(systemId, "job-pass-4")).toBe("***");
    release();
    expect(rememberedSystemSecrets(systemId)).toEqual([]);
  });

  test.each([
    ["first second", 'PASSWORD="first second" done', 'PASSWORD=*** done'],
    ["first second", "PASSWORD=first second done", "PASSWORD=*** done"],
    ["a:b@c", "https://user:a:b@c@host", "https://***:***@host"],
    ["it's =x", "token: it's =x", "token: ***"],
    // A password that is a keyword still lets the pattern hide the value after it.
    ["password", "password=hunter22", "***=***"],
    ["first second", "echo first second", "echo ***"],
  ])("sanitizes around the password %j without leaving part of it", (password, text, expected) => {
    expect(sanitizeAndMask(text, [password])).toBe(expected);
  });

  test.each([
    // A password that is the `@` ending URL credentials must not let them through.
    ["@", "https://user:remote-secret@host", "https://***:******host"],
    [":", "https://user:remote-secret@host token: abc", "https***//*********@host token*** ***"],
    // A stand-in that would end a quoted value early keeps the whole value hidden.
    ['"ab', 'PASSWORD="ab cd" done', "PASSWORD=*** done"],
    // A stand-in for the space between two fields must not join them into one value.
    [" token", "TOKEN=abc token: hunter22", "TOKEN=******: ***"],
    [" ", "TOKEN=abc token: hunter22", "TOKEN=***"],
  ])("keeps what the sanitizer hides around the password %j", (password, text, expected) => {
    const result = sanitizeAndMask(text, [password]);
    expect(result).toBe(expected);
    for (const hidden of ["remote-secret", "abc", "cd", "hunter22"]) expect(result).not.toContain(hidden);
  });

  test("leaves the stand-in character alone when the output had it", () => {
    expect(sanitizeAndMask("icon \uFDD0 first second", ["first second"])).toBe("icon \uFDD0 ***");
  });

  test("masks only free text in a result, not its status or ids", () => {
    const systemId = insertSystem("success");

    expect(maskSystemsValue([systemId], {
      status: "success",
      pkgManager: "success",
      output: "success",
      error: null,
      nested: { message: "it was a success", state: "success" },
    })).toEqual({
      status: "success",
      pkgManager: "success",
      output: "***",
      error: null,
      nested: { message: "it was a ***", state: "success" },
    });
  });

  test("masks log entries about a system, at any depth", () => {
    const systemId = insertSystem("log-pass-3");
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", writeStderr: (line) => lines.push(line), writeStdout: (line) => lines.push(line) });

    logger.warn("System update check failed", { systemId, error: "sudo: log-pass-3 rejected", detail: { output: ["log-pass-3"] } });
    // An entry about no system is written as it is.
    logger.info("Unrelated", { note: "log-pass-3" });

    expect(JSON.parse(lines[0])).toMatchObject({ error: "sudo: *** rejected", detail: { output: ["***"] } });
    expect(JSON.parse(lines[1]).note).toBe("log-pass-3");
  });
});
