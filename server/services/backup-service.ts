import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "crypto";
import { gunzipSync, gzipSync } from "zlib";
import BetterSqlite3 from "better-sqlite3";
import { max } from "drizzle-orm";
import { backupDatabaseTo, closeDatabase, getDb, initDatabase } from "../db";
import { mqttCleanups } from "../db/schema";
import { migrateMqttSetups } from "./mqtt/migration";
import { migrateTelegramSetups } from "./telegram/migration";
import { CredentialEncryptor, getEncryptor, looksLikeEncryptedValue } from "../security";
import {
  BACKUP_FILE_EXTENSION,
  MAX_BACKUP_UPLOAD_BYTES,
  MIN_BACKUP_PASSWORD_LENGTH,
  RESTORE_PARTS,
  isRestorePart,
  type BackupSummary,
  type LastRestore,
  type PendingRestore,
  type RestorePart,
} from "../../shared/backup";

/**
 * A backup file is encrypted with a password chosen when it is taken:
 *
 *     "LUDASHBK" | format (1 byte) | header length (4 bytes) | header (JSON) | IV | tag | ciphertext
 *
 * The header holds the scrypt parameters and salt. AES-256-GCM authenticates it with
 * the ciphertext. Decrypted, the backup is a gzip'd tar archive with:
 *
 * - `ludash-backup.json`: the manifest, with the key the database's secrets are
 *   encrypted with, so they can be encrypted again with the key of the instance
 *   that restores it;
 * - `dashboard.db`: a consistent copy of the SQLite database.
 */
export const BACKUP_FORMAT = 1;
const MAGIC = Buffer.from("LUDASHBK", "ascii");
const MANIFEST_NAME = "ludash-backup.json";
const DATABASE_NAME = "dashboard.db";
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");
/** A backup larger than this once decompressed is refused, so a crafted file cannot exhaust memory. */
const MAX_UNCOMPRESSED_BYTES = 4 * MAX_BACKUP_UPLOAD_BYTES;
const SCRYPT = { N: 2 ** 16, r: 8, p: 1 };
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const PENDING_DIR_NAME = "restore-pending";
const PENDING_STATE_NAME = "restore.json";

interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  createdAt: string;
  appVersion: string | null;
  /** The key that opens the database's secrets, as `CredentialEncryptor` takes it. */
  secretsKey: string;
}

export interface ParsedBackup {
  manifest: BackupManifest;
  database: Buffer;
}

export type BackupErrorCode =
  | "invalid_archive"
  | "wrong_password"
  | "weak_password"
  | "invalid_database"
  | "no_pending_restore"
  | "invalid_parts";

export class BackupError extends Error {
  constructor(
    public readonly code: BackupErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BackupError";
  }
}

/**
 * The tables each part of a restore replaces. Every table of the schema is either
 * here or in EXCLUDED_TABLES: a test fails when a new table is in neither, so a
 * restore cannot silently leave one out.
 */
export const PART_TABLES: Record<RestorePart, readonly string[]> = {
  systems: [
    "credentials",
    "dashboard_groups",
    "systems",
    "system_script_overrides",
    "update_cache",
    "installed_package_cache",
    "hidden_updates",
    "known_pins",
    "package_manager_issues",
    "update_history",
    "upgrade_batches",
    "upgrade_batch_items",
    "custom_links",
    "system_custom_links",
    "system_custom_link_order",
  ],
  schedules: ["schedules"],
  notifications: [
    "notifications",
    "notification_delivered_updates",
    "telegram_bot",
    "mqtt_brokers",
    "home_assistant_devices",
  ],
  scripts: ["custom_package_managers", "custom_scripts"],
  users: [
    "users",
    "user_preferences",
    "webauthn_credentials",
    "api_tokens",
    "telegram_links",
    "revoked_sessions",
    "oidc_revoked_sessions",
    "oidc_processed_logouts",
    "oidc_logout_versions",
  ],
  settings: ["settings"],
};

/** The tables no restore touches, and why. */
export const EXCLUDED_TABLES: Readonly<Record<string, string>> = {
  mqtt_cleanups: "It says what is on the MQTT brokers now, not when the backup was taken",
  sqlite_sequence: "SQLite keeps it in step with the tables it counts for",
};

/**
 * The tables outside the systems part that point at systems, and how a restore of
 * only one of the two keeps them right: "remap" points their `system_ids` lists at
 * the systems with the same name, host, and port; "drop" does not restore them,
 * since their rows only mean something with the systems they were taken with. A
 * test fails when another table outside the systems part points at systems.
 */
export const SYSTEM_REFERENCES: Readonly<Record<string, "remap" | "drop">> = {
  schedules: "remap",
  notifications: "remap",
  telegram_links: "remap",
  home_assistant_devices: "remap",
  notification_delivered_updates: "drop",
};

// --- tar (ustar, regular files only) ---

const TAR_BLOCK = 512;

function writeTarHeader(name: string, size: number, mtime: number): Buffer {
  const header = Buffer.alloc(TAR_BLOCK, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000600\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write(`${Math.floor(mtime / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

export function writeTar(entries: Array<{ name: string; data: Buffer }>, mtime = Date.now()): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(writeTarHeader(entry.name, entry.data.length, mtime), entry.data);
    const padding = (TAR_BLOCK - (entry.data.length % TAR_BLOCK)) % TAR_BLOCK;
    if (padding) parts.push(Buffer.alloc(padding, 0));
  }
  parts.push(Buffer.alloc(TAR_BLOCK * 2, 0));
  return Buffer.concat(parts);
}

export function readTar(archive: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + TAR_BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const size = Number.parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    if (!Number.isSafeInteger(size) || size < 0 || offset + TAR_BLOCK + size > archive.length) {
      throw new BackupError("invalid_archive", "The backup archive is truncated or damaged");
    }
    const start = offset + TAR_BLOCK;
    if (type === "0") entries.set(name, archive.subarray(start, start + size));
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return entries;
}

// --- password encryption ---

interface EncryptionHeader {
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
}

export function checkBackupPassword(password: unknown): string {
  if (typeof password !== "string" || password.length < MIN_BACKUP_PASSWORD_LENGTH) {
    throw new BackupError(
      "weak_password",
      `The backup password must be at least ${MIN_BACKUP_PASSWORD_LENGTH} characters long`,
    );
  }
  return password;
}

function deriveKey(password: string, header: EncryptionHeader): Buffer {
  return scryptSync(password, Buffer.from(header.salt, "base64"), 32, {
    N: header.N,
    r: header.r,
    p: header.p,
    maxmem: SCRYPT_MAXMEM,
  });
}

export function encryptBackup(plaintext: Buffer, password: string): Buffer {
  const header: EncryptionHeader = { kdf: "scrypt", ...SCRYPT, salt: randomBytes(16).toString("base64") };
  const headerJson = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.alloc(MAGIC.length + 5);
  MAGIC.copy(prefix, 0);
  prefix.writeUInt8(BACKUP_FORMAT, MAGIC.length);
  prefix.writeUInt32BE(headerJson.length, MAGIC.length + 1);
  const aad = Buffer.concat([prefix, headerJson]);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(password, header), iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([aad, iv, cipher.getAuthTag(), ciphertext]);
}

function notABackup(): BackupError {
  return new BackupError("invalid_archive", "This file is not a Linux Update Dashboard backup");
}

export function decryptBackup(data: Buffer, password: string): Buffer {
  if (data.length < MAGIC.length + 5 || !data.subarray(0, MAGIC.length).equals(MAGIC)) throw notABackup();
  const format = data.readUInt8(MAGIC.length);
  if (format !== BACKUP_FORMAT) {
    throw new BackupError(
      "invalid_archive",
      `This backup uses format ${format}, which this version of the dashboard cannot restore`,
    );
  }
  const headerLength = data.readUInt32BE(MAGIC.length + 1);
  const headerEnd = MAGIC.length + 5 + headerLength;
  if (headerLength > 4096 || headerEnd + IV_LENGTH + TAG_LENGTH > data.length) throw notABackup();
  let header: EncryptionHeader;
  try {
    header = JSON.parse(data.subarray(MAGIC.length + 5, headerEnd).toString("utf8"));
  } catch {
    throw notABackup();
  }
  // Bounded, so a crafted header cannot make scrypt use too much memory or time.
  if (
    header?.kdf !== "scrypt" ||
    ![2 ** 14, 2 ** 15, 2 ** 16, 2 ** 17].includes(header.N) ||
    !Number.isInteger(header.r) || header.r < 1 || header.r > 16 ||
    !Number.isInteger(header.p) || header.p < 1 || header.p > 4 ||
    typeof header.salt !== "string"
  ) {
    throw notABackup();
  }
  const iv = data.subarray(headerEnd, headerEnd + IV_LENGTH);
  const tag = data.subarray(headerEnd + IV_LENGTH, headerEnd + IV_LENGTH + TAG_LENGTH);
  const ciphertext = data.subarray(headerEnd + IV_LENGTH + TAG_LENGTH);
  try {
    const decipher = createDecipheriv("aes-256-gcm", deriveKey(password, header), iv);
    decipher.setAAD(data.subarray(0, headerEnd));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupError("wrong_password", "The password is wrong, or the backup is damaged");
  }
}

// --- creating a backup ---

function backupTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
}

export function backupFileName(date = new Date()): string {
  return `ludash-backup-${backupTimestamp(date)}${BACKUP_FILE_EXTENSION}`;
}

/**
 * Takes a backup of the open database, encrypted with `password`. The copy is
 * consistent even while the dashboard keeps working: it goes through SQLite's
 * online backup.
 */
export async function createBackupArchive(password: string): Promise<{ filename: string; data: Buffer }> {
  checkBackupPassword(password);
  const createdAt = new Date();
  const workDir = mkdtempSync(join(tmpdir(), "ludash-backup-"));
  try {
    const copyPath = join(workDir, DATABASE_NAME);
    await backupDatabaseTo(copyPath);
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      createdAt: createdAt.toISOString(),
      appVersion: process.env.LUDASH_APP_VERSION || process.env.VITE_APP_VERSION || null,
      secretsKey: getEncryptor().exportKey(),
    };
    const archive = gzipSync(writeTar([
      { name: MANIFEST_NAME, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8") },
      { name: DATABASE_NAME, data: readFileSync(copyPath) },
    ], createdAt.getTime()));
    return { filename: backupFileName(createdAt), data: encryptBackup(archive, password) };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// --- reading a backup ---

function parseManifest(data: Buffer | undefined): BackupManifest {
  if (!data) throw notABackup();
  let manifest: Partial<BackupManifest> | null;
  try {
    manifest = JSON.parse(data.toString("utf8"));
  } catch {
    throw new BackupError("invalid_archive", "The backup manifest is damaged");
  }
  if (
    !manifest ||
    typeof manifest !== "object" ||
    manifest.format !== BACKUP_FORMAT ||
    typeof manifest.createdAt !== "string" ||
    Number.isNaN(Date.parse(manifest.createdAt)) ||
    typeof manifest.secretsKey !== "string" ||
    (manifest.appVersion !== null && typeof manifest.appVersion !== "string")
  ) {
    throw new BackupError("invalid_archive", "The backup manifest is damaged");
  }
  return manifest as BackupManifest;
}

/** Decrypts a backup with its password and unpacks it. */
export function openBackup(data: Buffer, password: string): ParsedBackup {
  const decrypted = decryptBackup(data, password);
  let archive: Buffer;
  try {
    archive = gunzipSync(decrypted, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  } catch {
    throw notABackup();
  }
  const entries = readTar(archive);
  const manifest = parseManifest(entries.get(MANIFEST_NAME));
  const database = entries.get(DATABASE_NAME);
  if (!database || !database.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw new BackupError("invalid_archive", "The backup does not contain a database");
  }
  return { manifest, database: Buffer.from(database) };
}

function hasTable(sqlite: BetterSqlite3.Database, table: string, schemaName = "main"): boolean {
  return !!sqlite
    .prepare(`SELECT 1 FROM ${schemaName}.sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
}

function countRows(sqlite: BetterSqlite3.Database, table: string): number {
  if (!hasTable(sqlite, table)) return 0;
  return (sqlite.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
}

/** Earlier versions had the Home Assistant setup in the notifications. */
function hasHomeAssistant(sqlite: BetterSqlite3.Database): boolean {
  if (hasTable(sqlite, "home_assistant_devices")) {
    // Systems can also be published without it.
    const device = sqlite.prepare("SELECT * FROM home_assistant_devices").get() as { discovery_enabled?: number } | undefined;
    if (device && device.discovery_enabled !== 0) return true;
  }
  if (!hasTable(sqlite, "notifications")) return false;
  const inNotifications = sqlite
    .prepare(`SELECT COUNT(*) AS n FROM notifications WHERE type = 'mqtt' AND config LIKE '%"homeAssistantEnabled":true%'`)
    .get() as { n: number };
  return inNotifications.n > 0;
}

/** Checks that a backup's database is intact, and says what it holds. */
function inspectDatabase(sqlite: BetterSqlite3.Database, manifest: BackupManifest): BackupSummary {
  let integrity = "";
  try {
    integrity = (sqlite.pragma("integrity_check", { simple: true }) as string) ?? "";
  } catch {
    integrity = "";
  }
  if (integrity !== "ok") {
    throw new BackupError("invalid_database", "The database in the backup is damaged");
  }
  if (!["users", "systems", "settings"].every((table) => hasTable(sqlite, table))) {
    throw new BackupError("invalid_database", "The backup's database is not a Linux Update Dashboard database");
  }
  return {
    createdAt: manifest.createdAt,
    appVersion: manifest.appVersion,
    counts: {
      systems: countRows(sqlite, "systems"),
      groups: countRows(sqlite, "dashboard_groups"),
      credentials: countRows(sqlite, "credentials"),
      schedules: countRows(sqlite, "schedules"),
      notifications: countRows(sqlite, "notifications"),
      homeAssistant: hasHomeAssistant(sqlite),
      scripts: countRows(sqlite, "custom_scripts"),
      users: countRows(sqlite, "users"),
    },
  };
}

// --- encrypting the secrets again with this instance's key ---

/**
 * Encrypts every secret in the database again, from the key of the instance that
 * took the backup to `to`. Secrets are found by trying to decrypt each text value,
 * and each string inside JSON values, so new kinds of secrets are covered too: only
 * a value encrypted with the backup's key passes AES-GCM's check.
 */
export function reencryptSecrets(sqlite: BetterSqlite3.Database, from: CredentialEncryptor, to: CredentialEncryptor): number {
  if (from.exportKey() === to.exportKey()) return 0;

  const rewrite = (value: string): string => {
    if (looksLikeEncryptedValue(value)) {
      try {
        return to.encrypt(from.decrypt(value));
      } catch {
        return value;
      }
    }
    const first = value.trimStart()[0];
    if (first !== "{" && first !== "[") return value;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
    let changed = false;
    const walk = (node: unknown): unknown => {
      if (typeof node === "string") {
        const next = rewrite(node);
        if (next !== node) changed = true;
        return next;
      }
      if (Array.isArray(node)) return node.map(walk);
      if (node && typeof node === "object") {
        return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]));
      }
      return node;
    };
    const next = walk(parsed);
    return changed ? JSON.stringify(next) : value;
  };

  let changedValues = 0;
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  sqlite.transaction(() => {
    for (const { name } of tables) {
      const columns = (sqlite.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).map((c) => c.name);
      const rows = sqlite.prepare(`SELECT rowid AS __rowid, * FROM "${name}"`).all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        for (const column of columns) {
          const value = row[column];
          if (typeof value !== "string" || value.length < 20) continue;
          const next = rewrite(value);
          if (next === value) continue;
          sqlite.prepare(`UPDATE "${name}" SET "${column}" = ? WHERE rowid = ?`).run(next, row.__rowid);
          changedValues += 1;
        }
      }
    }
  })();
  return changedValues;
}

// --- restores waiting for the next start ---

function pendingDir(dbPath: string): string {
  return join(dirname(dbPath), PENDING_DIR_NAME);
}

function pendingStatePath(dbPath: string): string {
  return join(pendingDir(dbPath), PENDING_STATE_NAME);
}

function pendingDatabasePath(dbPath: string): string {
  return join(pendingDir(dbPath), DATABASE_NAME);
}

function writePendingState(dbPath: string, pending: PendingRestore): void {
  writeFileSync(pendingStatePath(dbPath), `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Decrypts a backup with its password, checks it, and keeps it to be restored at
 * the next start, with its secrets encrypted again with `encryptor`, this instance's.
 * The parts to restore are chosen afterwards with `choosePendingRestoreParts`.
 */
export function stagePendingRestore(
  data: Buffer,
  password: string,
  dbPath: string,
  encryptor: CredentialEncryptor = getEncryptor(),
): PendingRestore {
  const backup = openBackup(data, password);
  const dataDir = dirname(dbPath);
  mkdirSync(dataDir, { recursive: true });
  const workDir = mkdtempSync(join(dataDir, `${PENDING_DIR_NAME}-`));
  try {
    try { chmodSync(workDir, 0o700); } catch { /* Windows */ }
    const copyPath = join(workDir, DATABASE_NAME);
    writeFileSync(copyPath, backup.database, { mode: 0o600 });
    let sqlite: BetterSqlite3.Database;
    try {
      sqlite = new BetterSqlite3(copyPath, { fileMustExist: true });
    } catch {
      throw new BackupError("invalid_database", "The database in the backup cannot be opened");
    }
    let summary: BackupSummary;
    try {
      summary = inspectDatabase(sqlite, backup.manifest);
      reencryptSecrets(sqlite, new CredentialEncryptor(backup.manifest.secretsKey), encryptor);
      sqlite.pragma("journal_mode = DELETE");
    } finally {
      sqlite.close();
    }
    const pending: PendingRestore = { stagedAt: new Date().toISOString(), summary, parts: null };
    writeFileSync(join(workDir, PENDING_STATE_NAME), `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 });
    rmSync(pendingDir(dbPath), { recursive: true, force: true });
    renameSync(workDir, pendingDir(dbPath));
    return pending;
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

export function getPendingRestore(dbPath: string): PendingRestore | null {
  const statePath = pendingStatePath(dbPath);
  if (!existsSync(statePath) || !existsSync(pendingDatabasePath(dbPath))) return null;
  try {
    return JSON.parse(readFileSync(statePath, "utf8")) as PendingRestore;
  } catch {
    return null;
  }
}

/** Sets the parts of the waiting backup to restore at the next start. */
export function choosePendingRestoreParts(dbPath: string, parts: unknown): PendingRestore {
  const pending = getPendingRestore(dbPath);
  if (!pending) throw new BackupError("no_pending_restore", "Upload a backup to restore first");
  if (!Array.isArray(parts) || parts.length === 0 || !parts.every(isRestorePart)) {
    throw new BackupError("invalid_parts", "Choose at least one part of the backup to restore");
  }
  const chosen = RESTORE_PARTS.filter((part) => parts.includes(part));
  const next: PendingRestore = { ...pending, parts: chosen };
  writePendingState(dbPath, next);
  return next;
}

export function cancelPendingRestore(dbPath: string): boolean {
  if (!existsSync(pendingDir(dbPath))) return false;
  rmSync(pendingDir(dbPath), { recursive: true, force: true });
  return true;
}

// --- restoring ---

function systemKey(row: SystemIdentity): string {
  return `${String(row.name)}\u0000${String(row.hostname)}\u0000${String(row.port)}`;
}

interface SystemIdentity {
  id: number;
  name: string;
  hostname: string;
  port: number;
  username: string;
}

function readSystems(sqlite: BetterSqlite3.Database, schemaName: "main" | "b"): SystemIdentity[] {
  return sqlite.prepare(`SELECT id, name, hostname, port, username FROM ${schemaName}.systems`).all() as SystemIdentity[];
}

/**
 * Finds the systems of `from` among `to` by name, host, and port, and by the username where that
 * leaves a choice. A system that is still not the only one is left out: guessing could hand the
 * access or schedule of one machine to another.
 */
function matchSystems(from: SystemIdentity[], to: SystemIdentity[]): Map<number, number> {
  const withUsername = (row: SystemIdentity) => `${systemKey(row)}\u0000${row.username}`;
  const matches = new Map<number, number>();
  for (const system of from) {
    for (const key of [systemKey, withUsername]) {
      const isSame = (row: SystemIdentity) => key(row) === key(system);
      const found = to.filter(isSame);
      if (found.length === 1 && from.filter(isSame).length === 1) {
        matches.set(system.id, found[0].id);
        break;
      }
    }
  }
  return matches;
}

/**
 * Points the system lists of `tables`, which were made for the systems `from`, at the current
 * ones. An ID may belong to another machine now, so systems without a match are removed.
 */
function remapSystemIds(sqlite: BetterSqlite3.Database, tables: string[], from: SystemIdentity[]): void {
  const idMap = matchSystems(from, readSystems(sqlite, "main"));
  for (const table of tables) {
    const rows = sqlite.prepare(`SELECT id, system_ids FROM main."${table}" WHERE system_ids IS NOT NULL`).all() as Array<
      { id: number; system_ids: string }
    >;
    for (const row of rows) {
      let ids: unknown;
      try {
        ids = JSON.parse(row.system_ids);
      } catch {
        continue;
      }
      if (!Array.isArray(ids)) continue;
      const mapped = ids
        .map((id) => idMap.get(Number(id)))
        .filter((id): id is number => typeof id === "number");
      sqlite.prepare(`UPDATE main."${table}" SET system_ids = ? WHERE id = ?`).run(JSON.stringify(mapped), row.id);
    }
  }
}

function maxOf(sqlite: BetterSqlite3.Database, column: string): number {
  return (sqlite.prepare(`SELECT COALESCE(MAX(${column}), 0) AS n FROM main.users`).get() as { n: number }).n;
}

const CLEANUP_COLUMNS =
  "device_id, url, username, encrypted_password, client_id, keepalive_seconds, connect_timeout_ms, qos, topics, created_at";

function getLastCleanupId(): number {
  return getDb().select({ id: max(mqttCleanups.id) }).from(mqttCleanups).get()?.id ?? 0;
}

/**
 * Replaces `parts` of the database at `dbPath` with the same parts of the staged
 * backup database. The dashboard must not have the database open. The database it
 * changes is first copied to a `before-restore-*` folder next to it, whose path is
 * returned. Runs in one transaction: on failure, the database is left as it was.
 */
export function applyRestore(stagedDbPath: string, dbPath: string, parts: RestorePart[], now = new Date()): string {
  // Bring both databases to this version's schema. Old Telegram and MQTT channels are moved while
  // each database is complete, because Telegram connections belong to another part than the channels.
  let lastBackupCleanup = 0;
  for (const path of [stagedDbPath, dbPath]) {
    initDatabase(path);
    if (path === stagedDbPath) lastBackupCleanup = getLastCleanupId();
    migrateTelegramSetups();
    migrateMqttSetups();
    closeDatabase();
  }

  const keptDir = join(dirname(dbPath), `before-restore-${backupTimestamp(now)}`);
  mkdirSync(keptDir, { recursive: true });
  try { chmodSync(keptDir, 0o700); } catch { /* Windows */ }
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${dbPath}${suffix}`)) copyFileSync(`${dbPath}${suffix}`, join(keptDir, `${DATABASE_NAME}${suffix}`));
  }

  const sqlite = new BetterSqlite3(dbPath);
  try {
    sqlite.pragma("foreign_keys = OFF");
    sqlite.prepare("ATTACH DATABASE ? AS b").run(stagedDbPath);
    sqlite.transaction(() => {
      const previousSessionVersion = maxOf(sqlite, "session_version");
      const previousOidcSessionVersion = maxOf(sqlite, "oidc_session_version");
      const previousSystems = readSystems(sqlite, "main");

      if (parts.includes("notifications")) {
        // What Home Assistant shows now is still on its broker.
        sqlite.prepare(`
          INSERT INTO main.mqtt_cleanups (${CLEANUP_COLUMNS})
          SELECT device.id, url, username, encrypted_password, client_id, keepalive_seconds, connect_timeout_ms, qos,
            published_topics, ?
          FROM main.home_assistant_devices device JOIN main.mqtt_brokers broker ON broker.id = device.broker_id
          WHERE published_topics IS NOT NULL AND published_topics <> '[]'
        `).run(now.toISOString());
        // What moving the setups of the backup left out may still be on its broker. Older rows
        // say what was there when the backup was taken.
        sqlite.prepare(`
          INSERT INTO main.mqtt_cleanups (${CLEANUP_COLUMNS})
          SELECT ${CLEANUP_COLUMNS} FROM b.mqtt_cleanups WHERE id > ? ORDER BY id
        `).run(lastBackupCleanup);
      }

      for (const part of parts) {
        for (const table of PART_TABLES[part]) {
          if (!hasTable(sqlite, table)) continue;
          // Rows that only mean something with the systems they name are kept only with them.
          const copy = hasTable(sqlite, table, "b") &&
            !(SYSTEM_REFERENCES[table] === "drop" && !parts.includes("systems"));
          sqlite.prepare(`DELETE FROM main."${table}"`).run();
          if (!copy) continue;
          const backupColumns = new Set(
            (sqlite.prepare(`PRAGMA b.table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name),
          );
          const columns = (sqlite.prepare(`PRAGMA main.table_info("${table}")`).all() as Array<{ name: string }>)
            .map((c) => c.name)
            .filter((name) => backupColumns.has(name))
            .map((name) => `"${name}"`)
            .join(", ");
          sqlite.prepare(`INSERT INTO main."${table}" (${columns}) SELECT ${columns} FROM b."${table}"`).run();
        }
      }

      const restored = new Set(parts.flatMap((part) => PART_TABLES[part]));
      const remapped = Object.keys(SYSTEM_REFERENCES).filter((table) => SYSTEM_REFERENCES[table] === "remap");
      if (parts.includes("systems")) {
        remapSystemIds(sqlite, remapped.filter((table) => !restored.has(table)), previousSystems);
      } else {
        remapSystemIds(sqlite, remapped.filter((table) => restored.has(table)), readSystems(sqlite, "b"));
      }
      if (parts.includes("users")) {
        // Sign everyone out: a session must not carry over to the restored account with the same id.
        sqlite.prepare(
          "UPDATE main.users SET session_version = session_version + ?, oidc_session_version = oidc_session_version + ?",
        ).run(previousSessionVersion + 1, previousOidcSessionVersion + 1);
      }

      // Drop rows that point at something the restore replaced, such as delivery
      // records of notifications that are gone.
      const orphans = sqlite.prepare("PRAGMA main.foreign_key_check").all() as Array<{ table: string; rowid: number }>;
      for (const orphan of orphans) {
        sqlite.prepare(`DELETE FROM main."${orphan.table}" WHERE rowid = ?`).run(orphan.rowid);
      }
    })();
    sqlite.prepare("DETACH DATABASE b").run();
  } finally {
    sqlite.close();
  }
  return keptDir;
}

export type PendingRestoreOutcome =
  | { status: "none" }
  | { status: "discarded" }
  | { status: "restored"; keptDir: string; summary: BackupSummary; parts: RestorePart[] }
  | { status: "failed"; error: string; keptAs: string };

/**
 * Restores the backup waiting in the data folder. Runs at startup, before the
 * database is opened. A backup whose parts were never chosen is discarded. When the
 * restore fails, the current database is kept and the backup set aside.
 */
export function applyPendingRestore(dbPath: string, now = new Date()): PendingRestoreOutcome {
  if (!existsSync(pendingDir(dbPath))) return { status: "none" };
  const pending = getPendingRestore(dbPath);
  if (pending && !pending.parts) {
    cancelPendingRestore(dbPath);
    return { status: "discarded" };
  }
  try {
    if (!pending?.parts) throw new Error("The waiting restore is incomplete");
    const keptDir = applyRestore(pendingDatabasePath(dbPath), dbPath, pending.parts, now);
    cancelPendingRestore(dbPath);
    return { status: "restored", keptDir, summary: pending.summary, parts: pending.parts };
  } catch (error) {
    closeDatabase();
    const keptAs = join(dirname(dbPath), `restore-failed-${backupTimestamp(now)}`);
    try { renameSync(pendingDir(dbPath), keptAs); } catch { /* leave it in place */ }
    return { status: "failed", error: error instanceof Error ? error.message : String(error), keptAs };
  }
}

// --- restoring without waiting for the next start ---

let lastRestore: LastRestore | null = null;
let restoring = false;
let restartHandler: (() => Promise<void>) | null = null;

/** Records how the last restore went, for Settings to show it. */
export function recordRestoreOutcome(outcome: PendingRestoreOutcome, now = new Date()): void {
  if (outcome.status === "restored") {
    lastRestore = { status: "restored", finishedAt: now.toISOString(), parts: outcome.parts };
  } else if (outcome.status === "failed") {
    lastRestore = { status: "failed", finishedAt: now.toISOString(), error: outcome.error };
  }
}

export function getLastRestore(): LastRestore | null {
  return lastRestore;
}

/** True while the dashboard restarts to restore a backup: the database is closed. */
export function isRestoring(): boolean {
  return restoring;
}

/**
 * Set by the server at startup: stops what uses the database, restores the waiting
 * backup, and starts it all again, without the process exiting. Docker would not
 * start a container again whose process exited, unless it has a restart policy.
 */
export function setRestartHandler(handler: (() => Promise<void>) | null): void {
  restartHandler = handler;
}

/** Restarts the dashboard now to restore the waiting backup. */
export function restartToRestore(dbPath: string): void {
  const pending = getPendingRestore(dbPath);
  if (!pending?.parts) throw new BackupError("no_pending_restore", "Choose what to restore first");
  if (!restartHandler) throw new Error("The dashboard cannot restart itself here; restart it to restore the backup");
  if (restoring) return;
  const handler = restartHandler;
  restoring = true;
  // Answer the request first: the restore holds the event loop while it runs.
  setTimeout(() => {
    void handler().finally(() => {
      restoring = false;
    });
  }, 200);
}
