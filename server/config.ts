import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "fs";
import { dirname, join } from "path";
import { randomBytes } from "crypto";
import { resolveRequiredSecretEnv, resolveSecretEnv } from "./env-secrets";
import { parseLogLevel } from "./logger";
import { getConfiguredTimeZone } from "./time-zone";

export interface Config {
  dbPath: string;
  encryptionKey: string;
  secretKey: string;
  logLevel: string;
  host: string;
  port: number;
  defaultCacheHours: number;
  defaultSshTimeout: number;
  defaultCmdTimeout: number;
  maxConcurrentConnections: number;
  minScheduleIntervalMinutes: number;
  baseUrl: string;
  trustProxy: boolean;
  /** Reverse proxies in front of the app that append to X-Forwarded-For. */
  trustedProxyHops: number;
  timeZone: string | null;
}

export function hasConfiguredBaseUrl(): boolean {
  return !!process.env.LUDASH_BASE_URL;
}

function getSecretKey(dbPath: string, envKey?: string): string {
  if (envKey) return envKey;

  const keyFile = join(dirname(dbPath), ".secret_key");
  if (existsSync(keyFile)) {
    return readFileSync(keyFile, "utf-8").trim();
  }

  const key = randomBytes(32).toString("hex");
  mkdirSync(dirname(keyFile), { recursive: true });
  // Created owner-only, so the key is never readable by others, not even briefly.
  writeFileSync(keyFile, key, { mode: 0o600 });
  try { chmodSync(keyFile, 0o600); } catch { /* Windows doesn't support chmod */ }
  return key;
}

function getEncryptionKey(): string {
  return resolveRequiredSecretEnv(
    "LUDASH_ENCRYPTION_KEY",
    'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"'
  );
}

/**
 * Get or generate a per-instance encryption salt for PBKDF2 key derivation.
 * Returns null if the encryption key is a raw base64 key (salt not needed).
 */
export function getEncryptionSalt(dbPath: string, rawKey: string): Buffer | null {
  // Base64 keys are used directly — no PBKDF2, no salt needed
  if (rawKey.length === 44 && rawKey.endsWith("=")) return null;

  const saltFile = join(dirname(dbPath), ".encryption_salt");
  if (existsSync(saltFile)) {
    return Buffer.from(readFileSync(saltFile, "utf-8").trim(), "hex");
  }

  // First run — generate a random salt
  const salt = randomBytes(16);
  mkdirSync(dirname(saltFile), { recursive: true });
  writeFileSync(saltFile, salt.toString("hex"), { mode: 0o600 });
  try { chmodSync(saltFile, 0o600); } catch { /* Windows */ }
  return salt;
}

/**
 * LUDASH_TRUST_PROXY is "true" for one reverse proxy, or the number of proxies
 * in a chain (say 2 for a CDN in front of nginx). Anything else trusts none.
 */
export function parseTrustedProxyHops(value: string | undefined): number {
  const trimmed = value?.trim().toLowerCase();
  if (trimmed === "true") return 1;
  if (trimmed && /^\d+$/.test(trimmed)) return Math.min(Number(trimmed), 10);
  return 0;
}

function loadConfig(): Config {
  const dbPath = process.env.LUDASH_DB_PATH || "./data/dashboard.db";
  const sessionKey = resolveSecretEnv("LUDASH_SECRET_KEY");
  const trustedProxyHops = parseTrustedProxyHops(process.env.LUDASH_TRUST_PROXY);

  return {
    dbPath,
    encryptionKey: getEncryptionKey(),
    secretKey: getSecretKey(dbPath, sessionKey),
    logLevel: parseLogLevel(process.env.LUDASH_LOG_LEVEL),
    host: process.env.LUDASH_HOST || "0.0.0.0",
    port: parseInt(process.env.LUDASH_PORT || "3001", 10),
    defaultCacheHours: parseInt(
      process.env.LUDASH_DEFAULT_CACHE_HOURS || "12",
      10
    ),
    defaultSshTimeout: parseInt(
      process.env.LUDASH_DEFAULT_SSH_TIMEOUT || "30",
      10
    ),
    defaultCmdTimeout: parseInt(
      process.env.LUDASH_DEFAULT_CMD_TIMEOUT || "120",
      10
    ),
    maxConcurrentConnections: parseInt(
      process.env.LUDASH_MAX_CONCURRENT_CONNECTIONS || "5",
      10
    ),
    minScheduleIntervalMinutes: parseInt(
      process.env.LUDASH_MIN_SCHEDULE_INTERVAL_MINUTES || "5",
      10
    ),
    baseUrl: process.env.LUDASH_BASE_URL || "http://localhost:3001",
    trustProxy: trustedProxyHops > 0,
    trustedProxyHops,
    timeZone: getConfiguredTimeZone(),
  };
}

export const config = loadConfig();
