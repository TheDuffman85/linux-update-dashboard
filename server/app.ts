import { Hono } from "hono";
import crypto from "crypto";
import { readFile } from "fs/promises";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { serveStatic } from "@hono/node-server/serve-static";
import { upgradeWebSocket } from "@hono/node-server";
import { authMiddleware } from "./middleware/auth";
import { BACKUP_RESTORE_UPLOAD_PATH, MAX_BACKUP_UPLOAD_BYTES } from "../shared/backup";
import { csrfMiddleware } from "./middleware/csrf";
import { isRestoring } from "./services/backup-service";
import { getSessionToken, type SessionData } from "./auth/session";
import {
  isCrossOriginBrowserRequest,
  getTrustedPublicOrigin,
  rememberTrustedPublicOrigin,
} from "./request-security";
import * as outputStream from "./services/output-stream";
import {
  trackSessionSocket,
  untrackSessionSocket,
} from "./services/session-sockets";
import * as notificationRuntime from "./services/notification-runtime";
import authRoutes from "./routes/auth";
import dashboardRoutes from "./routes/dashboard";
import systemsRoutes from "./routes/systems";
import updatesRoutes from "./routes/updates";
import settingsRoutes from "./routes/settings";
import notificationsRoutes from "./routes/notifications";
import schedulesRoutes from "./routes/schedules";
import passkeysRoutes from "./routes/passkeys";
import apiTokensRoutes from "./routes/api-tokens";
import usersRoutes from "./routes/users";
import accountRoutes from "./routes/account";
import mqttRoutes from "./routes/mqtt";
import telegramRoutes from "./routes/telegram";
import accountTelegramRoutes from "./routes/account-telegram";
import credentialsRoutes from "./routes/credentials";
import scriptsRoutes from "./routes/scripts";
import customLinksRoutes from "./routes/custom-links";
import appUpdateRoutes from "./routes/app-update";
import { setTelegramRequestHandler } from "./services/telegram/gateway";
import { applyBrandingToIndexHtml } from "./services/branding-service";

/** What the auth middleware leaves on a request it let through. */
type SignedInEnv = {
  Variables: { user?: SessionData; apiToken?: boolean };
};

export function createApp() {
  const app = new Hono();

  // Security headers and cache controls for sensitive API responses.
  app.use("*", async (c, next) => {
    const nonce = crypto.randomBytes(16).toString("base64");
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    c.header("X-Permitted-Cross-Domain-Policies", "none");
    // Handlers serving user-supplied content (e.g. the branding logo) set a
    // stricter policy and their own caching; keep those intact.
    if (!c.res.headers.has("Content-Security-Policy")) {
      c.header(
        "Content-Security-Policy",
        `default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self' data:; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:`,
      );
    }
    if (
      (c.req.path === "/api" || c.req.path.startsWith("/api/")) &&
      !c.res.headers.has("Cache-Control")
    ) {
      c.header("Cache-Control", "private, no-store");
      c.header("Pragma", "no-cache");
      c.header("Expires", "0");
    }
  });

  // CORS for development (Vite dev server on different port)
  if (process.env.NODE_ENV !== "production") {
    app.use(
      "*",
      cors({
        origin: "http://localhost:5173",
        credentials: true,
        allowHeaders: ["Content-Type", "X-CSRF-Token"],
      }),
    );
  }

  // A backup to restore holds the whole database, so its upload gets a larger limit.
  const defaultBodyLimit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ error: "Request body is too large" }, 413),
  });
  const backupUploadBodyLimit = bodyLimit({
    maxSize: MAX_BACKUP_UPLOAD_BYTES,
    onError: (c) => c.json({ error: "The backup file is too large" }, 413),
  });
  app.use("/api/*", (c, next) =>
    c.req.path === BACKUP_RESTORE_UPLOAD_PATH && c.req.method === "POST"
      ? backupUploadBodyLimit(c, next)
      : defaultBodyLimit(c, next),
  );

  // While a backup is being restored, the database is closed: answer nothing else.
  app.use("/api/*", async (c, next) => {
    if (isRestoring()) {
      c.header("Retry-After", "5");
      return c.json({ error: "The dashboard is restoring a backup", code: "restoring" }, 503);
    }
    await next();
  });

  // Cookies use SameSite and CSRF tokens, but also reject cross-site browser
  // mutations before they reach an authenticated handler. Non-browser clients
  // without Origin/Sec-Fetch-Site remain supported.
  // WebSocket upgrades are GET requests, but browsers send the session cookie
  // with them from any same-site page, so they get the same check.
  app.use("/api/*", async (c, next) => {
    const isWebSocketUpgrade = c.req.header("upgrade")?.toLowerCase() === "websocket";
    if (["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !isWebSocketUpgrade) return next();
    if (isCrossOriginBrowserRequest(c)) {
      return c.json({ error: "Cross-origin request rejected" }, 403);
    }
    return next();
  });

  // CSRF protection for all API routes (safe methods are exempt)
  app.use("/api/*", csrfMiddleware);

  // Auth middleware for API routes
  app.use("/api/*", authMiddleware);

  // Without LUDASH_BASE_URL, links in notifications and the MQTT discovery use
  // the origin browsers reach the dashboard on. Only signed-in browser sessions
  // may set it: anyone else could send a made-up Host header.
  app.use("/api/*", createMiddleware<SignedInEnv>(async (c, next) => {
    if (c.get("user") && !c.get("apiToken")) {
      const changed = rememberTrustedPublicOrigin(getTrustedPublicOrigin(c));
      if (changed) {
        void notificationRuntime.syncSystemState();
        void notificationRuntime.syncAppUpdateState();
      }
    }
    await next();
  }));

  // Health check endpoint for Docker/orchestrator liveness probes.
  // Auth is bypassed only for loopback requests (see auth middleware).
  app.get("/api/health", (c) => c.json({ status: "ok" }));

  // API routes
  app.route("/api/auth", authRoutes);
  app.route("/api/dashboard", dashboardRoutes);
  app.route("/api/systems", systemsRoutes);
  app.route("/api", updatesRoutes);
  app.route("/api/settings", settingsRoutes);
  app.route("/api/notifications", notificationsRoutes);
  app.route("/api/schedules", schedulesRoutes);
  app.route("/api/credentials", credentialsRoutes);
  app.route("/api/passkeys", passkeysRoutes);
  app.route("/api/tokens", apiTokensRoutes);
  app.route("/api/users", usersRoutes);
  app.route("/api/account/telegram", accountTelegramRoutes);
  app.route("/api/account", accountRoutes);
  app.route("/api/telegram", telegramRoutes);
  app.route("/api/mqtt", mqttRoutes);
  app.route("/api/scripts", scriptsRoutes);
  app.route("/api/custom-links", customLinksRoutes);
  app.route("/api/app-update", appUpdateRoutes);

  // Expose the canonical logo URL in every environment for external consumers
  // such as Home Assistant entity pictures.
  app.get(
    "/assets/logo.svg",
    serveStatic({ root: "./", path: "assets/logo.svg" }),
  );
  app.get(
    "/assets/logo.png",
    serveStatic({ root: "./", path: "assets/logo.png" }),
  );

  // WebSocket route for live command output streaming
  // Auth is enforced by authMiddleware on the HTTP GET before upgrade.
  app.get(
    "/api/ws/systems/:id/output",
    upgradeWebSocket((c) => {
      const rawSystemId = c.req.param("id");
      const systemId = rawSystemId ? parseInt(rawSystemId, 10) : NaN;
      // Read during the upgrade request; sockets authorized by a browser
      // session are closed when that session ends.
      const sessionToken = c.req.header("authorization")?.startsWith("Bearer ")
        ? undefined
        : getSessionToken(c);

      return {
        onOpen(_evt, ws) {
          if (sessionToken) trackSessionSocket(ws, sessionToken);
          if (isNaN(systemId)) {
            ws.send(
              JSON.stringify({ type: "error", message: "Invalid system ID" }),
            );
            ws.close(4002, "Invalid system ID");
            return;
          }

          outputStream.subscribe(systemId, ws);
        },

        onClose(_evt, ws) {
          untrackSessionSocket(ws);
          if (systemId) {
            outputStream.unsubscribe(systemId, ws);
          }
        },
      };
    }),
  );

  // In production, serve built SPA files
  if (process.env.NODE_ENV === "production") {
    app.use("/assets/*", serveStatic({ root: "./dist/client" }));

    // Serve the SPA shell with the branded title and favicon injected.
    let indexTemplate: Promise<string> | null = null;
    app.get("*", async (c) => {
      indexTemplate ??= readFile("./dist/client/index.html", "utf8");
      let html: string;
      try {
        html = await indexTemplate;
      } catch {
        indexTemplate = null;
        return c.text("Not Found", 404);
      }
      c.header("Cache-Control", "no-cache");
      return c.html(applyBrandingToIndexHtml(html));
    });
  }

  setTelegramRequestHandler((request, env) => app.fetch(request, env));
  return app;
}
