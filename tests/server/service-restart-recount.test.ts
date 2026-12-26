import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems } from "../../server/db/schema";
import { initEncryptor } from "../../server/security";

describe("service restart recount on startup", () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-service-restart-recount-"));
    dbPath = join(tempDir, "dashboard.db");
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(dbPath);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("brings counts stored by an older version up to date", () => {
    const kvm = JSON.stringify({
      status: "ok", init: "systemd", services: [], managerNeedsReexec: false, sessionProcessCount: 0,
      otherProcesses: [{ pid: 3000, comm: "kvm" }, { pid: 3001, comm: "kvm" }],
    });
    const add = (name: string, values: Partial<typeof systems.$inferInsert>) => getDb().insert(systems).values({
      name, hostname: `${name}.local`, port: 22, username: "root", authType: "password", ...values,
    }).run();
    add("counted", { serviceRestartInfo: kvm });
    add("skipped", { serviceRestartInfo: kvm, serviceRestartSkipPatterns: '["kvm"]', serviceRestartCount: 1 });
    // A scan with missing fields must not keep the dashboard from starting.
    add("incomplete", { serviceRestartInfo: '{"init":"systemd","services":[]}' });
    add("unscanned", {});

    closeDatabase();
    initDatabase(dbPath);

    expect(getDb().select({ name: systems.name, count: systems.serviceRestartCount }).from(systems).all()).toEqual([
      { name: "counted", count: 1 },
      { name: "skipped", count: 0 },
      { name: "incomplete", count: 0 },
      { name: "unscanned", count: 0 },
    ]);
  });
});
