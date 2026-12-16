import { asc, eq } from "drizzle-orm";
import ssh2 from "ssh2";
import { getDb, syncSystemCredentialUsernames } from "../db";
import { credentials, systems } from "../db/schema";
import { getEncryptor } from "../security";
import { isRegistryRef } from "../../shared/containers";

const { utils } = ssh2;
type ParsedKey = import("ssh2").ParsedKey;

export const CREDENTIAL_KINDS = [
  "usernamePassword",
  "sshKey",
  "certificate",
  "secret",
] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export type CredentialReference =
  | {
      type: "system";
      id: number;
      name: string;
    }
  | {
      type: "packageManagerSecret";
      id: number;
      name: string;
      pkgManager: string;
      key: string;
    };

export interface CredentialSummary {
  id: number;
  name: string;
  kind: CredentialKind;
  summary: string;
  /** Whether API tokens may see this credential and use it for systems. */
  apiAccess: boolean;
  referenceCount: number;
  references: CredentialReference[];
}

export interface CredentialDetail extends CredentialSummary {
  payload: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

const SECRET_FIELDS: Record<CredentialKind, string[]> = {
  usernamePassword: ["password"],
  sshKey: ["privateKey", "passphrase"],
  certificate: ["certificatePem", "privateKeyPem", "privateKeyPassword"],
  secret: ["value"],
};

const ALLOWED_FIELDS: Record<CredentialKind, string[]> = {
  usernamePassword: ["username", "password"],
  sshKey: ["username", "privateKey", "passphrase"],
  certificate: ["username", "certificatePem", "privateKeyPem", "privateKeyPassword"],
  secret: ["value"],
};

export const MAX_SECRET_VALUE_LENGTH = 4096;

export interface ResolvedSystemCredential {
  credentialId: number;
  kind: "usernamePassword" | "sshKey" | "certificate";
  username: string;
  authType: "password" | "key";
  encryptedPassword?: string;
  encryptedPrivateKey?: string;
  encryptedKeyPassphrase?: string;
  encryptedCertificatePem?: string;
}

export function parseCredentialPayload(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function getReferences(credentialId: number): CredentialReference[] {
  const db = getDb();
  const systemRefs: CredentialReference[] = db
    .select({ id: systems.id, name: systems.name })
    .from(systems)
    .where(eq(systems.credentialId, credentialId))
    .all()
    .map((item) => ({ ...item, type: "system" as const }));
  return [...systemRefs, ...getSecretReferences(credentialId)];
}

function getSecretReferences(credentialId: number): CredentialReference[] {
  const refs: CredentialReference[] = [];
  const rows = getDb()
    .select({
      id: systems.id,
      name: systems.name,
      pkgManagerSecretRefs: systems.pkgManagerSecretRefs,
    })
    .from(systems)
    .all();
  for (const row of rows) {
    if (!row.pkgManagerSecretRefs) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.pkgManagerSecretRefs);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    for (const [pkgManager, managerRefs] of Object.entries(parsed as Record<string, unknown>)) {
      if (!managerRefs || typeof managerRefs !== "object" || Array.isArray(managerRefs)) continue;
      for (const [key, id] of Object.entries(managerRefs as Record<string, unknown>)) {
        if (id === credentialId) {
          refs.push({ type: "packageManagerSecret", id: row.id, name: row.name, pkgManager, key });
        }
      }
    }
  }
  return refs;
}

// Docker stores a registry login as `username:password`.
export const REGISTRY_USERNAME_ERROR = "the username of a registry login cannot contain a colon";

/** Checks an edit against what the places that already use the credential need. */
export function validateCredentialUse(id: number, payload: Record<string, string>): string | null {
  if (typeof payload.username !== "string" || !payload.username.includes(":")) return null;
  const registry = getSecretReferences(id).find(ref =>
    ref.type === "packageManagerSecret" && isRegistryRef(ref.pkgManager, ref.key));
  return registry ? `${registry.name} uses this credential for a registry: ${REGISTRY_USERNAME_ERROR}` : null;
}

function maskPayload(
  kind: CredentialKind,
  payload: Record<string, string>
): Record<string, string> {
  const masked = { ...payload };
  for (const key of SECRET_FIELDS[kind]) {
    if (masked[key]) masked[key] = "(stored)";
  }
  return masked;
}

function ensureEncryptedSecret(value: string): string {
  if (!value) return value;
  const encryptor = getEncryptor();
  if (!/^[A-Za-z0-9+/=]+$/.test(value) || value.length < 44) {
    return encryptor.encrypt(value);
  }
  try {
    encryptor.decrypt(value);
    return value;
  } catch {
    return encryptor.encrypt(value);
  }
}

function sanitizeAllowedFields(
  kind: CredentialKind,
  payload: Record<string, string>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(payload).filter(([key, value]) =>
      ALLOWED_FIELDS[kind].includes(key) && typeof value === "string"
    )
  );
}

function buildSummary(
  kind: CredentialKind,
  payload: Record<string, string>
): string {
  if (kind === "usernamePassword") {
    return payload.username ? `${payload.username} • username/password` : "Username/password";
  }
  if (kind === "sshKey") {
    return payload.username
      ? `${payload.username} • SSH key${payload.passphrase ? " + passphrase" : ""}`
      : `SSH key${payload.passphrase ? " + passphrase" : ""}`;
  }
  if (kind === "secret") {
    return "Secret value";
  }
  return payload.username
    ? `${payload.username} • SSH certificate${payload.privateKeyPassword ? " + password" : ""}`
    : `SSH certificate${payload.privateKeyPassword ? " + password" : ""}`;
}

function serializeSummary(row: typeof credentials.$inferSelect): CredentialSummary {
  const kind = row.kind as CredentialKind;
  const payload = parseCredentialPayload(row.payload);
  const refs = getReferences(row.id);

  return {
    id: row.id,
    name: row.name,
    kind,
    summary: buildSummary(kind, payload),
    apiAccess: row.apiAccess === 1,
    referenceCount: refs.length,
    references: refs,
  };
}

function buildPersistedPayload(
  kind: CredentialKind,
  incomingPayload: Record<string, string>,
  existingPayload?: Record<string, string>
): Record<string, string> {
  const payload = sanitizeAllowedFields(kind, incomingPayload);
  const next: Record<string, string> = {};

  for (const key of ALLOWED_FIELDS[kind]) {
    const value = payload[key];
    const isSecret = SECRET_FIELDS[kind].includes(key);

    if (isSecret) {
      if (value === "(stored)" && existingPayload?.[key]) {
        next[key] = existingPayload[key];
        continue;
      }
      if (value) {
        next[key] = ensureEncryptedSecret(value);
      }
      continue;
    }

    if (value) next[key] = value;
  }

  return next;
}

export function validateCredentialInput(data: {
  name: string;
  kind: CredentialKind;
  payload: Record<string, string>;
}, existing?: Record<string, string>): string | null {
  if (!data.name || !data.name.trim() || data.name.trim().length > 100) {
    return "name is required and must be 1-100 characters";
  }

  if (!(CREDENTIAL_KINDS as readonly string[]).includes(data.kind)) {
    return "invalid credential kind";
  }

  const payload = sanitizeAllowedFields(data.kind, data.payload);

  if (data.kind === "usernamePassword") {
    if (!payload.username) return "payload.username is required";
    if (!payload.password && existing?.password === undefined) {
      return "payload.password is required";
    }
  }

  if (data.kind === "sshKey") {
    if (!payload.username) return "payload.username is required";
    if (!payload.privateKey && existing?.privateKey === undefined) {
      return "payload.privateKey is required";
    }
  }

  if (data.kind === "certificate") {
    if (!payload.username) return "payload.username is required";
    const hasCert = !!payload.certificatePem || existing?.certificatePem !== undefined;
    const hasKey = !!payload.privateKeyPem || existing?.privateKeyPem !== undefined;
    if (!hasCert) return "payload.certificatePem is required";
    if (!hasKey) return "payload.privateKeyPem is required";
  }

  if (data.kind === "secret") {
    const value = payload.value;
    if (value === "(stored)" && existing?.value !== undefined) return null;
    if (!value && existing?.value === undefined) return "payload.value is required";
    if (value) {
      if (value.length > MAX_SECRET_VALUE_LENGTH) {
        return `payload.value must be at most ${MAX_SECRET_VALUE_LENGTH} characters`;
      }
      // Secrets are delivered line-by-line over SSH stdin.
      if (/[\r\n\0]/.test(value)) {
        return "payload.value must be a single line";
      }
    }
  }

  return null;
}

export function listCredentials(filters?: {
  kind?: CredentialKind;
  apiAccessOnly?: boolean;
}): CredentialSummary[] {
  const db = getDb();
  const rows = db
    .select()
    .from(credentials)
    .orderBy(asc(credentials.sortOrder), asc(credentials.name), asc(credentials.id))
    .all();

  return rows
    .filter((row): row is typeof row & { kind: CredentialKind } =>
      (CREDENTIAL_KINDS as readonly string[]).includes(row.kind) &&
      (!filters?.kind || row.kind === filters.kind) &&
      (!filters?.apiAccessOnly || row.apiAccess === 1)
    )
    .map(serializeSummary);
}

export function getCredentialRow(id: number) {
  const db = getDb();
  return db.select().from(credentials).where(eq(credentials.id, id)).get() || null;
}

export function getCredential(id: number): CredentialDetail | null {
  const row = getCredentialRow(id);
  if (!row) return null;
  if (!(CREDENTIAL_KINDS as readonly string[]).includes(row.kind)) return null;
  const summary = serializeSummary(row);
  return {
    ...summary,
    payload: maskPayload(summary.kind, parseCredentialPayload(row.payload)),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The first of these credentials that API tokens may not use, an unknown one included. */
export function findCredentialClosedToApi(ids: number[]): number | null {
  return ids.find((id) => getCredentialRow(id)?.apiAccess !== 1) ?? null;
}

export function createCredential(data: {
  name: string;
  kind: CredentialKind;
  payload: Record<string, string>;
  apiAccess?: boolean;
}): number {
  const db = getDb();
  const persistedPayload = buildPersistedPayload(data.kind, data.payload);
  const nextSortOrder =
    db
      .select({ sortOrder: credentials.sortOrder })
      .from(credentials)
      .orderBy(asc(credentials.sortOrder), asc(credentials.id))
      .all()
      .at(-1)?.sortOrder ?? -1;
  const result = db
    .insert(credentials)
    .values({
      sortOrder: nextSortOrder + 1,
      name: data.name.trim(),
      kind: data.kind,
      payload: JSON.stringify(persistedPayload),
      apiAccess: data.apiAccess ? 1 : 0,
    })
    .returning({ id: credentials.id })
    .get();
  return result.id;
}

export function updateCredential(
  id: number,
  data: {
    name: string;
    payload: Record<string, string>;
    /** Left out, the setting stays as it is. */
    apiAccess?: boolean;
  }
): boolean {
  const existing = getCredentialRow(id);
  if (!existing) return false;
  if (!(CREDENTIAL_KINDS as readonly string[]).includes(existing.kind)) return false;
  const kind = existing.kind as CredentialKind;
  const existingPayload = parseCredentialPayload(existing.payload);
  const persistedPayload = buildPersistedPayload(kind, data.payload, existingPayload);

  const updatedAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  getDb().transaction((tx) => {
    tx.update(credentials)
      .set({
        name: data.name.trim(),
        payload: JSON.stringify(persistedPayload),
        ...(data.apiAccess === undefined ? {} : { apiAccess: data.apiAccess ? 1 : 0 }),
        updatedAt,
      })
      .where(eq(credentials.id, id))
      .run();

    if (isSystemCredentialKind(kind)) syncSystemCredentialUsernames(tx, id);
  });
  return true;
}

export function deleteCredential(id: number): {
  ok: boolean;
  references?: CredentialReference[];
} {
  const refs = getReferences(id);
  if (refs.length > 0) {
    return { ok: false, references: refs };
  }

  const existing = getCredentialRow(id);
  if (!existing) return { ok: false };

  getDb().delete(credentials).where(eq(credentials.id, id)).run();
  return { ok: true };
}

export function reorderCredentials(credentialIds: number[]): void {
  const db = getDb();
  const existingCredentials = db
    .select({ id: credentials.id })
    .from(credentials)
    .orderBy(asc(credentials.sortOrder), asc(credentials.name), asc(credentials.id))
    .all();
  const existingIds = existingCredentials.map((credential) => credential.id);

  if (credentialIds.length !== existingIds.length) {
    throw new Error("Credential order must include every credential exactly once");
  }
  if (new Set(credentialIds).size !== credentialIds.length) {
    throw new Error("Credential order contains duplicate IDs");
  }
  if (!existingIds.every((id) => credentialIds.includes(id))) {
    throw new Error("Credential order contains unknown IDs");
  }

  for (const [sortOrder, id] of credentialIds.entries()) {
    db.update(credentials)
      .set({ sortOrder })
      .where(eq(credentials.id, id))
      .run();
  }
}

export function isSecretCredential(id: number): boolean {
  return getCredentialRow(id)?.kind === "secret";
}

/** Server-side only: never send the result to clients or logs. */
export function resolveSecretCredentialValue(id: number): string | null {
  const row = getCredentialRow(id);
  if (!row || row.kind !== "secret") return null;
  const encrypted = parseCredentialPayload(row.payload).value;
  if (!encrypted) return null;
  return getEncryptor().decrypt(encrypted);
}

export function isSystemCredentialKind(kind: CredentialKind): boolean {
  return kind === "usernamePassword" || kind === "sshKey" || kind === "certificate";
}

export function resolveSystemCredential(id: number): ResolvedSystemCredential | null {
  const row = getCredentialRow(id);
  if (!row) return null;
  if (!(CREDENTIAL_KINDS as readonly string[]).includes(row.kind)) return null;
  const kind = row.kind as CredentialKind;
  const payload = parseCredentialPayload(row.payload);

  if (kind === "usernamePassword" && payload.username && payload.password) {
    return {
      credentialId: row.id,
      kind,
      username: payload.username,
      authType: "password",
      encryptedPassword: payload.password,
    };
  }

  if (kind === "sshKey" && payload.username && payload.privateKey) {
    return {
      credentialId: row.id,
      kind,
      username: payload.username,
      authType: "key",
      encryptedPrivateKey: payload.privateKey,
      encryptedKeyPassphrase: payload.passphrase || undefined,
    };
  }

  if (kind === "certificate" && payload.username && payload.privateKeyPem && payload.certificatePem) {
    return {
      credentialId: row.id,
      kind,
      username: payload.username,
      authType: "key",
      encryptedPrivateKey: payload.privateKeyPem,
      encryptedKeyPassphrase: payload.privateKeyPassword || undefined,
      encryptedCertificatePem: payload.certificatePem,
    };
  }

  return null;
}
export function buildSshCertificateParsedKey(credential: ResolvedSystemCredential): ParsedKey | null {
  if (
    credential.kind !== "certificate" ||
    !credential.encryptedPrivateKey ||
    !credential.encryptedCertificatePem
  ) {
    return null;
  }

  const encryptor = getEncryptor();
  const privateKeyPem = encryptor.decrypt(credential.encryptedPrivateKey);
  const certificatePem = encryptor.decrypt(credential.encryptedCertificatePem);
  const privateKey = utils.parseKey(
    privateKeyPem,
    credential.encryptedKeyPassphrase
      ? encryptor.decrypt(credential.encryptedKeyPassphrase)
      : undefined
  );
  const certificateKey = utils.parseKey(certificatePem);

  if (privateKey instanceof Error || certificateKey instanceof Error) {
    return null;
  }

  if (!privateKey.isPrivateKey()) return null;

  const parsedKey: ParsedKey = {
    type: certificateKey.type as ParsedKey["type"],
    comment: certificateKey.comment,
    sign(data, algo) {
      return privateKey.sign(data, algo);
    },
    verify(data, signature, algo) {
      return certificateKey.verify(data, signature, algo);
    },
    isPrivateKey() {
      return true;
    },
    getPrivatePEM() {
      return privateKey.getPrivatePEM();
    },
    getPublicPEM() {
      return certificateKey.getPublicPEM();
    },
    getPublicSSH() {
      return certificateKey.getPublicSSH();
    },
    equals(key) {
      return certificateKey.equals(key);
    },
  };

  return parsedKey;
}
