import { redactSecretValues, type RedactionOptions } from "../ssh/secret-input";

/**
 * Sanitize sensitive information from command output, commands, and error messages
 * before they are sent to WebSocket clients, stored in the database, or logged.
 */

// ── Output / error sanitization ──────────────────────────────────────────────

interface SensitiveOutputPattern {
  pattern: RegExp;
  replacement: string;
  /** False for a pattern that only rewords text, hiding nothing a password could expose. */
  hides: boolean;
}

const SENSITIVE_OUTPUT_PATTERNS: SensitiveOutputPattern[] = [
  // Sudo password prompts: [sudo] password for user:
  { pattern: /\[sudo\] password for \S+:/g, replacement: "[sudo] password for ***:", hides: true },
  // Generic "Password:" prompts (case-insensitive)
  { pattern: /^Password:\s*$/gim, replacement: "Password: ***", hides: false },
  // Sudo failure messages that may reveal usernames
  {
    pattern: /sudo:\s+\d+ incorrect password attempt/g,
    replacement: "sudo: incorrect password attempt",
    hides: false,
  },
  // URLs with embedded credentials: https://user:token@host/...
  // The match takes the `//` and `@` around the credentials, not only looks
  // for them, so they count as part of it when a password is masked.
  { pattern: /\/\/[^/@\s]+:[^/@\s]+@/g, replacement: "//***:***@", hides: true },
  // Environment-style secret assignments: PASSWORD=value, SECRET_KEY=value, etc.
  {
    pattern: /\b(PASSWORD|PASSWD|SECRET|SECRET_KEY|TOKEN|ACCESS_TOKEN|API_KEY|PRIVATE_KEY|PASSPHRASE|CREDENTIAL|AUTH)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/gi,
    replacement: "$1=***",
    hides: true,
  },
  // Password/passphrase-like key-value pairs in logs or JSON fragments
  {
    pattern: /(["']?(?:password|passphrase|token|secret|api[_-]?key|private[_-]?key|credential)["']?\s*[:=]\s*)(["'][^"']*["']|\S+)/gi,
    replacement: "$1***",
    hides: true,
  },
  // PEM private key blocks
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED PRIVATE KEY]",
    hides: true,
  },
];

/** Redact sensitive patterns from command output or error text. */
export function sanitizeOutput(text: string): string {
  let result = text;
  for (const { pattern, replacement } of SENSITIVE_OUTPUT_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/** A sudo password has no minimum length, so a short one is masked too. */
const SUDO_PASSWORD_REDACTION: RedactionOptions = { minLength: 1 };

export function maskSecrets(text: string, secrets: string[]): string {
  return secrets.length > 0 ? redactSecretValues(text, secrets, SUDO_PASSWORD_REDACTION) : text;
}

/**
 * Characters at which the generic sanitizer ends or splits a value, such as
 * the space in `PASSWORD=first second`. A password stands in for itself with
 * these replaced while the text is sanitized, so the sanitizer sees it as one
 * word: it can then neither keep half of it nor change it beyond recognition.
 */
const SANITIZER_SEPARATORS = /[\s"'\/@:=]/;
// A noncharacter: it never appears in output, so the stand-in matches nothing else.
const STAND_IN_SEPARATOR = "\uFDD0";
// Fills what a pattern matched while the matches are located, so a later
// pattern sees the text much as it sees the sanitizer's replacement.
const MATCH_FILL = "\uFDD1";

function standIn(secret: string): string {
  return secret.replace(new RegExp(SANITIZER_SEPARATORS.source, "g"), STAND_IN_SEPARATOR);
}

type Span = [start: number, end: number];

/**
 * Where the sanitizer hides something in `text`, as offsets into it. Each
 * pattern runs on the text the patterns before it left, as in sanitizeOutput;
 * what they matched is filled with as many characters, so the offsets hold.
 */
function sanitizedSpans(text: string): Span[] {
  const spans: Span[] = [];
  let current = text;
  for (const { pattern, hides } of SENSITIVE_OUTPUT_PATTERNS) {
    if (hides) {
      for (const match of current.matchAll(pattern)) {
        if (match[0].length > 0) spans.push([match.index, match.index + match[0].length]);
      }
    }
    current = current.replace(pattern, (matched) => MATCH_FILL.repeat(matched.length));
  }
  return spans;
}

/** Where each password occurs in `text`, longest first, as maskSecrets finds them. */
function secretOccurrences(text: string, secrets: string[]): Span[] {
  const values = [...new Set(secrets.filter((secret) => secret.length > 0))].sort((a, b) => b.length - a.length);
  const taken = new Uint8Array(text.length);
  const found: Span[] = [];
  for (const value of values) {
    let from = 0;
    for (let index = text.indexOf(value, from); index >= 0; index = text.indexOf(value, from)) {
      const end = index + value.length;
      if (taken.subarray(index, end).some((flag) => flag === 1)) {
        from = index + 1;
        continue;
      }
      taken.fill(1, index, end);
      found.push([index, end]);
      from = end;
    }
  }
  return found;
}

/**
 * The text with each password replaced by a stand-in of as many characters,
 * and the stand-ins used.
 *
 * Without `spans`, a stand-in turns the separators of the password into
 * STAND_IN_SEPARATOR, so the sanitizer reads it as one word. With `spans`, the
 * text the sanitizer matched is left as it is, and so is every separator: the
 * fields around a password are then read as before. Only the rest of the
 * password is filled with STAND_IN_SEPARATOR, so whatever is left of it after
 * sanitizing is masked.
 */
function withStandIns(text: string, occurrences: Span[], spans?: Span[]): { held: string; standIns: string[] } {
  const matched = new Uint8Array(text.length);
  for (const [start, end] of spans ?? []) matched.fill(1, start, end);
  const chars = text.split("");
  const standIns: string[] = [];
  for (const [start, end] of occurrences) {
    for (let index = start; index < end; index++) {
      const separator = SANITIZER_SEPARATORS.test(chars[index]);
      if (spans ? matched[index] === 0 && !separator : separator) chars[index] = STAND_IN_SEPARATOR;
    }
    standIns.push(chars.slice(start, end).join(""));
  }
  return { held: chars.join(""), standIns };
}

/** True when the sanitizer still finds, in `held`, all it found in the text. */
function keepsSpans(spans: Span[], held: string): boolean {
  const covered = new Uint8Array(held.length);
  for (const [start, end] of sanitizedSpans(held)) covered.fill(1, start, end);
  return spans.every(([start, end]) => covered.subarray(start, end).every((flag) => flag === 1));
}

/**
 * Sanitizes text that is shown or stored, such as command output, and masks the
 * given passwords in it.
 *
 * Neither order of the two works alone: masking first turns a password such as
 * "password" into `***` before the sanitizer could find the keyword that hides
 * the value after it, and sanitizing first turns `PASSWORD=first second` into
 * `PASSWORD=*** second`, where "first second" is no longer found. So each
 * password is replaced by a stand-in that keeps its words, the text sanitized,
 * and then the stand-ins and the passwords masked.
 *
 * A stand-in must not cost the sanitizer what it hides in the text itself: a
 * password `@` would end the credentials in `https://user:pw@host` before the
 * sanitizer saw them, and a password ` token` would join `TOKEN=abc token: pw`
 * into one value and leave `pw`. When the stand-ins do, the passwords keep
 * what the sanitizer matched and every separator; should even that cost it a
 * match, the text is sanitized as it is. The passwords are masked afterwards.
 */
export function sanitizeAndMask(text: string, secrets: string[]): string {
  if (secrets.length === 0) return sanitizeOutput(text);
  const occurrences = secretOccurrences(text, secrets);
  if (occurrences.length === 0) return sanitizeOutput(text);

  const spans = sanitizedSpans(text);
  let prepared = withStandIns(text, occurrences);
  if (!keepsSpans(spans, prepared.held)) prepared = withStandIns(text, occurrences, spans);
  if (!keepsSpans(spans, prepared.held)) prepared = { held: text, standIns: [] };

  const masked = maskSecrets(sanitizeOutput(prepared.held), [...secrets, ...prepared.standIns]);
  // A stand-in the sanitizer cut apart is still part of a password.
  return masked.includes(STAND_IN_SEPARATOR) && !text.includes(STAND_IN_SEPARATOR)
    ? masked.replace(/[^\s]*\uFDD0[^\s]*/g, "***")
    : masked;
}

// ── Command display sanitization ─────────────────────────────────────────────

const POSIX_SHELL_WRAPPER_RE = /^sh -c '([\s\S]*)'$/;
const SHELL_SINGLE_QUOTE_ESCAPE_RE = /'\"'\"'/g;

function unwrapShellCommand(command: string): string {
  const match = POSIX_SHELL_WRAPPER_RE.exec(command.trim());
  if (!match) return command;
  return match[1].replace(SHELL_SINGLE_QUOTE_ESCAPE_RE, "'");
}

/**
 * Remove SSH transport wrapping while preserving the runtime script body.
 */
export function sanitizeCommand(command: string): string {
  return unwrapShellCommand(command);
}
