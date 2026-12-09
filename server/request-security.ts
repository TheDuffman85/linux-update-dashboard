import type { Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { config, hasConfiguredBaseUrl } from "./config";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
let lastTrustedPublicOrigin: string | null = null;

function normalizeHost(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseOrigin(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function getConfiguredBaseUrl(): string {
  return process.env.LUDASH_BASE_URL || config.baseUrl;
}

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

function normalizedPort(url: URL): string {
  return url.port || defaultPort(url.protocol);
}

function isLoopbackIp(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
  if (lower.startsWith("127.")) return true;
  if (lower.startsWith("::ffff:127.")) return true;
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (LOOPBACK_HOSTS.has(host)) return true;
  return isLoopbackIp(host);
}

function getCanonicalOrigin(): URL {
  const parsed = parseOrigin(getConfiguredBaseUrl());
  if (parsed) return parsed;
  return new URL("http://localhost:3001");
}

function isTrustedOriginUrl(candidate: URL): boolean {
  const canonical = getCanonicalOrigin();
  const canonicalHost = normalizeHost(canonical.hostname);
  const candidateHost = normalizeHost(candidate.hostname);

  // In local/dev mode, allow same loopback host family across ports.
  if (isLoopbackHost(canonicalHost) && isLoopbackHost(candidateHost)) {
    return candidate.protocol === "http:" || candidate.protocol === "https:";
  }

  return (
    candidate.protocol === canonical.protocol &&
    candidateHost === canonicalHost &&
    normalizedPort(candidate) === normalizedPort(canonical)
  );
}

function getHeaderOrigin(c: Context): URL | null {
  const origin = c.req.header("origin");
  if (origin) {
    const parsed = parseOrigin(origin);
    if (parsed) return parsed;
  }

  const referer = c.req.header("referer");
  if (referer) {
    const parsed = parseOrigin(referer);
    if (parsed) return new URL(parsed.origin);
  }

  return null;
}

function pickProto(c: Context): string {
  if (config.trustProxy) {
    const proto = c.req
      .header("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    if (proto === "https" || proto === "http") return `${proto}:`;
  }

  try {
    return new URL(c.req.url).protocol;
  } catch {
    return "http:";
  }
}

function pickHost(c: Context): string | null {
  if (config.trustProxy) {
    const forwardedHost = c.req.header("x-forwarded-host");
    if (forwardedHost) return forwardedHost.split(",")[0].trim();
  }
  return c.req.header("host") ?? null;
}

export function rememberTrustedPublicOrigin(value: string): boolean {
  if (hasConfiguredBaseUrl()) return false;

  const parsed = parseOrigin(value);
  if (!parsed) return false;

  const current = lastTrustedPublicOrigin
    ? parseOrigin(lastTrustedPublicOrigin)
    : null;
  if (
    current &&
    !isLoopbackHost(current.hostname) &&
    isLoopbackHost(parsed.hostname)
  ) {
    return false;
  }

  if (current?.origin === parsed.origin) return false;
  lastTrustedPublicOrigin = parsed.origin;
  return true;
}

export function getKnownPublicOrigin(): string {
  if (hasConfiguredBaseUrl()) return getCanonicalOrigin().origin;
  return lastTrustedPublicOrigin || getCanonicalOrigin().origin;
}

/**
 * Return the origin that a browser used to reach this request. Forwarded
 * headers are considered only when the deployment explicitly trusts its
 * reverse proxy.
 */
export function getPublicRequestOrigin(c: Context): string {
  if (hasConfiguredBaseUrl()) return getCanonicalOrigin().origin;

  const host = pickHost(c);
  if (host) {
    const origin = parseOrigin(`${pickProto(c)}//${host}`);
    if (origin) return origin.origin;
  }

  try {
    return new URL(c.req.url).origin;
  } catch {
    return getCanonicalOrigin().origin;
  }
}

export function isSecureRequest(c: Context): boolean {
  return getPublicRequestOrigin(c).startsWith("https://");
}

export function getTrustedPublicOrigin(c: Context): string {
  // Prefer host/proto derived from the current request.
  // This is resilient for OIDC callback requests where Referer can be absent
  // or point to the IdP.
  const host = pickHost(c);
  const requestOrigin = host ? parseOrigin(`${pickProto(c)}//${host}`) : null;
  const headerOrigin = getHeaderOrigin(c);

  if (hasConfiguredBaseUrl()) {
    // Strict: only accept if it matches the configured base URL.
    if (requestOrigin && isTrustedOriginUrl(requestOrigin))
      return requestOrigin.origin;
    if (headerOrigin && isTrustedOriginUrl(headerOrigin))
      return headerOrigin.origin;
    return getCanonicalOrigin().origin;
  }

  // No explicit base URL:
  // - Prefer browser Origin/Referer only when it targets the same host.
  // - This preserves https offload scenarios while avoiding OIDC callback
  //   referers that point to the IdP host.
  if (headerOrigin) {
    if (!requestOrigin) return headerOrigin.origin;
    if (
      normalizeHost(headerOrigin.hostname) ===
      normalizeHost(requestOrigin.hostname)
    ) {
      return headerOrigin.origin;
    }
  }
  if (requestOrigin) return requestOrigin.origin;
  if (headerOrigin) return headerOrigin.origin;
  return getCanonicalOrigin().origin;
}

/**
 * Whether the browser may be sent back to `value` after an SSO sign-in.
 * Without a configured base URL only the host the request came in on is
 * trusted, plus loopback origins (Vite dev server on another port), so a
 * Referer from another site cannot turn the sign-in into an open redirect.
 */
export function isTrustedReturnOrigin(value: string, requestOrigin: string): boolean {
  const parsed = parseOrigin(value);
  if (!parsed) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (hasConfiguredBaseUrl()) return isTrustedOriginUrl(parsed);

  const request = parseOrigin(requestOrigin);
  if (!request) return false;
  const host = normalizeHost(parsed.hostname);
  const requestHost = normalizeHost(request.hostname);
  if (isLoopbackHost(host) && isLoopbackHost(requestHost)) return true;
  // The scheme and port may differ behind a TLS-terminating proxy that is not trusted.
  return host === requestHost;
}

/**
 * Whether a browser request comes from another origin than the one it was sent
 * to. Requests without Origin or Sec-Fetch-Site (non-browser clients) pass.
 */
export function isCrossOriginBrowserRequest(c: Context): boolean {
  if (c.req.header("sec-fetch-site") === "cross-site") return true;
  const origin = c.req.header("origin");
  if (!origin) return false;
  const parsed = parseOrigin(origin);
  return !parsed || parsed.origin !== getPublicRequestOrigin(c);
}

/**
 * The client address as seen by the outermost trusted proxy. Proxies append
 * to X-Forwarded-For, so everything left of the entries they added is
 * whatever the client chose to send and must not be trusted.
 */
function pickForwardedFor(header: string | undefined, hops: number): string | null {
  const entries = (header ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return null;
  return entries[Math.max(0, entries.length - hops)];
}

export function getClientIp(c: Context): string | null {
  if (config.trustProxy) {
    const forwarded =
      pickForwardedFor(c.req.header("x-forwarded-for"), config.trustedProxyHops || 1) ||
      c.req.header("x-real-ip")?.trim();
    if (forwarded) return forwarded;
  }

  // Requests handled without a socket (app.request in-process) have no address.
  let directIp: string | undefined;
  try {
    directIp = getConnInfo(c).remote.address;
  } catch {
    return null;
  }
  return directIp ? directIp.trim() : null;
}

export function isLoopbackRequest(c: Context): boolean {
  const ip = getClientIp(c);
  if (!ip) return false;
  return isLoopbackIp(ip);
}

export const __testing = {
  resetKnownPublicOrigin() {
    lastTrustedPublicOrigin = null;
  },
};
