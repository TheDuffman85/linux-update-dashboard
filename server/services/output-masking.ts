/**
 * Masks a system's sudo password where people see command output: the live
 * activity stream, activity history, operation results and errors, recovery
 * data, and the server log.
 *
 * The password is sent on stdin, so a script that reads stdin, such as one that
 * echoes it, prints it. It is masked here rather than in the SSH layer, whose
 * results are also read by parsers: a password such as "security" or "ludash"
 * must not change how an update is classified or which log file is followed.
 */
import { setLogFieldMasker } from "../logger";
import { sanitizeAndMask } from "../utils/sanitize";
import { rememberedSystemSecrets } from "./secret-registry";
import { getSudoPassword, getSystem } from "./system-service";

export { maskSecrets, sanitizeAndMask } from "../utils/sanitize";

/**
 * The values to mask in a system's output: its current password and those
 * read to be sent to it, so a command started before the credentials changed
 * keeps its password masked. Empty when there are none or they cannot be read.
 */
export function systemOutputSecrets(systemId: number): string[] {
  let current: string | undefined;
  try {
    const system = getSystem(systemId);
    current = system ? getSudoPassword(system as Record<string, unknown>) : undefined;
  } catch {
    // An unreadable password cannot be masked, and must not stop the operation.
  }
  return [...new Set([...(current ? [current] : []), ...rememberedSystemSecrets(systemId)])];
}

/** Reads the system's secrets once, to sanitize and mask several texts. */
export function systemOutputCleaner(systemId: number): (text: string) => string {
  const secrets = systemOutputSecrets(systemId);
  return (text) => sanitizeAndMask(text, secrets);
}

/** Sanitizes the text and masks the system's passwords in it. */
export function cleanSystemOutput<T extends string | null | undefined>(systemId: number, text: T): T {
  if (!text) return text;
  return sanitizeAndMask(text, systemOutputSecrets(systemId)) as T;
}

/**
 * Fields that hold free text, such as command output or an error quoting it.
 * Only these are masked: a status, an id, or a package name is no output, and a
 * password such as "success" must not turn `status: "success"` into `"***"`.
 */
const FREE_TEXT_FIELDS = new Set([
  "output",
  "error",
  "message",
  "stdout",
  "stderr",
  "warning",
  "warnings",
  "reason",
  "detail",
  "details",
]);

/** Masks the free-text fields of a JSON-like value, at any depth. */
function maskFreeText(value: unknown, mask: (text: string) => string, isText = false): unknown {
  if (typeof value === "string") return isText ? mask(value) : value;
  if (Array.isArray(value)) return value.map((item) => maskFreeText(item, mask, isText));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, maskFreeText(item, mask, FREE_TEXT_FIELDS.has(key))]),
    );
  }
  return value;
}

/**
 * Sanitizes the free-text fields of `value`, such as a response body's output,
 * errors, and messages, and masks the passwords of the given systems in them.
 */
export function maskSystemsValue<T>(systemIds: number[], value: T): T {
  const secrets = [...new Set(systemIds.flatMap((systemId) => systemOutputSecrets(systemId)))];
  return maskFreeText(value, (text) => sanitizeAndMask(text, secrets)) as T;
}

// Log entries about a system, such as a failed check with its error text, are
// masked with that system's password.
setLogFieldMasker((fields) =>
  typeof fields.systemId === "number" ? maskSystemsValue([fields.systemId], fields) : fields,
);
