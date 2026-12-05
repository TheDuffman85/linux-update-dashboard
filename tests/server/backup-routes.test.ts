import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { closeDatabase, initDatabase } from "../../server/db";
import { initEncryptor } from "../../server/security";
import * as backupService from "../../server/services/backup-service";
import { openBackup } from "../../server/services/backup-service";

const testConfig = vi.hoisted(() => ({ dbPath: "", encryptionKey: "" }));
vi.mock("../../server/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config")>();
  return { ...actual, config: new Proxy(actual.config, {
    get: (target, prop) => (prop in testConfig ? testConfig[prop as keyof typeof testConfig] : Reflect.get(target, prop)),
  }) };
});

const { default: settingsRoutes } = await import("../../server/routes/settings");

const PASSWORD = "correct horse battery";

function appAs(role: "admin" | "readonly") {
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    c.set("user" as never, { userId: 1, username: role, role } as never);
    await next();
  });
  app.route("/api/settings", settingsRoutes);
  return app;
}

async function downloadBackup(app: Hono, password = PASSWORD) {
  return app.request("/api/settings/backup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
}

function uploadForm(data: Buffer | string, password: string): FormData {
  const form = new FormData();
  form.append("file", new File([typeof data === "string" ? data : new Uint8Array(data)], "backup.ludashbackup"));
  form.append("password", password);
  return form;
}

describe("backup routes", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-backup-routes-"));
    testConfig.dbPath = join(tempDir, "dashboard.db");
    testConfig.encryptionKey = randomBytes(32).toString("base64");
    initEncryptor(testConfig.encryptionKey);
    initDatabase(testConfig.dbPath);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("downloads a backup encrypted with the chosen password", async () => {
    const res = await downloadBackup(appAs("admin"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/attachment; filename="ludash-backup-.*\.ludashbackup"/);
    expect(openBackup(Buffer.from(await res.arrayBuffer()), PASSWORD).manifest.format).toBe(1);
  });

  test("refuses a short password", async () => {
    const res = await downloadBackup(appAs("admin"), "short");
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("weak_password");
  });

  test("refuses backups and restores to everyone else", async () => {
    const app = appAs("readonly");
    expect((await downloadBackup(app)).status).toBe(403);
    expect((await app.request("/api/settings/backup/restore")).status).toBe(403);
    expect((await app.request("/api/settings/backup/restore", { method: "POST", body: uploadForm("x", PASSWORD) })).status).toBe(403);
    expect((await app.request("/api/settings/backup/restore", { method: "PUT", body: "{}" })).status).toBe(403);
    expect((await app.request("/api/settings/backup/restore", { method: "DELETE" })).status).toBe(403);
  });

  test("opens an upload with its password, then restores the chosen parts", async () => {
    const app = appAs("admin");
    const backup = Buffer.from(await (await downloadBackup(app)).arrayBuffer());
    expect(await (await app.request("/api/settings/backup/restore")).json()).toEqual({ pending: null, lastRestore: null });

    const wrong = await app.request("/api/settings/backup/restore", { method: "POST", body: uploadForm(backup, "wrong password") });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).code).toBe("wrong_password");

    const uploaded = await app.request("/api/settings/backup/restore", { method: "POST", body: uploadForm(backup, PASSWORD) });
    expect(uploaded.status).toBe(200);
    expect((await uploaded.json()).pending).toMatchObject({ parts: null, summary: { counts: { users: 0 } } });

    const chosen = await app.request("/api/settings/backup/restore", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parts: ["systems", "settings"] }),
    });
    expect((await chosen.json()).pending.parts).toEqual(["systems", "settings"]);
    expect((await (await app.request("/api/settings/backup/restore")).json()).pending.parts).toEqual(["systems", "settings"]);

    expect(await (await app.request("/api/settings/backup/restore", { method: "DELETE" })).json()).toEqual({ pending: null });
    expect((await (await app.request("/api/settings/backup/restore")).json()).pending).toBeNull();
  });

  test("restarts to restore right away, once the parts are chosen", async () => {
    const app = appAs("admin");
    const apply = () => app.request("/api/settings/backup/restore/apply", { method: "POST" });
    const notChosen = await apply();
    expect(notChosen.status).toBe(400);
    expect((await notChosen.json()).code).toBe("no_pending_restore");

    const backup = Buffer.from(await (await downloadBackup(app)).arrayBuffer());
    await app.request("/api/settings/backup/restore", { method: "POST", body: uploadForm(backup, PASSWORD) });
    await app.request("/api/settings/backup/restore", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parts: ["settings"] }),
    });

    // Without a server to restart, it says so.
    backupService.setRestartHandler(null);
    expect((await apply()).status).toBe(500);

    let restarted = 0;
    backupService.setRestartHandler(async () => {
      restarted += 1;
    });
    try {
      const res = await apply();
      expect(res.status).toBe(202);
      expect(backupService.isRestoring()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(restarted).toBe(1);
      expect(backupService.isRestoring()).toBe(false);
    } finally {
      backupService.setRestartHandler(null);
    }
  });

  test("explains why an upload cannot be restored", async () => {
    const app = appAs("admin");
    const notABackup = await app.request("/api/settings/backup/restore", { method: "POST", body: uploadForm("nope", PASSWORD) });
    expect(notABackup.status).toBe(400);
    expect((await notABackup.json()).code).toBe("invalid_archive");

    const noUpload = await app.request("/api/settings/backup/restore", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parts: ["systems"] }),
    });
    expect(noUpload.status).toBe(400);
    expect((await noUpload.json()).code).toBe("no_pending_restore");
  });
});
