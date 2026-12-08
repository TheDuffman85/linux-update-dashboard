/**
 * Custom links shown in every system's actions menu. Administrators set them in
 * Settings; each URL is a template whose placeholders take the system's values.
 */
export type SystemLink = { label: string; url: string };

/** Placeholder values a system link URL can use, as {name}. */
export type SystemLinkValues = {
  id: number;
  name: string;
  hostname: string;
  port: number;
  username: string;
};

export const SYSTEM_LINKS_SETTING_KEY = "system_custom_links";
export const MAX_SYSTEM_LINKS = 20;
export const MAX_SYSTEM_LINK_LABEL_LENGTH = 60;
export const MAX_SYSTEM_LINK_URL_LENGTH = 2000;
export const SYSTEM_LINK_PLACEHOLDERS = ["id", "name", "hostname", "port", "username"] as const;

// The scheme has to be written out, so no placeholder value can turn a link into script.
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):/i;
const BLOCKED_SCHEMES = new Set(["javascript", "data", "vbscript", "file", "blob"]);
const PLACEHOLDER_PATTERN = /\{([a-zA-Z]+)\}/g;

export class SystemLinksValidationError extends Error {}

export function isAllowedSystemLinkUrl(url: string): boolean {
  const scheme = SCHEME_PATTERN.exec(url.trim())?.[1]?.toLowerCase();
  return scheme !== undefined && !BLOCKED_SCHEMES.has(scheme);
}

function unknownPlaceholders(url: string): string[] {
  return Array.from(url.matchAll(PLACEHOLDER_PATTERN), (match) => match[1]).filter(
    (name) => !(SYSTEM_LINK_PLACEHOLDERS as readonly string[]).includes(name),
  );
}

/** Checks links an administrator saves; throws on the first one that is not valid. */
export function validateSystemLinks(value: unknown): SystemLink[] {
  if (!Array.isArray(value)) throw new SystemLinksValidationError("Custom links must be a list");
  if (value.length > MAX_SYSTEM_LINKS) {
    throw new SystemLinksValidationError(`At most ${MAX_SYSTEM_LINKS} custom links are allowed`);
  }
  return value.map((item, index) => {
    const position = `Custom link ${index + 1}`;
    if (!item || typeof item !== "object") throw new SystemLinksValidationError(`${position} is not valid`);
    const { label, url } = item as Record<string, unknown>;
    const cleanLabel = typeof label === "string" ? label.trim() : "";
    const cleanUrl = typeof url === "string" ? url.trim() : "";
    if (!cleanLabel) throw new SystemLinksValidationError(`${position} needs a label`);
    if (cleanLabel.length > MAX_SYSTEM_LINK_LABEL_LENGTH) {
      throw new SystemLinksValidationError(
        `${position}: the label is longer than ${MAX_SYSTEM_LINK_LABEL_LENGTH} characters`,
      );
    }
    if (!cleanUrl) throw new SystemLinksValidationError(`${position} needs a URL`);
    if (cleanUrl.length > MAX_SYSTEM_LINK_URL_LENGTH) {
      throw new SystemLinksValidationError(
        `${position}: the URL is longer than ${MAX_SYSTEM_LINK_URL_LENGTH} characters`,
      );
    }
    if (!isAllowedSystemLinkUrl(cleanUrl)) {
      throw new SystemLinksValidationError(
        `${position}: the URL must start with a scheme such as https:// (javascript:, data:, vbscript:, file: and blob: are not allowed)`,
      );
    }
    const unknown = unknownPlaceholders(cleanUrl);
    if (unknown.length > 0) {
      throw new SystemLinksValidationError(`${position}: unknown placeholder {${unknown[0]}}`);
    }
    return { label: cleanLabel, url: cleanUrl };
  });
}

/** Reads the stored setting, skipping anything not valid rather than failing. */
export function parseSystemLinks(stored: string | undefined | null): SystemLink[] {
  if (!stored) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => {
    try {
      return validateSystemLinks([item]);
    } catch {
      return [];
    }
  });
}

/** Fills a link's placeholders with the system's values, URL-encoded; null if not allowed. */
export function expandSystemLinkUrl(url: string, values: SystemLinkValues): string | null {
  const expanded = url.replace(PLACEHOLDER_PATTERN, (match, name: string) =>
    (SYSTEM_LINK_PLACEHOLDERS as readonly string[]).includes(name)
      ? encodeURIComponent(String(values[name as keyof SystemLinkValues] ?? ""))
      : match,
  );
  return isAllowedSystemLinkUrl(expanded) ? expanded : null;
}

/** The rows of a links draft as edited in Settings, kept even while incomplete. */
export function readSystemLinksDraft(stored: string | undefined | null): SystemLink[] {
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => {
      const { label, url } = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      return { label: typeof label === "string" ? label : "", url: typeof url === "string" ? url : "" };
    });
  } catch {
    return [];
  }
}

/** Drops the rows left entirely blank, so saving does not fail on them. */
export function normalizeSystemLinksDraft(stored: string | undefined | null): string {
  return JSON.stringify(
    readSystemLinksDraft(stored)
      .map((link) => ({ label: link.label.trim(), url: link.url.trim() }))
      .filter((link) => link.label || link.url),
  );
}
