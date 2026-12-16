import {
  getLegacyCustomConfigKey,
  getSecretConfigEntries,
  parsePackageManagerSecretRefs,
  type PackageManagerSecretRefs,
} from "../package-manager-configs";
import { isRegistryRef, REGISTRY_PREFIX, registryNeedsUsername } from "../../shared/containers";
import { getEncryptor } from "../security";
import { SecretInput, type SecretEnvEntry } from "../ssh/secret-input";
import { WATCHTOWER_CONFIG_VAR } from "../ssh/parsers/containers";
import {
  getCredentialRow,
  parseCredentialPayload,
  REGISTRY_USERNAME_ERROR,
  resolveSecretCredentialValue,
  resolveSystemCredential,
} from "./credential-service";
import { listPackageManagerDefinitions } from "./script-service";

export interface SudoEnvKeepEntry {
  envVar: string;
  pkgManager: string;
  key: string;
}

// Docker rejects a login without a username. Registries that accept a token alone
// ignore this value.
const TOKEN_USERNAME = "token";
const REGISTRY_TOKEN_ERROR = "Docker Hub needs a username, so assign a username/password credential with the token as the password";

interface SecretRefSystem {
  pkgManagerSecretRefs?: string | null;
}

export function getSystemSecretRefs(system: SecretRefSystem | null | undefined): PackageManagerSecretRefs | null {
  return parsePackageManagerSecretRefs(system?.pkgManagerSecretRefs ?? null, listPackageManagerDefinitions());
}

function resolveRegistryLogin(host: string, id: number): { username: string; password: string } {
  if (getCredentialRow(id)?.kind === "secret") {
    if (registryNeedsUsername(host)) throw new Error(`Registry credential for ${host}: ${REGISTRY_TOKEN_ERROR}`);
    let token: string | null;
    try {
      token = resolveSecretCredentialValue(id);
    } catch {
      throw new Error(`Registry credential for ${host} could not be decrypted`);
    }
    if (!token) throw new Error(`Invalid registry credential for ${host}`);
    return { username: TOKEN_USERNAME, password: token };
  }
  const credential = resolveSystemCredential(id);
  if (credential?.kind !== "usernamePassword" || !credential.encryptedPassword) {
    throw new Error(`Invalid registry credential for ${host}`);
  }
  if (credential.username.includes(":")) {
    throw new Error(`Registry credential for ${host}: ${REGISTRY_USERNAME_ERROR}`);
  }
  try {
    return { username: credential.username, password: getEncryptor().decrypt(credential.encryptedPassword) };
  } catch {
    throw new Error(`Registry credential for ${host} could not be decrypted`);
  }
}

/**
 * Build the secret environment for one package-manager operation on a system.
 * Returns null when the manager has no secret entries or none are assigned.
 */
export function resolveSecretInput(
  system: SecretRefSystem | null | undefined,
  pkgManager: string | null | undefined,
  usesWatchtower = false,
): SecretInput | null {
  if (!system?.pkgManagerSecretRefs || !pkgManager) return null;
  const definitions = listPackageManagerDefinitions();
  const definition = definitions.find((entry) => entry.name === pkgManager);
  const secretEntries = getSecretConfigEntries(definition);

  const refs = parsePackageManagerSecretRefs(system.pkgManagerSecretRefs ?? null, definitions)?.[pkgManager];
  if (!refs) return null;

  const entries: SecretEnvEntry[] = [];
  const redactions: string[] = [];
  // Only rendered Watchtower steps get registry logins. Inventory, package
  // details and independent custom scripts don't need them.
  if (usesWatchtower) {
    const auths: Record<string, { auth: string }> = {};
    for (const [key, id] of Object.entries(refs)) {
      if (!isRegistryRef(pkgManager, key)) continue;
      const host = key.slice(REGISTRY_PREFIX.length);
      const { username, password } = resolveRegistryLogin(host, id);
      const auth = Buffer.from(`${username}:${password}`).toString("base64");
      auths[host === "docker.io" ? "https://index.docker.io/v1/" : host] = { auth };
      redactions.push(auth, password);
    }
    if (Object.keys(auths).length > 0) {
      entries.push({ envVar: WATCHTOWER_CONFIG_VAR, value: JSON.stringify({ auths }), shellOnly: true });
    }
  }
  for (const entry of secretEntries) {
    const key = getLegacyCustomConfigKey(pkgManager, entry.key);
    const credentialId = refs[key];
    if (!credentialId || !entry.envVar) continue;
    let value: string | null;
    try {
      value = resolveSecretCredentialValue(credentialId);
    } catch {
      throw new Error(`Secret credential for ${pkgManager}.${key} could not be decrypted`);
    }
    if (value === null) {
      throw new Error(`Secret credential for ${pkgManager}.${key} is missing`);
    }
    entries.push({ envVar: entry.envVar, value });
  }
  return entries.length > 0 ? new SecretInput(entries, redactions) : null;
}

/** Display-only note prepended to commands so users can see a secret is in play. */
export function withSecretEnvNote(command: string, secretInput: SecretInput | null): string {
  if (!secretInput || secretInput.isEmpty) return command;
  return `# Secret environment (via stdin): ${secretInput.envVars.join(", ")}\n${command}`;
}

/** Secret entries of the given managers that must survive sudo's env_reset. */
export function listSudoEnvKeepEntries(managers: string[]): SudoEnvKeepEntry[] {
  const definitions = listPackageManagerDefinitions();
  const result: SudoEnvKeepEntry[] = [];
  const seen = new Set<string>();
  for (const manager of managers) {
    const definition = definitions.find((entry) => entry.name === manager);
    for (const entry of getSecretConfigEntries(definition)) {
      if (!entry.sudoEnvKeep || !entry.envVar || seen.has(entry.envVar)) continue;
      seen.add(entry.envVar);
      result.push({
        envVar: entry.envVar,
        pkgManager: manager,
        key: getLegacyCustomConfigKey(manager, entry.key),
      });
    }
  }
  return result;
}

export function validateSecretRefCredentials(refs: PackageManagerSecretRefs | null | undefined): string | null {
  for (const [manager, assignments] of Object.entries(refs ?? {})) {
    for (const [key, id] of Object.entries(assignments)) {
      const row = getCredentialRow(id);
      if (!row) return `Secret credential ${id} does not exist`;
      if (isRegistryRef(manager, key)) {
        if (row.kind === "secret") {
          if (registryNeedsUsername(key.slice(REGISTRY_PREFIX.length))) return `Registry credential ${id}: ${REGISTRY_TOKEN_ERROR}`;
          if (!parseCredentialPayload(row.payload).value) return `Invalid registry credential ${id}`;
          continue;
        }
        if (row.kind !== "usernamePassword") return `Registry credential ${id} must be a username/password or secret credential`;
        const { username, password } = parseCredentialPayload(row.payload);
        if (username?.includes(":")) return `Registry credential ${id}: ${REGISTRY_USERNAME_ERROR}`;
        if (!username || !password) return `Invalid registry credential ${id}`;
      } else if (row.kind !== "secret") {
        return `Credential ${id} is not a secret credential`;
      }
    }
  }
  return null;
}
