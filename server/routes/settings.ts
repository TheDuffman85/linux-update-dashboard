import { Hono, type Context } from "hono";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { settings } from "../db/schema";
import {
  configureOidcFromSettings,
  DEFAULT_OIDC_GROUPS_CLAIM,
  OIDC_AUTO_LINK_SETTING_KEY,
  OIDC_AUTO_LOGIN_SETTING_KEY,
  OIDC_BACKCHANNEL_LOGOUT_SETTING_KEY,
  OIDC_END_SESSION_SETTING_KEY,
  parseCsvList,
  parseOidcScope,
  parseOidcUnmatchedRole,
} from "../auth/oidc";
import {
  getAuthSettings,
  getManagedAuthSettings,
  getOidcAutoLoginState,
  getPasswordLoginState,
  hasAdminPasskey,
  hasOidcSettings,
  isAuthSettingKey,
  isAuthSettingManaged,
  MANAGED_BY_CONFIG_CODE,
  type AuthSettingKey,
} from "../auth/auth-config";
import { logger } from "../logger";
import { config } from "../config";
import { getEncryptor } from "../security";
import * as backupService from "../services/backup-service";
import * as updateService from "../services/update-service";
import * as notificationRuntime from "../services/notification-runtime";
import {
  getNumericSettingRules,
  isNumericSettingKey,
  normalizeNumericSetting,
  syncSSHManagerWithSettings,
} from "../services/settings-service";
import type { SessionData } from "../auth/session";
import { getConfiguredTimeZone } from "../time-zone";
import { getUserPreferences } from "../services/user-service";
import { getWatchtowerImage } from "../watchtower-image";
import {
  APP_FONT_SETTING_KEY,
  APP_LOGO_DARK_SETTING_KEY,
  APP_LOGO_JPEG_SETTING_KEY,
  APP_LOGO_SETTING_KEY,
  APP_NAME_SETTING_KEY,
  APP_THEME_SETTING_KEY,
  BrandingValidationError,
  clearAppDarkLogo,
  clearAppLogo,
  getAppLogo,
  getPublicBranding,
  normalizeAppName,
  parseAppFontInput,
  parseAppLogoJpegUpload,
  parseAppLogoUpload,
  saveAppDarkLogo,
  saveAppFont,
  saveAppLogo,
  saveAppTheme,
  type AppLogoVariant,
} from "../services/branding-service";
import {
  BrandingThemeValidationError,
  parseBrandingThemeInput,
} from "../../shared/branding-theme";

type AuthEnv = {
  Variables: {
    user: SessionData;
  };
};

const SENSITIVE_KEYS = ["oidc_client_secret"];
const PUBLIC_SETTING_KEYS = ["language"] as const;
// Managed through dedicated branding endpoints; the logos are also too large to
// ship with every settings read.
const HIDDEN_KEYS = [
  APP_LOGO_SETTING_KEY,
  APP_LOGO_JPEG_SETTING_KEY,
  APP_LOGO_DARK_SETTING_KEY,
  APP_THEME_SETTING_KEY,
  APP_FONT_SETTING_KEY,
];

const settingsRouter = new Hono<AuthEnv>();

settingsRouter.get("/public", (c) => {
  const db = getDb();
  const publicSettings: Record<(typeof PUBLIC_SETTING_KEYS)[number], string> = {
    language: "browser",
  };

  const rows = db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(eq(settings.key, "language"))
    .all();

  for (const row of rows) {
    if (PUBLIC_SETTING_KEYS.includes(row.key as (typeof PUBLIC_SETTING_KEYS)[number])) {
      publicSettings[row.key as (typeof PUBLIC_SETTING_KEYS)[number]] = row.value;
    }
  }

  return c.json({ settings: publicSettings, branding: getPublicBranding() });
});

function serveLogo(c: Context, variant: AppLogoVariant) {
  const logo = getAppLogo(variant);
  if (!logo) {
    return c.json({ error: "No custom logo configured" }, 404);
  }

  const versioned = c.req.query("v") === logo.version;
  c.header("Content-Type", logo.contentType);
  c.header(
    "Cache-Control",
    versioned ? "public, max-age=31536000, immutable" : "no-cache",
  );
  // SVG logos are rendered via <img>, but lock them down in case one is
  // opened directly so embedded scripts can never run on this origin.
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
  );
  c.header("Content-Disposition", "inline");
  return c.body(new Uint8Array(logo.data));
}

settingsRouter.get("/public/logo", (c) => serveLogo(c, "default"));
settingsRouter.get("/public/logo/dark", (c) => serveLogo(c, "dark"));

settingsRouter.put("/branding/logo", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  try {
    const { dataUrl, jpegDataUrl } = body as { dataUrl?: unknown; jpegDataUrl?: unknown };
    const logo = parseAppLogoUpload(dataUrl);
    const jpeg = jpegDataUrl == null ? null : parseAppLogoJpegUpload(jpegDataUrl);
    saveAppLogo(logo, jpeg);
  } catch (error) {
    if (error instanceof BrandingValidationError) {
      return c.json({ error: error.message }, 400);
    }
    throw error;
  }

  // Home Assistant entity pictures and Telegram bot photos follow the logo.
  void notificationRuntime.syncBranding();
  return c.json({ status: "ok", branding: getPublicBranding() });
});

settingsRouter.delete("/branding/logo", (c) => {
  clearAppLogo();
  void notificationRuntime.syncBranding();
  return c.json({ status: "ok", branding: getPublicBranding() });
});

// The dark mode logo only replaces the main logo in the UI, so notification
// integrations keep following the main logo.
settingsRouter.put("/branding/logo/dark", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  try {
    saveAppDarkLogo(parseAppLogoUpload((body as { dataUrl?: unknown }).dataUrl));
  } catch (error) {
    if (error instanceof BrandingValidationError) {
      return c.json({ error: error.message }, 400);
    }
    throw error;
  }

  return c.json({ status: "ok", branding: getPublicBranding() });
});

settingsRouter.delete("/branding/logo/dark", (c) => {
  clearAppDarkLogo();
  return c.json({ status: "ok", branding: getPublicBranding() });
});

settingsRouter.put("/branding/theme", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  try {
    saveAppTheme(parseBrandingThemeInput((body as { theme?: unknown }).theme));
  } catch (error) {
    if (error instanceof BrandingThemeValidationError) {
      return c.json({ error: error.message }, 400);
    }
    throw error;
  }

  return c.json({ status: "ok", branding: getPublicBranding() });
});

settingsRouter.put("/branding/font", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  try {
    saveAppFont(parseAppFontInput((body as { font?: unknown }).font));
  } catch (error) {
    if (error instanceof BrandingValidationError) {
      return c.json({ error: error.message }, 400);
    }
    throw error;
  }

  return c.json({ status: "ok", branding: getPublicBranding() });
});

// Get all settings, plus the signed-in user's own preferences. Only administrators
// see how sign-in is configured.
settingsRouter.get("/", (c) => {
  const db = getDb();
  const user = c.get("user");
  const isAdmin = user.role === "admin";
  const allSettings = db.select().from(settings).orderBy(settings.key).all();
  const settingsMap: Record<string, string> = {};
  for (const s of allSettings) {
    if (HIDDEN_KEYS.includes(s.key)) continue;
    if (!isAdmin && isAuthSettingKey(s.key)) continue;
    if (SENSITIVE_KEYS.includes(s.key) && s.value) {
      settingsMap[s.key] = "(stored)";
    } else if (isNumericSettingKey(s.key)) {
      settingsMap[s.key] = normalizeNumericSetting(s.key, s.value);
    } else {
      settingsMap[s.key] = s.value;
    }
  }
  const preferences = getUserPreferences(user.userId);
  if (!isAdmin) {
    return c.json({
      settings: settingsMap,
      preferences,
      numericSettingRules: getNumericSettingRules(),
      timeZone: getConfiguredTimeZone(),
    });
  }
  // Environment-managed auth settings report their effective value.
  const managedSettings = getManagedAuthSettings();
  const managedKeys = Object.keys(managedSettings) as AuthSettingKey[];
  for (const [key, value] of getAuthSettings(managedKeys)) {
    settingsMap[key] = SENSITIVE_KEYS.includes(key) ? "(stored)" : value;
  }
  return c.json({
    settings: settingsMap,
    preferences,
    managedSettings,
    passwordLoginFallback: getPasswordLoginState().fallback,
    oidcAutoLoginActive: getOidcAutoLoginState().active,
    watchtowerImage: getWatchtowerImage(),
    numericSettingRules: getNumericSettingRules(),
    timeZone: getConfiguredTimeZone(),
  });
});

// Update settings
settingsRouter.put("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const db = getDb();
  const normalizedBody: Record<string, unknown> = Object.fromEntries(
    Object.entries(body).map(([key, value]) => [
      key,
      isNumericSettingKey(key) ? normalizeNumericSetting(key, value) : value,
    ]),
  );

  const managedKeys = Object.keys(normalizedBody).filter(isAuthSettingManaged);
  if (managedKeys.length > 0) {
    return c.json(
      {
        error: `Managed by environment configuration: ${managedKeys.join(", ")}`,
        code: MANAGED_BY_CONFIG_CODE,
        keys: managedKeys,
      },
      409,
    );
  }
  if (HIDDEN_KEYS.some((key) => key in normalizedBody)) {
    return c.json(
      { error: "Use the branding endpoints to change the logos, font, and colors" },
      400,
    );
  }
  if (APP_NAME_SETTING_KEY in normalizedBody) {
    try {
      normalizedBody[APP_NAME_SETTING_KEY] = normalizeAppName(
        normalizedBody[APP_NAME_SETTING_KEY],
      );
    } catch (error) {
      if (error instanceof BrandingValidationError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
  }
  if ("oidc_scope" in normalizedBody) {
    try {
      normalizedBody.oidc_scope = parseOidcScope(
        typeof normalizedBody.oidc_scope === "string" ? normalizedBody.oidc_scope : "",
      );
    } catch {
      return c.json({ error: "OIDC scopes must include openid" }, 400);
    }
  }
  if ("oidc_unmatched_role" in normalizedBody) {
    try {
      if (typeof normalizedBody.oidc_unmatched_role !== "string") {
        throw new Error("Invalid role");
      }
      normalizedBody.oidc_unmatched_role = parseOidcUnmatchedRole(
        normalizedBody.oidc_unmatched_role,
      );
    } catch {
      return c.json({ error: "Invalid OIDC unmatched role" }, 400);
    }
  }
  if ("oidc_groups_claim" in normalizedBody) {
    const claim = normalizedBody.oidc_groups_claim;
    normalizedBody.oidc_groups_claim =
      typeof claim === "string" && claim.trim()
        ? claim.trim()
        : DEFAULT_OIDC_GROUPS_CLAIM;
  }
  for (const key of ["oidc_admin_groups", "oidc_read_only_groups"]) {
    if (key in normalizedBody) {
      const value = normalizedBody[key];
      normalizedBody[key] = parseCsvList(typeof value === "string" ? value : "").join(",");
    }
  }

  for (const key of [
    OIDC_END_SESSION_SETTING_KEY,
    OIDC_BACKCHANNEL_LOGOUT_SETTING_KEY,
    OIDC_AUTO_LOGIN_SETTING_KEY,
    OIDC_AUTO_LINK_SETTING_KEY,
  ]) {
    if (key in normalizedBody) {
      const value = normalizedBody[key];
      normalizedBody[key] = value === true || value === "true" ? "true" : "false";
    }
  }

  // Prevent disabling password login unless an administrator can still sign in. OIDC
  // settings saved in the same request count, so both can be changed together.
  if (
    normalizedBody.disable_password_login === "true" &&
    !hasAdminPasskey() &&
    !hasOidcSettings(normalizedBody)
  ) {
    return c.json({
      error: "Cannot disable password login without an administrator passkey or SSO configured",
    }, 400);
  }

  const encryptor = getEncryptor();
  for (const [key, value] of Object.entries(normalizedBody)) {
    const strValue = String(value);

    // Skip sensitive fields that haven't been changed
    if (SENSITIVE_KEYS.includes(key) && strValue === "(stored)") continue;

    // Encrypt sensitive fields before storing
    const finalValue =
      SENSITIVE_KEYS.includes(key) && strValue
        ? encryptor.encrypt(strValue)
        : strValue;

    db.insert(settings)
      .values({
        key,
        value: finalValue,
        updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
      })
      .onConflictDoUpdate({
        target: settings.key,
        set: {
          value: finalValue,
          updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
        },
      })
      .run();
  }

  if (APP_NAME_SETTING_KEY in normalizedBody) {
    // Republish Home Assistant discovery so device and entity names follow.
    void notificationRuntime.syncAppUpdateState();
  }

  if ("activity_history_limit" in normalizedBody) {
    updateService.pruneHistoryToConfiguredLimit();
  }

  if (
    "ssh_timeout_seconds" in normalizedBody ||
    "cmd_timeout_seconds" in normalizedBody ||
    "concurrent_connections" in normalizedBody
  ) {
    syncSSHManagerWithSettings();
  }

  if (OIDC_AUTO_LINK_SETTING_KEY in normalizedBody) {
    logger.info("Authentication settings: automatic linking by username changed", {
      actor: c.get("user").username,
      enabled: normalizedBody[OIDC_AUTO_LINK_SETTING_KEY] === "true",
    });
  }

  // Log right away when this change leaves auto-login enabled but inactive.
  getOidcAutoLoginState();

  // Reconfigure OIDC if any OIDC settings were changed
  const oidcKeys = ["oidc_issuer", "oidc_client_id", "oidc_client_secret"];
  if (oidcKeys.some((k) => k in normalizedBody)) {
    const oidcError = await configureOidcFromSettings();
    if (oidcError) {
      return c.json({ status: "ok", oidcError });
    }
  }

  return c.json({ status: "ok" });
});

// --- Backup and restore. Administrators only: a backup holds every system,
// credential, and account, with the secrets encrypted. ---

function requireAdmin(c: Context<AuthEnv>): Response | null {
  return c.get("user")?.role === "admin"
    ? null
    : c.json({ error: "Only administrators can back up or restore the dashboard" }, 403);
}

function backupErrorResponse(c: Context<AuthEnv>, error: unknown, fallback: string) {
  if (error instanceof backupService.BackupError) {
    return c.json({ error: error.message, code: error.code }, 400);
  }
  logger.error(fallback, { error: error instanceof Error ? error.message : String(error) });
  return c.json({ error: fallback }, 500);
}

// POST rather than GET, so the download needs the CSRF token like any other change.
settingsRouter.post("/backup", async (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  const body = await c.req.json<{ password?: unknown }>().catch(() => ({}) as { password?: unknown });
  try {
    const password = backupService.checkBackupPassword(body.password);
    const backup = await backupService.createBackupArchive(password);
    logger.info("Backup downloaded", { actor: c.get("user").username, file: backup.filename });
    return new Response(new Uint8Array(backup.data), {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${backup.filename}"`,
        "Content-Length": String(backup.data.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return backupErrorResponse(c, error, "Failed to create the backup");
  }
});

settingsRouter.get("/backup/restore", (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  return c.json({
    pending: backupService.getPendingRestore(config.dbPath),
    lastRestore: backupService.getLastRestore(),
  });
});

// Restarts the dashboard now to restore the waiting backup, instead of at the next start.
settingsRouter.post("/backup/restore/apply", (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  try {
    backupService.restartToRestore(config.dbPath);
    logger.warn("Restarting to restore a backup", { actor: c.get("user").username });
    return c.json({ restarting: true }, 202);
  } catch (error) {
    return backupErrorResponse(c, error, "Failed to restart to restore the backup");
  }
});

// A multipart form with the backup `file` and its `password`. The backup is
// decrypted and checked now; the parts to restore are chosen next, with PUT.
settingsRouter.post("/backup/restore", async (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  const form = await c.req.parseBody().catch(() => null);
  const file = form?.file;
  if (!(file instanceof File) || file.size === 0) {
    return c.json({ error: "Choose a backup file to restore" }, 400);
  }
  const password = typeof form?.password === "string" ? form.password : "";
  try {
    const pending = backupService.stagePendingRestore(
      Buffer.from(await file.arrayBuffer()),
      password,
      config.dbPath,
    );
    logger.info("Backup uploaded for restore", {
      actor: c.get("user").username,
      backupCreatedAt: pending.summary.createdAt,
    });
    return c.json({ pending });
  } catch (error) {
    return backupErrorResponse(c, error, "Failed to check the backup");
  }
});

// `{ "parts": [...] }`: the parts of the uploaded backup to restore at the next start.
settingsRouter.put("/backup/restore", async (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  const body = await c.req.json<{ parts?: unknown }>().catch(() => ({}) as { parts?: unknown });
  try {
    const pending = backupService.choosePendingRestoreParts(config.dbPath, body.parts);
    logger.warn("Backup staged for restore at the next start", {
      actor: c.get("user").username,
      backupCreatedAt: pending.summary.createdAt,
      parts: pending.parts?.join(", "),
    });
    return c.json({ pending });
  } catch (error) {
    return backupErrorResponse(c, error, "Failed to choose what to restore");
  }
});

settingsRouter.delete("/backup/restore", (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  if (backupService.cancelPendingRestore(config.dbPath)) {
    logger.info("Pending restore canceled", { actor: c.get("user").username });
  }
  return c.json({ pending: null });
});

export default settingsRouter;
