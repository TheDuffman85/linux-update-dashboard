/**
 * Remembers the sudo passwords read to be sent to a system while something
 * holds it, such as an active operation, so its output is masked with the
 * password it was started with, even when the credentials change meanwhile.
 *
 * Kept in memory only, and only while held: once the last hold ends, such as
 * when the operation finishes and its result is stored, the values are dropped.
 */
interface SecretScope {
  holds: number;
  values: Set<string>;
}

const scopes = new Map<number, SecretScope>();

/** Holds the system's remembered passwords until the returned function is called. */
export function holdSystemSecrets(systemId: number): () => void {
  const scope = scopes.get(systemId) ?? { holds: 0, values: new Set<string>() };
  scope.holds += 1;
  scopes.set(systemId, scope);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // Forgotten meanwhile, for example because the system was deleted.
    if (scopes.get(systemId) !== scope) return;
    scope.holds -= 1;
    if (scope.holds <= 0) scopes.delete(systemId);
  };
}

/** Runs `fn` while holding the systems' remembered passwords. */
export async function withHeldSystemSecrets<T>(systemIds: number[], fn: () => Promise<T>): Promise<T> {
  const releases = systemIds.map((systemId) => holdSystemSecrets(systemId));
  try {
    return await fn();
  } finally {
    for (const release of releases) release();
  }
}

/** Remembers a password read to be sent, while the system is held; otherwise nothing is kept. */
export function rememberSystemSecret(systemId: number, value: string): void {
  if (value) scopes.get(systemId)?.values.add(value);
}

export function rememberedSystemSecrets(systemId: number): string[] {
  return [...(scopes.get(systemId)?.values ?? [])];
}

/** Forgets a deleted system's passwords, or, without an id, every system's (for tests). */
export function forgetSystemSecrets(systemId?: number): void {
  if (systemId === undefined) scopes.clear();
  else scopes.delete(systemId);
}
