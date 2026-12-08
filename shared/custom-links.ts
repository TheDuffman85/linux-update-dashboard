/**
 * Custom links: URLs an administrator defines once and offers on every system or
 * on chosen ones. A link's URL is a template whose {{placeholders}} take the
 * system's values. Shared by the server, which stores and fills them, and the
 * client, which checks a link while it is being edited.
 */

export const CUSTOM_LINK_PLACEHOLDERS = ["id", "name", "hostname", "port", "username"] as const;
export type CustomLinkPlaceholder = (typeof CUSTOM_LINK_PLACEHOLDERS)[number];

/** The system values a link URL can use. */
export type CustomLinkValues = Record<CustomLinkPlaceholder, string | number | null | undefined>;

export const MAX_CUSTOM_LINK_NAME_LENGTH = 60;
export const MAX_CUSTOM_LINK_URL_LENGTH = 2000;
export const MAX_CUSTOM_LINK_DESCRIPTION_LENGTH = 200;

// The scheme has to be written out: a placeholder cannot start the URL, so no
// system value can turn a link into script.
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):/i;
const BLOCKED_SCHEMES = new Set(["javascript", "data", "vbscript", "file", "blob"]);
const PLACEHOLDER_PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;
// What precedes a placeholder in the host part of a URL: `scheme://` and maybe `user@`.
const AUTHORITY_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?$/i;
const BRACKETED_AUTHORITY_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?\[$/i;
const IPV6_LITERAL = /^[0-9a-f:.]+(?:%[\w.~-]+)?$/i;

// Values used to check that a link makes a URL at all.
const SAMPLE_VALUES: CustomLinkValues = {
  id: 1,
  name: "web-1",
  hostname: "web-1.example.com",
  port: 22,
  username: "admin",
};

export type CustomLinkErrorCode =
  | "nameRequired"
  | "nameTooLong"
  | "urlRequired"
  | "urlTooLong"
  | "schemeRequired"
  | "schemeNotAllowed"
  | "unknownPlaceholder"
  | "invalidUrl"
  | "descriptionTooLong";

const ERROR_MESSAGES: Record<CustomLinkErrorCode, (values: Record<string, string | number>) => string> = {
  nameRequired: () => "Enter a name",
  nameTooLong: ({ max }) => `The name can be at most ${max} characters`,
  urlRequired: () => "Enter a URL",
  urlTooLong: ({ max }) => `The URL can be at most ${max} characters`,
  schemeRequired: () => "The URL must start with a scheme, such as https://",
  schemeNotAllowed: ({ scheme }) => `${scheme}: links are not allowed`,
  unknownPlaceholder: ({ placeholder }) => `Unknown placeholder {{${placeholder}}}`,
  invalidUrl: () => "The URL is not valid",
  descriptionTooLong: ({ max }) => `The description can be at most ${max} characters`,
};

/** A link that cannot be saved. `code` and `values` let the client translate it. */
export class CustomLinkValidationError extends Error {
  constructor(
    public readonly code: CustomLinkErrorCode,
    public readonly values: Record<string, string | number> = {},
  ) {
    super(ERROR_MESSAGES[code](values));
    this.name = "CustomLinkValidationError";
  }
}

export interface CustomLinkInput {
  name: string;
  url: string;
  description: string | null;
}

function schemeOf(url: string): string | null {
  return SCHEME_PATTERN.exec(url)?.[1]?.toLowerCase() ?? null;
}

function isAllowedScheme(url: string): boolean {
  const scheme = schemeOf(url);
  return scheme !== null && !BLOCKED_SCHEMES.has(scheme);
}

function isPlaceholder(name: string): name is CustomLinkPlaceholder {
  return (CUSTOM_LINK_PLACEHOLDERS as readonly string[]).includes(name);
}

/**
 * Checks a link and returns it trimmed, with an empty description as null.
 * Throws a CustomLinkValidationError for the first problem found.
 */
export function validateCustomLink(input: {
  name?: unknown;
  url?: unknown;
  description?: unknown;
}): CustomLinkInput {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const url = typeof input.url === "string" ? input.url.trim() : "";
  const description = typeof input.description === "string" ? input.description.trim() : "";

  if (!name) throw new CustomLinkValidationError("nameRequired");
  if (name.length > MAX_CUSTOM_LINK_NAME_LENGTH) {
    throw new CustomLinkValidationError("nameTooLong", { max: MAX_CUSTOM_LINK_NAME_LENGTH });
  }
  if (!url) throw new CustomLinkValidationError("urlRequired");
  if (url.length > MAX_CUSTOM_LINK_URL_LENGTH) {
    throw new CustomLinkValidationError("urlTooLong", { max: MAX_CUSTOM_LINK_URL_LENGTH });
  }
  const scheme = schemeOf(url);
  if (scheme === null) throw new CustomLinkValidationError("schemeRequired");
  if (BLOCKED_SCHEMES.has(scheme)) {
    throw new CustomLinkValidationError("schemeNotAllowed", { scheme });
  }
  for (const match of url.matchAll(PLACEHOLDER_PATTERN)) {
    if (!isPlaceholder(match[1])) {
      throw new CustomLinkValidationError("unknownPlaceholder", { placeholder: match[1] });
    }
  }
  const sample = expandCustomLinkUrl(url, SAMPLE_VALUES);
  if (sample === null || !URL.canParse(sample)) throw new CustomLinkValidationError("invalidUrl");
  if (description.length > MAX_CUSTOM_LINK_DESCRIPTION_LENGTH) {
    throw new CustomLinkValidationError("descriptionTooLong", { max: MAX_CUSTOM_LINK_DESCRIPTION_LENGTH });
  }
  return { name, url, description: description || null };
}

/** The first problem with a link, or null when it can be saved. */
export function getCustomLinkError(input: {
  name?: unknown;
  url?: unknown;
  description?: unknown;
}): CustomLinkValidationError | null {
  try {
    validateCustomLink(input);
    return null;
  } catch (error) {
    if (error instanceof CustomLinkValidationError) return error;
    throw error;
  }
}

function fillHostname(hostname: string, prefix: string): string {
  if (hostname.includes(":") && IPV6_LITERAL.test(hostname)) {
    // An IPv6 address in the host part goes in brackets, with its zone's % escaped.
    const address = hostname.replace(/%/g, "%25");
    if (BRACKETED_AUTHORITY_PREFIX.test(prefix)) return address;
    if (AUTHORITY_PREFIX.test(prefix)) return `[${address}]`;
  }
  return encodeURIComponent(hostname);
}

/**
 * Fills a link's placeholders with a system's values, URL-encoded. An IPv6
 * hostname in the host part of the URL is bracketed instead. Null when the
 * result is not a link that may be opened or does not parse as a URL.
 */
export function expandCustomLinkUrl(url: string, values: CustomLinkValues): string | null {
  const expanded = url.replace(PLACEHOLDER_PATTERN, (match, name: string, offset: number) => {
    if (!isPlaceholder(name)) return match;
    const value = String(values[name] ?? "");
    return name === "hostname" ? fillHostname(value, url.slice(0, offset)) : encodeURIComponent(value);
  });
  // A value can make the link unparsable, such as a name with a space in the host.
  return isAllowedScheme(expanded) && URL.canParse(expanded) ? expanded : null;
}
