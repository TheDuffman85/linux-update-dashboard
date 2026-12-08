import { afterEach, beforeEach, describe, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { closeDatabase, initDatabase } from "../../server/db";
import { initEncryptor } from "../../server/security";
import { createCustomLink, listCustomLinks } from "../../server/services/custom-link-service";

describe("custom link order migration", () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-custom-links-migration-"));
    dbPath = join(tempDir, "dashboard.db");
    initEncryptor(randomBytes(32).toString("base64"));

    // Custom links as they were stored before they could be reordered.
    const sqlite = new Database(dbPath);
    sqlite.exec(`
      CREATE TABLE custom_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        description TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO custom_links (name, url) VALUES
        ('zabbix', 'https://zabbix/'),
        ('Grafana', 'https://grafana/'),
        ('NMS', 'https://nms-2/'),
        ('NMS', 'https://nms-1/');
    `);
    sqlite.close();
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("keeps the order by name the links were listed in, and puts new ones last", () => {
    initDatabase(dbPath);
    expect(listCustomLinks().map((link) => [link.name, link.url])).toEqual([
      ["Grafana", "https://grafana/"],
      ["NMS", "https://nms-2/"],
      ["NMS", "https://nms-1/"],
      ["zabbix", "https://zabbix/"],
    ]);

    createCustomLink({ name: "Alpha", url: "https://alpha/" });
    expect(listCustomLinks().map((link) => link.name)).toEqual(["Grafana", "NMS", "NMS", "zabbix", "Alpha"]);

    // Starting again leaves the order as it is.
    closeDatabase();
    initDatabase(dbPath);
    expect(listCustomLinks().map((link) => link.name)).toEqual(["Grafana", "NMS", "NMS", "zabbix", "Alpha"]);
  });
});
