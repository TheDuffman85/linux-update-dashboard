import { Hono } from "hono";
import type { Context } from "hono";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { and, eq, count as countFn, sql } from "drizzle-orm";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { generateSecret, generateURI, verify } from "otplib";
import { getDb } from "../db";
import { users, webauthnCredentials } from "../db/schema";
import {
  hashPassword,
  isLinkedAccount,
  isOidcOnlyAccount,
  validatePassword,
  verifyPassword,
} from "../auth/password";
import { config } from "../config";
import { getEncryptor } from "../security";
import {
  createSession,
  getSession,
  type SessionData,
  getSessionToken,
  clearSession,
  revokeSession,
  initSession,
  isSessionVersionCurrent,
  OIDC_SESSION_LIFETIME,
} from "../auth/session";
import * as wa from "../auth/webauthn";
import { issueWebAuthnChallenge, consumeWebAuthnChallenge } from "../auth/webauthn-challenge";
import * as oidc from "../auth/oidc";
import {
  getOidcAutoLoginState,
  hasOidcSettings,
  hasUsablePasskeys,
  isOidcAutoLinkEnabled,
  isPasswordLoginDisabled,
} from "../auth/auth-config";
import { applyOidcLogout, endOidcIdentitySessions } from "../auth/oidc-logout";
import {
  closeEndedSessionSockets,
  closeSessionSockets,
  rebindSessionSockets,
} from "../services/session-sockets";
import { requestSync } from "../services/telegram/bot";
import {
  countUserApiTokens,
  deleteUserTelegramLinks,
  findOidcAutoLinkTarget,
  getUserById,
  getUserByOidcIdentity,
  linkOidcIdentity,
  summarizeOidcLink,
  unlinkOidcIdentity,
  updateLinkedOidcIdentity,
  wouldUnlinkRemoveLastAdmin,
} from "../services/user-service";
import { logger } from "../logger";
import { rateLimit } from "../middleware/rate-limit";
import {
  getKnownPublicOrigin,
  getTrustedPublicOrigin,
  isSecureRequest,
  isTrustedReturnOrigin,
} from "../request-security";
import { getAppName } from "../services/branding-service";
import { asObject } from "../utils/request-input";

// Pre-computed dummy hash for timing-safe login (L1)
const DUMMY_HASH = await hashPassword("timing-safe-dummy-password-pad");
const TOTP_SETUP_COOKIE = "ludash_totp_setup";
const TOTP_EPOCH_TOLERANCE_SECONDS = 30;
const TOTP_SETUP_MAX_AGE_SECONDS = 300;
const TOTP_CODE_PATTERN = /^\d{6}$/;
const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_LIMIT_BLOCK_MS = 15 * 60 * 1000;
const PASSWORD_MAX_FAILURES = 10;
const TOTP_MAX_FAILURES = 5;
const MAX_AUTH_FAILURE_BUCKETS = 10_000;
const MAX_CONCURRENT_PASSWORD_VERIFICATIONS = 8;

interface AuthFailureBucket {
  failures: number;
  firstFailureAt: number;
  blockedUntil: number;
}

const passwordFailureBuckets = new Map<string, AuthFailureBucket>();
const totpFailureBuckets = new Map<string, AuthFailureBucket>();
let activePasswordVerifications = 0;

function getAccountAttemptKey(username: string): string {
  return username.trim().toLowerCase().slice(0, 254);
}

function pruneAuthFailureBuckets(
  buckets: Map<string, AuthFailureBucket>,
  now = Date.now(),
): void {
  for (const [key, bucket] of buckets) {
    if (
      bucket.blockedUntil <= now &&
      now - bucket.firstFailureAt > AUTH_RATE_LIMIT_WINDOW_MS
    ) {
      buckets.delete(key);
    }
  }
  while (buckets.size >= MAX_AUTH_FAILURE_BUCKETS) {
    const oldestUnblocked = Array.from(buckets).find(
      ([, bucket]) => bucket.blockedUntil <= now,
    )?.[0];
    if (!oldestUnblocked) break;
    buckets.delete(oldestUnblocked);
  }
}

function getAuthThrottleRetryAfter(
  buckets: Map<string, AuthFailureBucket>,
  key: string,
  now = Date.now(),
): number | null {
  const bucket = buckets.get(key);
  if (!bucket || bucket.blockedUntil <= now) return null;
  return Math.max(1, Math.ceil((bucket.blockedUntil - now) / 1000));
}

function recordAuthFailure(
  buckets: Map<string, AuthFailureBucket>,
  key: string,
  maxFailures: number,
  now = Date.now(),
): void {
  pruneAuthFailureBuckets(buckets, now);
  const current = buckets.get(key);
  if (!current && buckets.size >= MAX_AUTH_FAILURE_BUCKETS) return;
  const bucket =
    current && now - current.firstFailureAt <= AUTH_RATE_LIMIT_WINDOW_MS
      ? current
      : { failures: 0, firstFailureAt: now, blockedUntil: 0 };
  bucket.failures += 1;
  if (bucket.failures >= maxFailures)
    bucket.blockedUntil = now + AUTH_RATE_LIMIT_BLOCK_MS;
  buckets.set(key, bucket);
}

function clearAuthFailures(
  buckets: Map<string, AuthFailureBucket>,
  key: string,
): void {
  buckets.delete(key);
}

function authThrottleResponse(c: Context, retryAfter: number) {
  c.header("Retry-After", String(retryAfter));
  return c.json({ error: "Too many authentication attempts" }, 429);
}

function passwordChangeRequiredResponse(c: Context) {
  return c.json(
    { error: "Change your password to continue", code: "PASSWORD_CHANGE_REQUIRED" },
    403,
  );
}

function linkedSsoPasskeyResponse(c: Context) {
  return c.json({ error: "Sign in with your password or a passkey to manage passkeys" }, 403);
}

function accountDisabledResponse(c: Context) {
  return c.json({ error: "This account is disabled" }, 403);
}

function isBearerTokenRequest(c: Context): boolean {
  return c.req.header("authorization")?.startsWith("Bearer ") === true;
}

function upsertOidcUser(params: {
  username: string;
  preferredUsername?: string;
  role: oidc.UserRole;
  issuer: string;
  subject: string;
}) {
  const db = getDb();
  let user = db
    .select()
    .from(users)
    .where(
      and(
        eq(users.oidcIssuer, params.issuer),
        eq(users.oidcSubject, params.subject),
      ),
    )
    .get();

  // A linked account keeps its local username, role and sessions.
  if (user && isLinkedAccount(user)) {
    updateLinkedOidcIdentity(user.id, params);
    return getUserById(user.id)!;
  }

  // Off by default: unlike the claim below, this trusts a username the provider
  // reports, so the account's local credentials and role stay out of its reach.
  if (
    params.preferredUsername &&
    (!user || isOidcOnlyAccount(user)) &&
    isOidcAutoLinkEnabled()
  ) {
    const target = findOidcAutoLinkTarget(params.preferredUsername);
    if (target && linkOidcIdentity(target.id, params, "username")) {
      logger.warn("User management: linked SSO identity by username, ownership not verified", {
        target: target.username,
        issuer: params.issuer,
        ssoUsername: params.username,
      });
      return getUserById(target.id)!;
    }
  }

  // Older versions keyed OIDC users by username only. Claim only passwordless
  // rows so an IdP username can never take over a local account.
  if (!user) {
    const legacy = db
      .select()
      .from(users)
      .where(eq(users.username, params.username))
      .get();
    if (legacy && !legacy.passwordHash && !legacy.oidcSubject) user = legacy;
  }

  const usernameOwner = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, params.username))
    .get();
  const identitySuffix = createHash("sha256")
    .update(`${params.issuer}\n${params.subject}`, "utf8")
    .digest("hex")
    .slice(0, 12);
  const storedUsername =
    !usernameOwner || usernameOwner.id === user?.id
      ? params.username
      : `${params.username.slice(0, 236)}#oidc-${identitySuffix}`;

  if (!user) {
    return db
      .insert(users)
      .values({
        username: storedUsername,
        isAdmin: 0,
        role: params.role,
        authProvider: "oidc",
        oidcIssuer: params.issuer,
        oidcSubject: params.subject,
      })
      .returning()
      .get();
  }

  db.update(users)
    .set({
      username: storedUsername,
      role: params.role,
      authProvider: "oidc",
      oidcIssuer: params.issuer,
      oidcSubject: params.subject,
      // Sessions on other devices stay signed in and follow the new role, which is
      // read on every request. Only claiming an account without an identity ends them.
      ...(user.oidcSubject ? {} : { sessionVersion: user.sessionVersion + 1 }),
    })
    .where(eq(users.id, user.id))
    .run();
  return db.select().from(users).where(eq(users.id, user.id)).get()!;
}

function normalizeTotpCode(value: string): string {
  return value.replace(/\s+/g, "");
}

function isValidTotpCode(code: string): boolean {
  return TOTP_CODE_PATTERN.test(code);
}

function signShortValue(value: string): string {
  const signature = createHmac("sha256", config.secretKey)
    .update(value)
    .digest("base64url");
  return `${value}.${signature}`;
}

function verifyShortValue(token: string | undefined): string | null {
  if (!token) return null;
  const separatorIndex = token.lastIndexOf(".");
  if (separatorIndex <= 0) return null;

  const value = token.slice(0, separatorIndex);
  const signature = token.slice(separatorIndex + 1);
  const expectedSignature = createHmac("sha256", config.secretKey)
    .update(value)
    .digest("base64url");
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);
  if (
    signatureBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(signatureBuffer, expectedBuffer)
  ) {
    return null;
  }
  return value;
}

interface TotpSetupState {
  secret: string;
  userId: number;
  sessionVersion: number;
  exp: number;
}

function signTotpSetupState(state: TotpSetupState): string {
  return signShortValue(
    Buffer.from(JSON.stringify(state), "utf8").toString("base64url"),
  );
}

function verifyTotpSetupState(
  token: string | undefined,
): TotpSetupState | null {
  const encoded = verifyShortValue(token);
  if (!encoded) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    );
    if (
      !parsed ||
      typeof parsed.secret !== "string" ||
      typeof parsed.userId !== "number" ||
      typeof parsed.sessionVersion !== "number" ||
      typeof parsed.exp !== "number" ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return parsed as TotpSetupState;
  } catch {
    return null;
  }
}

async function verifyTotpCode(
  code: string,
  encryptedSecret: string,
  afterTimeStep?: number | null,
): Promise<number | null> {
  if (!isValidTotpCode(code)) return null;
  const secret = getEncryptor().decrypt(encryptedSecret);
  try {
    const result = await verify({
      token: code,
      secret,
      epochTolerance: TOTP_EPOCH_TOLERANCE_SECONDS,
      afterTimeStep: afterTimeStep ?? undefined,
    });
    return result.valid && "timeStep" in result ? result.timeStep : null;
  } catch {
    return null;
  }
}

function markTotpStepUsed(userId: number, timeStep: number): boolean {
  const result = getDb().run(sql`
    UPDATE users
    SET last_totp_step = ${timeStep}
    WHERE id = ${userId}
      AND (last_totp_step IS NULL OR last_totp_step < ${timeStep})
  `);
  return result.changes > 0;
}

const OIDC_LINK_INTENT_COOKIE = "ludash_oidc_link_intent";
const OIDC_LINK_PENDING_COOKIE = "ludash_oidc_link_pending";
const OIDC_LINK_MAX_AGE_SECONDS = 300;

/** A link started from a local session, on its way through the identity provider. */
interface OidcLinkIntent {
  purpose: "oidc-link-intent";
  userId: number;
  sessionVersion: number;
  state: string;
  exp: number;
}

/** An identity the provider confirmed, waiting for the account holder to confirm the link. */
interface OidcLinkPending {
  purpose: "oidc-link-pending";
  userId: number;
  sessionVersion: number;
  issuer: string;
  subject: string;
  username: string;
  role: oidc.UserRole;
  exp: number;
}

function setOidcLinkCookie(c: Context, name: string, value: OidcLinkIntent | OidcLinkPending) {
  setCookie(
    c,
    name,
    signShortValue(Buffer.from(JSON.stringify(value), "utf8").toString("base64url")),
    {
      maxAge: OIDC_LINK_MAX_AGE_SECONDS,
      httpOnly: true,
      // Lax: both cookies must come back with the redirect from the identity provider.
      sameSite: "Lax",
      secure: isSecureRequest(c),
      path: "/",
    },
  );
}

function readOidcLinkCookie(
  c: Context,
  name: string,
  purpose: string,
): Record<string, unknown> | null {
  const encoded = verifyShortValue(getCookie(c, name));
  if (!encoded) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return parsed?.purpose === purpose &&
      typeof parsed.exp === "number" &&
      parsed.exp >= Math.floor(Date.now() / 1000)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function readOidcLinkIntent(c: Context, state: string | undefined): OidcLinkIntent | null {
  const intent = readOidcLinkCookie(c, OIDC_LINK_INTENT_COOKIE, "oidc-link-intent");
  // A sign-in started after this link replaced the state, so it stays a sign-in.
  return intent && state && intent.state === state
    ? (intent as unknown as OidcLinkIntent)
    : null;
}

/** The pending link of this session; a changed session version invalidates it. */
function readOidcLinkPending(c: Context, session: SessionData): OidcLinkPending | null {
  const pending = readOidcLinkCookie(c, OIDC_LINK_PENDING_COOKIE, "oidc-link-pending");
  return pending &&
    pending.userId === session.userId &&
    pending.sessionVersion === (session.sessionVersion ?? 0)
    ? (pending as unknown as OidcLinkPending)
    : null;
}

/** Sign-in links are managed from local sessions, never with the identity provider alone. */
async function requireLocalSession(c: Context): Promise<SessionData | Response> {
  if (isBearerTokenRequest(c)) {
    return c.json({ error: "API tokens cannot access management endpoints" }, 403);
  }
  const session = await getSession(c);
  if (!session) return c.json({ error: "Not authenticated" }, 401);
  if (session.authMethod !== "password" && session.authMethod !== "passkey") {
    return c.json(
      { error: "Sign in with your password or a passkey to manage the SSO link" },
      403,
    );
  }
  if (session.passwordChangeRequired) return passwordChangeRequiredResponse(c);
  return session;
}

/**
 * Checks the account's current password with the same per-account failure limit
 * as login, so a signed-in session cannot be used to guess it. Returns the refusal, if any.
 */
async function verifyCurrentPassword(
  c: Context,
  user: { username: string; passwordHash: string | null },
  password: string,
): Promise<Response | null> {
  if (password.length > 1024 || !user.passwordHash) {
    return c.json({ error: "Current password is incorrect" }, 401);
  }

  const accountAttemptKey = getAccountAttemptKey(user.username);
  const accountRetryAfter = getAuthThrottleRetryAfter(passwordFailureBuckets, accountAttemptKey);
  if (accountRetryAfter !== null) return authThrottleResponse(c, accountRetryAfter);
  if (activePasswordVerifications >= MAX_CONCURRENT_PASSWORD_VERIFICATIONS) {
    return authThrottleResponse(c, 1);
  }
  let valid = false;
  activePasswordVerifications += 1;
  try {
    valid = await verifyPassword(password, user.passwordHash);
  } finally {
    activePasswordVerifications -= 1;
  }
  if (!valid) {
    recordAuthFailure(passwordFailureBuckets, accountAttemptKey, PASSWORD_MAX_FAILURES);
    return c.json({ error: "Current password is incorrect" }, 401);
  }
  clearAuthFailures(passwordFailureBuckets, accountAttemptKey);
  return null;
}

/**
 * Asks the account holder for the password and authenticator code before a sign-in
 * method changes, with the same throttling as login. Returns the refusal, if any.
 */
export async function verifyAccountHolder(
  c: Context,
  user: NonNullable<ReturnType<typeof getUserById>>,
): Promise<Response | null> {
  const body = asObject(await c.req.json().catch(() => null));
  const password = typeof body?.password === "string" ? body.password : "";
  const totpCode = typeof body?.totpCode === "string" ? normalizeTotpCode(body.totpCode) : "";
  if (!password) return c.json({ error: "Current password required" }, 400);
  const passwordRefusal = await verifyCurrentPassword(c, user, password);
  if (passwordRefusal) return passwordRefusal;

  if (user.totpEnabled === 1 && user.totpSecret) {
    const totpAttemptKey = String(user.id);
    const totpRetryAfter = getAuthThrottleRetryAfter(totpFailureBuckets, totpAttemptKey);
    if (totpRetryAfter !== null) return authThrottleResponse(c, totpRetryAfter);
    const timeStep = await verifyTotpCode(totpCode, user.totpSecret, user.lastTotpStep);
    if (!timeStep || !markTotpStepUsed(user.id, timeStep)) {
      recordAuthFailure(totpFailureBuckets, totpAttemptKey, TOTP_MAX_FAILURES);
      return c.json({ error: "Invalid authenticator code" }, 401);
    }
    clearAuthFailures(totpFailureBuckets, totpAttemptKey);
  }
  return null;
}

/** The authenticator transports a registration response lists, if any. */
function parseTransports(response: unknown): string[] {
  const transports = asObject(response)?.transports;
  return Array.isArray(transports)
    ? transports.filter((transport): transport is string => typeof transport === "string")
    : [];
}

/** Derive WebAuthn origin and rpId from the incoming request headers. */
function getWebAuthnParams(c: Context): { origin: string; rpId: string } {
  const origin = getTrustedPublicOrigin(c);
  return { origin, rpId: new URL(origin).hostname };
}

const OIDC_ID_TOKEN_COOKIE = "ludash_oidc_id_token";
const MAX_ID_TOKEN_COOKIE_LENGTH = 3800;

/**
 * Live output streams are authorized when they connect. After a change that
 * ends a user's sessions, keep this browser's streams on its reissued token
 * and close the ones whose session ended.
 */
async function closeEndedStreams(
  previousToken: string | undefined,
  token: string,
): Promise<void> {
  if (previousToken) rebindSessionSockets(previousToken, token);
  await closeEndedSessionSockets();
}

const auth = new Hono();

// --- Status ---
auth.get("/status", async (c) => {
  const db = getDb();
  const result = db.select({ count: countFn() }).from(users).get();
  const hasUsers = (result?.count ?? 0) > 0;

  const session = await getSession(c);
  const oidcEnabled = oidc.isConfigured();

  const passwordLoginDisabled = isPasswordLoginDisabled();
  // Passkeys on SSO-only accounts cannot sign in, but still offer the button
  // while SSO is enabled so they get a clear "use SSO instead" response.
  const passkeysEnabled =
    hasUsablePasskeys() ||
    (oidcEnabled &&
      (db.select({ count: countFn() }).from(webauthnCredentials).get()?.count ?? 0) > 0);

  let hasPassword = false;
  let totpEnabled = false;
  let passkeysAvailable = false;
  if (session) {
    const user = db
      .select({
        passwordHash: users.passwordHash,
        totpEnabled: users.totpEnabled,
        authProvider: users.authProvider,
      })
      .from(users)
      .where(eq(users.id, session.userId))
      .get();
    // An SSO session on a linked account cannot manage the local credentials.
    hasPassword = !!user?.passwordHash && !session.linkedSso;
    totpEnabled = user?.totpEnabled === 1 && !session.linkedSso;
    passkeysAvailable = !isOidcOnlyAccount(user ?? null) && !session.linkedSso;
  }

  return c.json({
    // With password login disabled, the first OIDC sign-in bootstraps the instance instead.
    setupRequired: !hasUsers && !passwordLoginDisabled,
    authenticated: !!session,
    user: session || null,
    oidcEnabled,
    // The login page redirects straight to the provider while SSO is the only sign-in method.
    oidcAutoLogin: oidcEnabled && getOidcAutoLoginState().active,
    passwordLoginDisabled,
    passkeysEnabled,
    hasPassword,
    totpEnabled,
    passkeysAvailable,
  });
});

// --- Setup ---
auth.post("/setup", rateLimit(3, 60_000), async (c) => {
  if (isPasswordLoginDisabled()) {
    return c.json({ error: "Password login is disabled" }, 403);
  }
  const db = getDb();
  const result = db.select({ count: countFn() }).from(users).get();
  if ((result?.count ?? 0) > 0) {
    return c.json({ error: "Setup already completed" }, 400);
  }

  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (username.length > 128 || password.length > 1024) {
    return c.json({ error: "Username or password is too long" }, 400);
  }
  if (!username.trim() || !password) {
    return c.json({ error: "Username and password required" }, 400);
  }
  const pwError = validatePassword(password);
  if (pwError) {
    return c.json({ error: pwError }, 400);
  }

  const pwHash = await hashPassword(password);
  const user = db.transaction((tx) => {
    if ((tx.select({ count: countFn() }).from(users).get()?.count ?? 0) > 0) return null;
    return tx.insert(users)
      .values({
        username,
        passwordHash: pwHash,
        isAdmin: 1,
        role: "admin",
        // Automatic linking only covers accounts that existed before it was turned on.
        oidcAutoLinkBlocked: isOidcAutoLinkEnabled() ? 1 : 0,
      })
      .returning({ id: users.id }).get();
  });
  if (!user) return c.json({ error: "Setup already completed" }, 400);

  await createSession(c, user.id, username, "password");
  return c.json({ status: "ok", userId: user.id });
});

// --- Login ---
auth.post("/login", rateLimit(5, 60_000), async (c) => {
  const db = getDb();
  if (isPasswordLoginDisabled()) {
    return c.json({ error: "Password login is disabled" }, 403);
  }

  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";
  const totpCode =
    typeof body.totpCode === "string" ? normalizeTotpCode(body.totpCode) : "";
  if (username.length > 254 || password.length > 1024) {
    return c.json({ error: "Invalid credentials" }, 401);
  }
  if (!username.trim() || !password) {
    return c.json({ error: "Username and password required" }, 400);
  }

  const accountAttemptKey = getAccountAttemptKey(username);
  const accountRetryAfter = getAuthThrottleRetryAfter(
    passwordFailureBuckets,
    accountAttemptKey,
  );
  if (accountRetryAfter !== null)
    return authThrottleResponse(c, accountRetryAfter);
  if (activePasswordVerifications >= MAX_CONCURRENT_PASSWORD_VERIFICATIONS) {
    return authThrottleResponse(c, 1);
  }

  const user = db
    .select()
    .from(users)
    .where(eq(users.username, username))
    .get();

  // Always run password verification to prevent timing-based user enumeration
  let valid = false;
  activePasswordVerifications += 1;
  try {
    valid = user?.passwordHash
      ? await verifyPassword(password, user.passwordHash)
      : await verifyPassword(password, DUMMY_HASH).then(() => false);
  } finally {
    activePasswordVerifications -= 1;
  }

  if (!valid) {
    recordAuthFailure(
      passwordFailureBuckets,
      accountAttemptKey,
      PASSWORD_MAX_FAILURES,
    );
    return c.json({ error: "Invalid credentials" }, 401);
  }
  clearAuthFailures(passwordFailureBuckets, accountAttemptKey);
  if (user!.disabled === 1) return accountDisabledResponse(c);

  if (user!.totpEnabled === 1 && user!.totpSecret) {
    const totpAttemptKey = String(user!.id);
    const totpRetryAfter = getAuthThrottleRetryAfter(
      totpFailureBuckets,
      totpAttemptKey,
    );
    if (totpRetryAfter !== null) return authThrottleResponse(c, totpRetryAfter);
    if (!totpCode) {
      return c.json(
        { error: "Authenticator code required", requiresTotp: true },
        401,
      );
    }
    const timeStep = await verifyTotpCode(
      totpCode,
      user!.totpSecret,
      user!.lastTotpStep,
    );
    if (!timeStep || !markTotpStepUsed(user!.id, timeStep)) {
      recordAuthFailure(totpFailureBuckets, totpAttemptKey, TOTP_MAX_FAILURES);
      return c.json(
        { error: "Invalid authenticator code", requiresTotp: true },
        401,
      );
    }
    clearAuthFailures(totpFailureBuckets, totpAttemptKey);
  }

  // An administrator may have reset the credentials during verification.
  if (!isSessionVersionCurrent(user!.id, user!.sessionVersion)) {
    return c.json({ error: "Invalid credentials" }, 401);
  }
  await createSession(c, user!.id, user!.username, "password");
  return c.json({
    status: "ok",
    user: { id: user!.id, username: user!.username },
  });
});

// --- Logout ---
auth.post("/logout", async (c) => {
  const session = await getSession(c);
  const sessionToken = getSessionToken(c);
  const idToken = getCookie(c, OIDC_ID_TOKEN_COOKIE);
  clearSession(c);
  // Only a verified token names a sign-in that may be ended.
  if (session && sessionToken) revokeSession(sessionToken);
  if (sessionToken) closeSessionSockets(sessionToken);
  deleteCookie(c, OIDC_ID_TOKEN_COOKIE, { path: "/" });

  // RP-initiated logout: send SSO users to the provider so its session ends too.
  if (session?.authMethod === "oidc" && oidc.isEndSessionEnabled()) {
    try {
      const redirectUrl = oidc.getEndSessionUrl(
        `${getTrustedPublicOrigin(c)}/login`,
        idToken,
      );
      if (redirectUrl) return c.json({ status: "ok", redirectUrl });
    } catch (e) {
      console.warn(
        `OIDC end-session URL could not be built; logging out locally: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  return c.json({ status: "ok" });
});

// --- TOTP ---
auth.post("/totp/setup", rateLimit(5, 60_000), async (c) => {
  if (isBearerTokenRequest(c)) {
    return c.json(
      { error: "API tokens cannot access management endpoints" },
      403,
    );
  }
  const session = await getSession(c);
  if (!session) return c.json({ error: "Not authenticated" }, 401);
  if (session.authMethod !== "password") {
    return c.json(
      { error: "Log in with your password before setting up TOTP" },
      403,
    );
  }
  if (session.passwordChangeRequired) return passwordChangeRequiredResponse(c);

  const db = getDb();
  const user = db
    .select()
    .from(users)
    .where(eq(users.id, session.userId))
    .get();
  if (!user?.passwordHash) {
    return c.json({ error: "No password set for this account" }, 400);
  }
  if (user.totpEnabled === 1) {
    return c.json({ error: "TOTP is already enabled for this account" }, 400);
  }

  const secret = generateSecret();
  const otpauthUrl = generateURI({
    issuer: getAppName(),
    label: user.username,
    secret,
  });

  setCookie(
    c,
    TOTP_SETUP_COOKIE,
    signTotpSetupState({
      secret,
      userId: session.userId,
      sessionVersion: session.sessionVersion ?? 0,
      exp: Math.floor(Date.now() / 1000) + TOTP_SETUP_MAX_AGE_SECONDS,
    }),
    {
      maxAge: TOTP_SETUP_MAX_AGE_SECONDS,
      httpOnly: true,
      sameSite: "Strict",
      secure: isSecureRequest(c),
      path: "/",
    },
  );

  return c.json({ secret, otpauthUrl });
});

auth.post("/totp/enable", rateLimit(5, 60_000), async (c) => {
  if (isBearerTokenRequest(c)) {
    return c.json(
      { error: "API tokens cannot access management endpoints" },
      403,
    );
  }
  const session = await getSession(c);
  if (!session) return c.json({ error: "Not authenticated" }, 401);
  if (session.authMethod !== "password") {
    return c.json(
      { error: "Log in with your password before setting up TOTP" },
      403,
    );
  }
  if (session.passwordChangeRequired) return passwordChangeRequiredResponse(c);

  const body = asObject(await c.req.json().catch(() => null));
  const code =
    typeof body?.code === "string" ? normalizeTotpCode(body.code) : "";
  if (!code) return c.json({ error: "Authenticator code required" }, 400);
  if (!isValidTotpCode(code))
    return c.json({ error: "Invalid authenticator code" }, 400);

  const setupState = verifyTotpSetupState(getCookie(c, TOTP_SETUP_COOKIE));
  if (
    !setupState ||
    setupState.userId !== session.userId ||
    setupState.sessionVersion !== (session.sessionVersion ?? 0)
  ) {
    return c.json({ error: "TOTP setup expired. Start setup again." }, 400);
  }

  const db = getDb();
  const user = db
    .select()
    .from(users)
    .where(eq(users.id, session.userId))
    .get();
  if (!user?.passwordHash) {
    return c.json({ error: "No password set for this account" }, 400);
  }
  if (user.totpEnabled === 1) {
    return c.json({ error: "TOTP is already enabled for this account" }, 400);
  }

  const result = await verify({
    token: code,
    secret: setupState.secret,
    epochTolerance: TOTP_EPOCH_TOLERANCE_SECONDS,
  }).catch(() => ({ valid: false }));
  if (!result.valid) {
    return c.json({ error: "Invalid authenticator code" }, 400);
  }

  db.update(users)
    .set({
      totpSecret: getEncryptor().encrypt(setupState.secret),
      totpEnabled: 1,
      lastTotpStep: null,
      sessionVersion: user.sessionVersion + 1,
    })
    .where(eq(users.id, session.userId))
    .run();
  deleteCookie(c, TOTP_SETUP_COOKIE, { path: "/" });
  await closeEndedStreams(
    getSessionToken(c),
    await createSession(c, user.id, user.username, "password"),
  );

  return c.json({ status: "ok", totpEnabled: true });
});

auth.delete("/totp", rateLimit(5, 60_000), async (c) => {
  if (isBearerTokenRequest(c)) {
    return c.json(
      { error: "API tokens cannot access management endpoints" },
      403,
    );
  }
  const session = await getSession(c);
  if (!session) return c.json({ error: "Not authenticated" }, 401);
  if (session.authMethod !== "password") {
    return c.json(
      { error: "Log in with your password before disabling TOTP" },
      403,
    );
  }
  if (session.passwordChangeRequired) return passwordChangeRequiredResponse(c);

  const db = getDb();
  const user = db
    .select()
    .from(users)
    .where(eq(users.id, session.userId))
    .get();
  if (!user?.passwordHash) {
    return c.json({ error: "No password set for this account" }, 400);
  }
  if (user.totpEnabled !== 1 || !user.totpSecret) {
    return c.json({ error: "TOTP is not enabled for this account" }, 400);
  }
  // Turning off the second factor takes both factors, not the password alone.
  const refusal = await verifyAccountHolder(c, user);
  if (refusal) return refusal;
  if (!isSessionVersionCurrent(user.id, session.sessionVersion ?? 0)) {
    return c.json({ error: "Not authenticated" }, 401);
  }

  db.update(users)
    .set({
      totpSecret: null,
      totpEnabled: 0,
      lastTotpStep: null,
      sessionVersion: user.sessionVersion + 1,
    })
    .where(eq(users.id, session.userId))
    .run();
  await closeEndedStreams(
    getSessionToken(c),
    await createSession(c, user.id, user.username, "password"),
  );

  return c.json({ status: "ok", totpEnabled: false });
});

// --- Current user ---
auth.get("/me", async (c) => {
  const session = await getSession(c);
  if (!session) {
    return c.json({ error: "Not authenticated" }, 401);
  }
  return c.json({ user: session });
});

// --- Change Password ---
auth.post("/change-password", rateLimit(5, 60_000), async (c) => {
  const session = await getSession(c);
  if (!session) {
    return c.json({ error: "Not authenticated" }, 401);
  }
  // Replacing the password issues a password session, which would skip TOTP here.
  if (session.linkedSso) {
    return c.json({ error: "Sign in with your password to change it" }, 403);
  }

  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const currentPassword =
    typeof body.currentPassword === "string" ? body.currentPassword : "";
  const newPassword =
    typeof body.newPassword === "string" ? body.newPassword : "";
  if (currentPassword.length > 1024 || newPassword.length > 1024) {
    return c.json({ error: "Password is too long" }, 400);
  }
  if (!currentPassword || !newPassword) {
    return c.json({ error: "Current and new password required" }, 400);
  }

  const db = getDb();
  const user = db
    .select()
    .from(users)
    .where(eq(users.id, session.userId))
    .get();

  if (!user?.passwordHash) {
    return c.json({ error: "No password set for this account" }, 400);
  }

  const passwordRefusal = await verifyCurrentPassword(c, user, currentPassword);
  if (passwordRefusal) return passwordRefusal;

  const pwError = validatePassword(newPassword);
  if (pwError) {
    return c.json({ error: pwError }, 400);
  }
  if (newPassword === currentPassword) {
    return c.json(
      { error: "New password must be different from the current password" },
      400,
    );
  }

  const newHash = await hashPassword(newPassword);
  db.update(users)
    .set({
      passwordHash: newHash,
      passwordChangeRequired: 0,
      sessionVersion: user.sessionVersion + 1,
    })
    .where(eq(users.id, session.userId))
    .run();
  deleteUserTelegramLinks(user.id);
  requestSync();

  await closeEndedStreams(
    getSessionToken(c),
    await createSession(c, user.id, user.username, "password"),
  );

  return c.json({ status: "ok" });
});

// --- WebAuthn Registration ---
auth.post("/webauthn/register/options", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Not authenticated" }, 401);
  if (session.passwordChangeRequired) return passwordChangeRequiredResponse(c);
  if (session.linkedSso) return linkedSsoPasskeyResponse(c);

  const db = getDb();
  const account = db
    .select({
      authProvider: users.authProvider,
      passwordHash: users.passwordHash,
    })
    .from(users)
    .where(eq(users.id, session.userId))
    .get();
  if (isOidcOnlyAccount(account ?? null)) {
    return c.json(
      { error: "Passkeys cannot be registered for OIDC-only accounts" },
      403,
    );
  }
  const existing = db
    .select({ credentialId: webauthnCredentials.credentialId })
    .from(webauthnCredentials)
    .where(eq(webauthnCredentials.userId, session.userId))
    .all();

  const { rpId } = getWebAuthnParams(c);
  const options = await wa.getRegistrationOptions(
    session.userId,
    session.username,
    existing,
    rpId,
  );

  setCookie(c, "webauthn_challenge", issueWebAuthnChallenge(options.challenge, "register", session.userId), {
    httpOnly: true,
    sameSite: "Strict",
    secure: isSecureRequest(c),
    maxAge: 300,
    path: "/",
  });

  return c.json(options);
});

auth.post("/webauthn/register/verify", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Not authenticated" }, 401);
  if (session.passwordChangeRequired) return passwordChangeRequiredResponse(c);
  if (session.linkedSso) return linkedSsoPasskeyResponse(c);

  const account = getDb()
    .select({
      authProvider: users.authProvider,
      passwordHash: users.passwordHash,
    })
    .from(users)
    .where(eq(users.id, session.userId))
    .get();
  if (isOidcOnlyAccount(account ?? null)) {
    return c.json(
      { error: "Passkeys cannot be registered for OIDC-only accounts" },
      403,
    );
  }

  const body = asObject(await c.req.json().catch(() => null));
  const challenge = consumeWebAuthnChallenge(getCookie(c, "webauthn_challenge"), "register", session.userId);
  deleteCookie(c, "webauthn_challenge", { path: "/" });
  if (!challenge) {
    return c.json({ error: "No registration challenge found" }, 400);
  }
  if (!body) return c.json({ error: "Invalid request body" }, 400);

  try {
    const { origin, rpId } = getWebAuthnParams(c);
    const verification = await wa.verifyRegistration(
      body,
      challenge,
      origin,
      rpId,
    );

    if (!verification.verified || !verification.registrationInfo) {
      return c.json({ error: "Verification failed" }, 400);
    }

    const { credential } = verification.registrationInfo;
    const passkeyName =
      typeof body.name === "string" && body.name.trim()
        ? body.name.trim().slice(0, 50)
        : null;
    const db = getDb();
    db.insert(webauthnCredentials)
      .values({
        userId: session.userId,
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString("base64url"),
        signCount: credential.counter,
        transports: JSON.stringify(parseTransports(body.response)),
        name: passkeyName,
      })
      .run();

    deleteCookie(c, "webauthn_challenge", { path: "/" });
    return c.json({ status: "ok" });
  } catch (e) {
    console.error("WebAuthn registration error:", e);
    return c.json({ error: "Verification failed" }, 400);
  }
});

// --- WebAuthn Authentication ---
auth.post("/webauthn/login/options", async (c) => {
  const body = asObject(await c.req.json().catch(() => null)) ?? {};
  const username = typeof body.username === "string" ? body.username : "";

  let credentials: Array<{ credentialId: string }> = [];
  if (username) {
    const db = getDb();
    const user = db
      .select()
      .from(users)
      .where(eq(users.username, username))
      .get();
    if (user) {
      credentials = db
        .select({ credentialId: webauthnCredentials.credentialId })
        .from(webauthnCredentials)
        .where(eq(webauthnCredentials.userId, user.id))
        .all();
    }
  }

  const { rpId } = getWebAuthnParams(c);
  const options = await wa.getAuthenticationOptions(credentials, rpId);

  setCookie(c, "webauthn_challenge", issueWebAuthnChallenge(options.challenge, "login"), {
    httpOnly: true,
    sameSite: "Strict",
    secure: isSecureRequest(c),
    maxAge: 300,
    path: "/",
  });

  return c.json(options);
});

auth.post("/webauthn/login/verify", rateLimit(5, 60_000), async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  const challenge = consumeWebAuthnChallenge(getCookie(c, "webauthn_challenge"), "login");
  deleteCookie(c, "webauthn_challenge", { path: "/" });
  if (!challenge) {
    return c.json({ error: "No authentication challenge found" }, 400);
  }
  if (!body || typeof body.id !== "string" || !body.id) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const credIdFromClient = body.id;
  const db = getDb();

  const credRow = db
    .select({
      id: webauthnCredentials.id,
      userId: webauthnCredentials.userId,
      credentialId: webauthnCredentials.credentialId,
      publicKey: webauthnCredentials.publicKey,
      signCount: webauthnCredentials.signCount,
    })
    .from(webauthnCredentials)
    .where(eq(webauthnCredentials.credentialId, credIdFromClient))
    .get();

  if (!credRow) {
    return c.json({ error: "Credential not found" }, 400);
  }

  const user = db
    .select()
    .from(users)
    .where(eq(users.id, credRow.userId))
    .get();
  if (!user) {
    return c.json({ error: "User not found" }, 400);
  }
  if (user.disabled === 1) return accountDisabledResponse(c);
  if (isOidcOnlyAccount(user)) {
    return c.json(
      {
        error:
          "This passkey belongs to an OIDC-only account. Sign in with SSO instead.",
      },
      403,
    );
  }

  try {
    const { origin, rpId } = getWebAuthnParams(c);
    const verification = await wa.verifyAuthentication(
      body,
      challenge,
      origin,
      rpId,
      {
        credentialId: credRow.credentialId,
        publicKey: credRow.publicKey,
        signCount: credRow.signCount,
      },
    );

    if (!verification.verified) {
      return c.json({ error: "Verification failed" }, 400);
    }

    // An administrator may have removed the passkey or ended the account's
    // sessions (MFA reset, disabling) during verification.
    const credentialStillExists = db
      .select({ id: webauthnCredentials.id })
      .from(webauthnCredentials)
      .where(
        and(
          eq(webauthnCredentials.id, credRow.id),
          eq(webauthnCredentials.userId, user.id),
        ),
      )
      .get();
    if (
      !credentialStillExists ||
      !isSessionVersionCurrent(user.id, user.sessionVersion)
    ) {
      return c.json({ error: "Verification failed" }, 400);
    }

    db.update(webauthnCredentials)
      .set({ signCount: verification.authenticationInfo.newCounter })
      .where(eq(webauthnCredentials.id, credRow.id))
      .run();

    await createSession(c, user.id, user.username, "passkey");
    deleteCookie(c, "webauthn_challenge", { path: "/" });
    return c.json({
      status: "ok",
      user: { id: user.id, username: user.username },
    });
  } catch (e) {
    console.error("WebAuthn authentication error:", e);
    return c.json({ error: "Verification failed" }, 400);
  }
});

// --- OIDC ---
/** Sets the cookies of a sign-in at the provider and returns where to send the browser. */
function beginOidcRedirect(c: Context, prompt?: string): { url: string; state: string } {
  // Not remembered as the public origin here: the request is not signed in yet,
  // so its Host header could be anything. The callback uses the cookie below.
  const publicOrigin = getTrustedPublicOrigin(c);
  const redirectUri = `${publicOrigin}/api/auth/oidc/callback`;

  const state = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  const url = oidc.getAuthorizationUrl(
    state,
    nonce,
    redirectUri,
    oidc.getOidcPolicy().scope,
    prompt,
  );

  // Capture the frontend origin so we can redirect back after callback.
  // In dev, the login request comes through Vite's proxy (port 5173),
  // but the callback hits the backend (port 3001) directly from the IdP.
  const referer = c.req.header("referer");
  let returnOrigin = publicOrigin;
  if (referer) {
    try {
      const parsed = new URL(referer).origin;
      if (isTrustedReturnOrigin(parsed, publicOrigin)) {
        returnOrigin = parsed;
      }
    } catch {
      returnOrigin = publicOrigin;
    }
  }

  setCookie(c, "oidc_state", state, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecureRequest(c),
    maxAge: 300,
    path: "/",
  });
  setCookie(c, "oidc_nonce", nonce, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecureRequest(c),
    maxAge: 300,
    path: "/",
  });
  setCookie(c, "oidc_redirect_uri", redirectUri, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecureRequest(c),
    maxAge: 300,
    path: "/",
  });
  if (returnOrigin) {
    setCookie(c, "oidc_return_origin", returnOrigin, {
      httpOnly: true,
      sameSite: "Lax",
      secure: isSecureRequest(c),
      maxAge: 300,
      path: "/",
    });
  }

  return { url, state };
}

auth.get("/oidc/login", async (c) => {
  if (!oidc.isConfigured()) {
    return c.json({ error: "OIDC not configured" }, 400);
  }
  return c.redirect(beginOidcRedirect(c).url);
});

/** The SPA origin to return to after the provider (differs from the API's in development). */
function getOidcReturnOrigin(c: Context): string {
  const returnOrigin = getCookie(c, "oidc_return_origin");
  return returnOrigin && isTrustedReturnOrigin(returnOrigin, getTrustedPublicOrigin(c))
    ? returnOrigin
    : getKnownPublicOrigin();
}

/** A failed SSO sign-in returns to the login page with a fixed reason; details stay in the server log. */
function oidcLoginErrorUrl(
  c: Context,
  reason: "oidc_expired" | "oidc_failed" | "oidc_unauthorized" | "oidc_unavailable",
): string {
  return `${getOidcReturnOrigin(c)}/login?error=${reason}`;
}

function oidcLinkOutcomeUrl(c: Context, outcome: string): string {
  return `${getOidcReturnOrigin(c)}/settings?tab=account&oidcLink=${outcome}`;
}

/**
 * The provider confirmed an identity for a link in progress. Nothing changes yet: the
 * identity waits in a cookie until the account holder has seen it and confirmed the link.
 */
async function holdOidcLinkForConfirmation(
  c: Context,
  intent: OidcLinkIntent,
  result: NonNullable<Awaited<ReturnType<typeof oidc.handleCallback>>>,
): Promise<string> {
  const session = await getSession(c);
  if (
    !session ||
    session.authMethod === "oidc" ||
    session.userId !== intent.userId ||
    (session.sessionVersion ?? 0) !== intent.sessionVersion
  ) {
    return oidcLinkOutcomeUrl(c, "session");
  }
  if (!result.role) {
    console.warn(
      `OIDC user "${result.username}" matched no configured group and cannot be linked`,
    );
    return oidcLinkOutcomeUrl(c, "denied");
  }
  const owner = getUserByOidcIdentity(result.issuer, result.subject);
  if (owner && owner.id !== session.userId) {
    if (!isOidcOnlyAccount(owner)) return oidcLinkOutcomeUrl(c, "taken");
    if (owner.disabled === 1) return oidcLinkOutcomeUrl(c, "disabled");
  }
  setOidcLinkCookie(c, OIDC_LINK_PENDING_COOKIE, {
    purpose: "oidc-link-pending",
    userId: session.userId,
    sessionVersion: intent.sessionVersion,
    issuer: result.issuer,
    subject: result.subject,
    username: result.username,
    role: result.role,
    exp: Math.floor(Date.now() / 1000) + OIDC_LINK_MAX_AGE_SECONDS,
  });
  return oidcLinkOutcomeUrl(c, "confirm");
}

auth.get("/oidc/callback", async (c) => {
  // The callback is always a browser navigation, so every outcome redirects to a page.
  if (!oidc.isConfigured()) {
    return c.redirect(oidcLoginErrorUrl(c, "oidc_unavailable"));
  }

  const nonce = getCookie(c, "oidc_nonce");
  const state = getCookie(c, "oidc_state");
  const storedRedirectUri = getCookie(c, "oidc_redirect_uri");
  const linkIntent = readOidcLinkIntent(c, state);
  // Redirect targets are read from the request, so the transaction can end here
  // whatever the outcome; a new attempt starts a new one.
  const targetOrigin = getOidcReturnOrigin(c);
  for (const name of [
    "oidc_state",
    "oidc_nonce",
    "oidc_redirect_uri",
    "oidc_return_origin",
    OIDC_LINK_INTENT_COOKIE,
  ]) {
    if (getCookie(c, name)) deleteCookie(c, name, { path: "/" });
  }

  // Only the browser that started the sign-in may finish it. A reload, the back
  // button or a slow provider also arrives here: a signed-in browser goes to the
  // dashboard, any other starts again from the login page.
  if (!nonce || !state) {
    if (await getSession(c)) return c.redirect(`${targetOrigin}/dashboard`);
    console.info("OIDC callback without a login transaction; the sign-in has to start again");
    return c.redirect(oidcLoginErrorUrl(c, "oidc_expired"));
  }

  try {
    const internalUrl = new URL(c.req.url);
    let callbackUrl: URL | null = null;

    // Prefer the exact redirect_uri we used during login so callback handling
    // is resilient across proxies that rewrite or omit referer/origin headers.
    if (storedRedirectUri) {
      try {
        const stored = new URL(storedRedirectUri);
        if (stored.pathname === internalUrl.pathname) {
          callbackUrl = new URL(stored.toString());
          callbackUrl.search = internalUrl.search;
        }
      } catch {
        callbackUrl = null;
      }
    }

    if (!callbackUrl) {
      // Fallback: prefer the last trusted public origin we observed so proxy
      // offload still resolves to the external URL when callback headers are thin.
      const publicOrigin = getKnownPublicOrigin();
      callbackUrl = new URL(
        `${publicOrigin}${internalUrl.pathname}${internalUrl.search}`,
      );
    }

    const result = await oidc.handleCallback(
      callbackUrl,
      oidc.getOidcPolicy(),
      nonce,
      state,
    );
    if (!result) {
      if (linkIntent) return c.redirect(oidcLinkOutcomeUrl(c, "failed"));
      return c.redirect(oidcLoginErrorUrl(c, "oidc_failed"));
    }

    // A link in progress must not sign in, create an account or end sessions.
    if (linkIntent) {
      return c.redirect(await holdOidcLinkForConfirmation(c, linkIntent, result));
    }

    if (!result.role) {
      console.warn(
        `OIDC user "${result.username}" matched no configured group and was denied`,
      );
      // End any SSO sessions the identity still holds from before it lost access.
      endOidcIdentitySessions(getDb(), result.issuer, result.subject);
      await closeEndedSessionSockets();
      return c.redirect(oidcLoginErrorUrl(c, "oidc_unauthorized"));
    }

    const user = upsertOidcUser({ ...result, role: result.role });
    if (user.disabled === 1) {
      console.warn(`OIDC user "${user.username}" is disabled and was denied`);
      return c.redirect(oidcLoginErrorUrl(c, "oidc_unauthorized"));
    }

    // This browser's streams follow its new session; ones that were ended, for
    // example by merging or claiming an account, close.
    await closeEndedStreams(
      getSessionToken(c),
      await createSession(c, user.id, user.username, "oidc", {
        oidcSessionId: result.sessionId,
      }),
    );
    // Kept as id_token_hint for RP-initiated logout. Oversized tokens are
    // skipped; logout then falls back to client_id only.
    if (result.idToken && result.idToken.length <= MAX_ID_TOKEN_COOKIE_LENGTH) {
      setCookie(c, OIDC_ID_TOKEN_COOKIE, result.idToken, {
        httpOnly: true,
        sameSite: "Lax",
        secure: isSecureRequest(c),
        maxAge: OIDC_SESSION_LIFETIME,
        path: "/",
      });
    } else {
      deleteCookie(c, OIDC_ID_TOKEN_COOKIE, { path: "/" });
    }
    return c.redirect(`${targetOrigin}/dashboard`);
  } catch (e) {
    console.error("OIDC callback error:", e);
    if (linkIntent) return c.redirect(oidcLinkOutcomeUrl(c, "failed"));
    return c.redirect(oidcLoginErrorUrl(c, "oidc_failed"));
  }
});

// --- OIDC account linking ---
/** An unreachable provider is temporary, so only a different or removed one makes a link stale. */
function getOidcLinkProviderStatus(issuer: string): "current" | "changed" | "unavailable" {
  const configuredIssuer = oidc.getConfiguredIssuer();
  if (configuredIssuer) return issuer === configuredIssuer ? "current" : "changed";
  return hasOidcSettings() ? "unavailable" : "changed";
}

auth.get("/oidc/link", async (c) => {
  if (isBearerTokenRequest(c)) {
    return c.json({ error: "API tokens cannot access management endpoints" }, 403);
  }
  const session = await getSession(c);
  if (!session) return c.json({ error: "Not authenticated" }, 401);
  const user = getUserById(session.userId);
  if (!user) return c.json({ error: "Not authenticated" }, 401);

  const link = summarizeOidcLink(user);
  const pending = readOidcLinkPending(c, session);
  const owner = pending && getUserByOidcIdentity(pending.issuer, pending.subject);
  const mergedAccount = owner && owner.id !== user.id && isOidcOnlyAccount(owner) ? owner : null;

  return c.json({
    available: oidc.isConfigured() && !!user.passwordHash,
    canManage: session.authMethod !== "oidc",
    username: user.username,
    totpEnabled: user.totpEnabled === 1 && !!user.totpSecret,
    passwordLoginDisabled: isPasswordLoginDisabled(),
    ssoTokenCount: countUserApiTokens(user.id, "oidc"),
    link: link && { ...link, provider: getOidcLinkProviderStatus(link.issuer) },
    pending: pending && {
      issuer: pending.issuer,
      username: pending.username,
      role: pending.role,
      merge: mergedAccount && {
        username: mergedAccount.username,
        apiTokenCount: countUserApiTokens(mergedAccount.id),
      },
    },
  });
});

auth.post("/oidc/link/start", rateLimit(5, 60_000), async (c) => {
  const session = await requireLocalSession(c);
  if (session instanceof Response) return session;
  if (!oidc.isConfigured()) return c.json({ error: "OIDC not configured" }, 400);
  const user = getUserById(session.userId);
  if (!user?.passwordHash) {
    return c.json({ error: "No password set for this account" }, 400);
  }
  if (isLinkedAccount(user)) {
    return c.json({ error: "Unlink the current SSO identity first" }, 409);
  }

  // Asks the provider for a fresh sign-in where it supports that, so an SSO session
  // left open in this browser is not linked by accident.
  const { url, state } = beginOidcRedirect(c, "login");
  setOidcLinkCookie(c, OIDC_LINK_INTENT_COOKIE, {
    purpose: "oidc-link-intent",
    userId: user.id,
    sessionVersion: session.sessionVersion ?? 0,
    state,
    exp: Math.floor(Date.now() / 1000) + OIDC_LINK_MAX_AGE_SECONDS,
  });
  return c.json({ status: "ok", redirectUrl: url });
});

auth.post("/oidc/link/confirm", rateLimit(5, 60_000), async (c) => {
  const session = await requireLocalSession(c);
  if (session instanceof Response) return session;
  const pending = readOidcLinkPending(c, session);
  if (!pending) return c.json({ error: "SSO link expired. Start again." }, 400);
  const user = getUserById(session.userId);
  if (!user) return c.json({ error: "Not authenticated" }, 401);

  const refusal = await verifyAccountHolder(c, user);
  if (refusal) return refusal;
  // An administrator may have reset the credentials during verification.
  if (!isSessionVersionCurrent(user.id, session.sessionVersion ?? 0)) {
    return c.json({ error: "SSO link expired. Start again." }, 400);
  }

  const owner = getUserByOidcIdentity(pending.issuer, pending.subject);
  const mergedUsername = owner && owner.id !== user.id ? owner.username : null;
  if (!linkOidcIdentity(user.id, pending, "verified")) {
    deleteCookie(c, OIDC_LINK_PENDING_COOKIE, { path: "/" });
    return c.json({ error: "This SSO identity cannot be linked to this account" }, 409);
  }
  deleteCookie(c, OIDC_LINK_PENDING_COOKIE, { path: "/" });
  logger.info("User management: linked SSO identity", {
    actor: user.username,
    target: user.username,
    issuer: pending.issuer,
    ssoUsername: pending.username,
    mergedAccount: mergedUsername,
  });
  await closeEndedStreams(
    getSessionToken(c),
    await createSession(c, user.id, user.username, session.authMethod),
  );
  return c.json({ status: "ok" });
});

auth.delete("/oidc/link", rateLimit(5, 60_000), async (c) => {
  const session = await requireLocalSession(c);
  if (session instanceof Response) return session;
  const user = getUserById(session.userId);
  if (!user) return c.json({ error: "Not authenticated" }, 401);
  if (!isLinkedAccount(user)) {
    return c.json({ error: "This account has no linked SSO identity" }, 400);
  }
  // Refuse early so the attempt does not use up the authenticator code.
  if (wouldUnlinkRemoveLastAdmin(user)) {
    return c.json({ error: "At least one active administrator is required" }, 400);
  }

  const refusal = await verifyAccountHolder(c, user);
  if (refusal) return refusal;
  if (!isSessionVersionCurrent(user.id, session.sessionVersion ?? 0)) {
    return c.json({ error: "Not authenticated" }, 401);
  }

  if (!unlinkOidcIdentity(user.id)) {
    return c.json({ error: "At least one active administrator is required" }, 400);
  }
  requestSync();
  logger.info("User management: removed SSO link", {
    actor: user.username,
    target: user.username,
    issuer: user.oidcIssuer,
    ssoUsername: user.oidcUsername,
  });
  await closeEndedStreams(
    getSessionToken(c),
    await createSession(c, user.id, user.username, session.authMethod),
  );
  return c.json({ status: "ok" });
});

// OpenID Connect Back-Channel Logout: the provider calls this directly when an SSO session ends.
auth.post("/oidc/backchannel-logout", async (c) => {
  c.header("Cache-Control", "no-store");
  if (!oidc.isConfigured()) {
    return c.json(
      { error: "invalid_request", error_description: "OIDC is not configured" },
      400,
    );
  }
  if (!oidc.isBackchannelLogoutEnabled()) {
    return c.json(
      {
        error: "invalid_request",
        error_description: "Back-channel logout is disabled",
      },
      400,
    );
  }

  const body = await c.req.parseBody().catch(() => null);
  const logoutToken =
    typeof body?.logout_token === "string" ? body.logout_token : "";
  if (!logoutToken) {
    return c.json(
      { error: "invalid_request", error_description: "Missing logout_token" },
      400,
    );
  }

  let identity: oidc.OidcLogoutIdentity | null;
  try {
    identity = await oidc.verifyLogoutToken(logoutToken);
  } catch (e) {
    console.warn(
      `OIDC back-channel logout failed: ${e instanceof Error ? e.message : String(e)}`,
    );
    identity = null;
  }
  if (!identity) {
    return c.json(
      { error: "invalid_request", error_description: "Invalid logout token" },
      400,
    );
  }

  const applied = applyOidcLogout({
    ...identity,
    sessionExpiresAt: Math.floor(Date.now() / 1000) + OIDC_SESSION_LIFETIME,
  });
  // Live output streams were authorized at upgrade time; end them too.
  if (applied) await closeEndedSessionSockets();
  return c.body(null, 200);
});

export default auth;
