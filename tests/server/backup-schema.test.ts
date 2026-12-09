import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import type BetterSqlite3 from "better-sqlite3";
import { closeDatabase, getDb, initDatabase, openExistingDatabase } from "../../server/db";
import { initEncryptor } from "../../server/security";
import {
  EXCLUDED_TABLES,
  PART_TABLES,
  SYSTEM_REFERENCES,
  applyPendingRestore,
  choosePendingRestoreParts,
  createBackupArchive,
  stagePendingRestore,
} from "../../server/services/backup-service";
import { RESTORE_PARTS, type RestorePart } from "../../shared/backup";

// These tests run against the schema the migrations build today, so a change to
// the data layer that the backup does not handle fails here instead of quietly
// leaving data out of restores.

const PASSWORD = "correct horse battery";

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt_value: unknown;
  pk: number;
}

interface ForeignKey {
  table: string;
  from: string;
}

/** The SQLite connection of the open database, which drizzle keeps as `$client`. */
function sqlite(): BetterSqlite3.Database {
  return (getDb() as unknown as { $client: BetterSqlite3.Database }).$client;
}

function tableNames(sqlite: BetterSqlite3.Database): string[] {
  return (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<
    { name: string }
  >).map((row) => row.name);
}

function columnsOf(sqlite: BetterSqlite3.Database, table: string): Column[] {
  return sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Column[];
}

function foreignKeysOf(sqlite: BetterSqlite3.Database, table: string): ForeignKey[] {
  return sqlite.prepare(`PRAGMA foreign_key_list("${table}")`).all() as ForeignKey[];
}

function restorableTables(sqlite: BetterSqlite3.Database): string[] {
  return tableNames(sqlite).filter((table) => !(table in EXCLUDED_TABLES));
}

/** The tables in an order where each one comes after the tables it points at. */
function inDependencyOrder(sqlite: BetterSqlite3.Database, tables: string[]): string[] {
  const ordered: string[] = [];
  const visit = (table: string, path: Set<string>) => {
    if (ordered.includes(table) || path.has(table)) return;
    path.add(table);
    for (const fk of foreignKeysOf(sqlite, table)) {
      if (fk.table !== table && tables.includes(fk.table)) visit(fk.table, path);
    }
    ordered.push(table);
  };
  for (const table of tables) visit(table, new Set());
  return ordered;
}

/**
 * Adds a row to every table, filling every column, so that a table or a column a
 * restore leaves out shows up as a difference. Each column points at the row added
 * to the table it references. `variant` makes the values of two databases differ.
 */
function addRowToEveryTable(sqlite: BetterSqlite3.Database, variant: string): void {
  sqlite.pragma("foreign_keys = ON");
  for (const table of inDependencyOrder(sqlite, restorableTables(sqlite))) {
    const references = new Map(foreignKeysOf(sqlite, table).map((fk) => [fk.from, fk.table]));
    const names: string[] = [];
    const values: unknown[] = [];
    for (const column of columnsOf(sqlite, table)) {
      const target = references.get(column.name);
      names.push(`"${column.name}"`);
      if (target === table) {
        values.push(null);
      } else if (target) {
        values.push((sqlite.prepare(`SELECT MAX(rowid) AS id FROM "${target}"`).get() as { id: number }).id);
      } else if (column.pk) {
        values.push(1000);
      } else if (/INT|REAL|NUM/i.test(column.type)) {
        values.push(column.notnull && column.dflt_value !== null ? Number(String(column.dflt_value).replace(/'/g, "")) || 0 : 1);
      } else {
        values.push(`${variant}:${table}.${column.name}`);
      }
    }
    sqlite
      .prepare(`INSERT INTO "${table}" (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...values);
  }
}

/** Every row of every restorable table, for comparing two databases. */
function snapshot(sqlite: BetterSqlite3.Database, tables = restorableTables(sqlite)): Record<string, unknown[]> {
  const result: Record<string, unknown[]> = {};
  for (const table of tables) {
    const rows = sqlite.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>;
    if (table === "users") {
      // Restoring the accounts signs everyone out on purpose.
      for (const row of rows) {
        delete row.session_version;
        delete row.oidc_session_version;
      }
    }
    result[table] = rows.map((row) => JSON.stringify(row)).sort();
  }
  return result;
}

describe("backups and the database schema", () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-backup-schema-"));
    dbPath = join(tempDir, "dashboard.db");
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(dbPath);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * Fills every table, then lets the migrations run over the rows as they do at
   * each start, and before a restore, so that they no longer change them.
   */
  function fill(variant: string): void {
    addRowToEveryTable(sqlite(), variant);
    closeDatabase();
    initDatabase(dbPath);
  }

  /** Restores `backup` over the current database as the dashboard does at start. */
  function restore(backup: Buffer, parts: readonly RestorePart[]): void {
    stagePendingRestore(backup, PASSWORD, dbPath);
    choosePendingRestoreParts(dbPath, [...parts]);
    closeDatabase();
    const outcome = applyPendingRestore(dbPath);
    openExistingDatabase(dbPath);
    expect(outcome).toMatchObject({ status: "restored" });
  }

  test("assigns every table to exactly one part of a restore, or excludes it", () => {
    const assigned = Object.entries(PART_TABLES).flatMap(([part, tables]) => tables.map((table) => ({ part, table })));
    const tables = tableNames(sqlite());

    const unassigned = tables.filter(
      (table) => !(table in EXCLUDED_TABLES) && !assigned.some((entry) => entry.table === table),
    );
    expect(unassigned, "add these tables to PART_TABLES or EXCLUDED_TABLES in backup-service.ts").toEqual([]);

    const twice = assigned.filter((entry, index) => assigned.findIndex((other) => other.table === entry.table) !== index);
    expect(twice, "a table may belong to one part only").toEqual([]);
    expect(assigned.filter((entry) => entry.table in EXCLUDED_TABLES), "a table cannot be both restored and excluded")
      .toEqual([]);

    const unknown = [...assigned.map((entry) => entry.table), ...Object.keys(EXCLUDED_TABLES)]
      .filter((table) => !tables.includes(table));
    expect(unknown, "these tables are no longer in the schema").toEqual([]);
  });

  test("handles every table outside the systems part that points at systems", () => {
    const db = sqlite();
    const outside = Object.entries(PART_TABLES)
      .filter(([part]) => part !== "systems")
      .flatMap(([, tables]) => tables);

    const pointing = outside.filter((table) =>
      foreignKeysOf(db, table).some((fk) => fk.table === "systems") ||
      columnsOf(db, table).some((column) => /(^|_)system_ids?$/.test(column.name))
    );
    expect(pointing.sort(), "list these tables in SYSTEM_REFERENCES in backup-service.ts").toEqual(
      Object.keys(SYSTEM_REFERENCES).sort(),
    );

    for (const [table, how] of Object.entries(SYSTEM_REFERENCES)) {
      if (how === "remap") {
        expect(columnsOf(db, table).map((column) => column.name), `${table} must have a system_ids list`)
          .toContain("system_ids");
      }
    }
  });

  test("restores every table and column as it was backed up", async () => {
    fill("backup");
    const expected = snapshot(sqlite());
    for (const table of restorableTables(sqlite())) {
      expect(expected[table].length, `no row was added to ${table}`).toBeGreaterThan(0);
    }
    const backup = (await createBackupArchive(PASSWORD)).data;

    // Restore on a new instance, whose own data must all be replaced.
    closeDatabase();
    rmSync(dbPath, { force: true });
    initDatabase(dbPath);
    fill("current");
    restore(backup, RESTORE_PARTS);

    expect(snapshot(sqlite())).toEqual(expected);
  });

  test.each(RESTORE_PARTS.map((part) => [part]))("restoring %s leaves the other parts as they are", async (part) => {
    fill("backup");
    const backup = (await createBackupArchive(PASSWORD)).data;

    closeDatabase();
    rmSync(dbPath, { force: true });
    initDatabase(dbPath);
    fill("current");
    const others = restorableTables(sqlite()).filter((table) => !PART_TABLES[part].includes(table));
    const before = snapshot(sqlite(), others);

    restore(backup, [part]);

    expect(snapshot(sqlite(), others)).toEqual(before);
    const restored = snapshot(sqlite(), [...PART_TABLES[part]]);
    for (const table of PART_TABLES[part]) {
      expect(restored[table].join(), `${table} still holds the current data`).not.toContain("current:");
    }
  });
});
