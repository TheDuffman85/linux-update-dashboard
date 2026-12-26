import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { createApp } from "../../server/app";
import { hashToken } from "../../server/auth/api-token";
import { resetAuthConfig } from "../../server/auth/auth-config";
import { hashPassword } from "../../server/auth/password";
import { createSession, initSession } from "../../server/auth/session";
import { getDb } from "../../server/db";
import { apiTokens, notifications, systems, telegramLinks, users } from "../../server/db/schema";
import { logger } from "../../server/logger";
import { getEncryptor } from "../../server/security";
import { saveAppLogo } from "../../server/services/branding-service";
import { __testing, start, syncBrandingProfilePhotos } from "../../server/services/telegram/bot";
import { callDashboardApi, DashboardApiError, TelegramAccessEndedError } from "../../server/services/telegram/gateway";
import { resolveTelegramAccess } from "../../server/services/telegram/links";
import { getTelegramBotSettings, saveTelegramBotSettings } from "../../server/services/telegram/settings";
import { linkOidcIdentity, unlinkOidcIdentity } from "../../server/services/user-service";
import type {
  TelegramAccountState,
  TelegramConnectStart,
  TelegramConnectState,
  TelegramSettings,
} from "../../shared/telegram";
import { addLink, addUser, BOT_TOKEN, messageFrom, OTHER_BOT_TOKEN, setUpTelegram, settle, telegramReply } from "../helpers/telegram";

const PASSWORD = "Password1";
let clients = 0;

describe("telegram routes", () => {
  let env: ReturnType<typeof setUpTelegram>;
  let app: ReturnType<typeof createApp>;
  let adminId: number;
  let viewerId: number;
  let admin: string;
  let viewer: string;

  beforeEach(async () => {
    env = setUpTelegram();
    vi.spyOn(logger, "info").mockImplementation(() => {});
    resetAuthConfig();
    initSession("telegram-routes-test-secret");
    const passwordHash = await hashPassword(PASSWORD);
    adminId = addUser("admin", { passwordHash });
    viewerId = addUser("viewer", { passwordHash, role: "read-only", isAdmin: 0 });
    admin = await signIn(adminId);
    viewer = await signIn(viewerId);
    app = createApp();
  });

  afterEach(() => {
    resetAuthConfig();
    env.tearDown();
  });

  async function signIn(userId: number, method: "password" | "oidc" = "password"): Promise<string> {
    const user = getDb().select().from(users).where(eq(users.id, userId)).get()!;
    const probe = new Hono();
    probe.get("/", async (c) => {
      await createSession(c, user.id, user.username, method);
      return c.text("ok");
    });
    const cookie = (await probe.request("/")).headers.get("set-cookie")!;
    return cookie.split(";")[0];
  }

  async function request<T = any>(cookie: string | null, method: string, path: string, body?: unknown, headers = {}) {
    clients += 1;
    const res = await app.request(
      path,
      {
        method,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": "csrf",
          cookie: `ludash_csrf=csrf${cookie ? `; ${cookie}` : ""}`,
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      { incoming: { socket: { remoteAddress: `198.51.100.${clients % 250}`, remoteFamily: "IPv4", remotePort: 1 } } },
    );
    return { status: res.status, body: await res.json() as T };
  }

  const enableBot = () =>
    saveTelegramBotSettings({ botToken: BOT_TOKEN, username: "ludash_test_bot", commandsEnabled: true, upgradesEnabled: true });
  const pressStart = (url: string, telegramUserId = "55", token = BOT_TOKEN) =>
    __testing.processUpdate(token, messageFrom(telegramUserId, `/start ${new URL(url).searchParams.get("start")}`));

  describe("settings", () => {
    test("are for administrators in the browser only", async () => {
      const token = "ludash_token";
      getDb().insert(apiTokens).values({
        userId: adminId,
        name: "t",
        tokenHash: await hashToken(token),
        permissions: '["updates:check","updates:apply"]',
      }).run();
      for (const [method, path] of [
        ["GET", "/api/telegram/settings"],
        ["PUT", "/api/telegram/settings"],
        ["POST", "/api/telegram/chats/connect"],
      ]) {
        expect((await request(null, method, path, method === "GET" ? undefined : {})).status).toBe(401);
        expect((await request(viewer, method, path, method === "GET" ? undefined : {})).status).toBe(403);
        expect((await request(null, method, path, method === "GET" ? undefined : {}, { authorization: `Bearer ${token}` })).status).toBe(403);
      }
      expect((await request(null, "GET", "/api/account/telegram", undefined, { authorization: `Bearer ${token}` })).status).toBe(403);
    });

    test("saves a token that works, and never shows it", async () => {
      const saved = await request<TelegramSettings>(admin, "PUT", "/api/telegram/settings", { botToken: ` ${BOT_TOKEN} ` });
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({
        tokenStored: true,
        botUsername: "ludash_test_bot",
        commandsEnabled: false,
        upgradesEnabled: false,
        accessDays: 90,
        ownBotChannels: [],
        connectionCount: 0,
      });
      expect(JSON.stringify(saved.body)).not.toContain(BOT_TOKEN);
      expect(getTelegramBotSettings().botToken).toBe(BOT_TOKEN);
      expect(JSON.stringify(getDb().all("SELECT * FROM telegram_bot"))).not.toContain(BOT_TOKEN);
    });

    test("saves nothing when the token does not work", async () => {
      enableBot();
      expect((await request(admin, "PUT", "/api/telegram/settings", { botToken: "nope" })).status).toBe(400);
      env.telegram.validTokens.delete(OTHER_BOT_TOKEN);
      const rejected = await request(admin, "PUT", "/api/telegram/settings", { botToken: OTHER_BOT_TOKEN, commandsEnabled: false });
      expect(rejected).toMatchObject({ status: 400, body: { error: expect.stringContaining("rejected") } });
      env.telegram.validTokens.add(OTHER_BOT_TOKEN);
      env.telegram.on.getMe = () => telegramReply(502, {});
      expect((await request(admin, "PUT", "/api/telegram/settings", { botToken: OTHER_BOT_TOKEN })).status).toBe(502);
      expect(getTelegramBotSettings()).toMatchObject({ botToken: BOT_TOKEN, commandsEnabled: true });
    });

    test("checks the other fields and keeps what is left out", async () => {
      enableBot();
      for (const body of [{ commandsEnabled: 1 }, { upgradesEnabled: "yes" }, { accessDays: 0 }, { accessDays: 1.5 }, { botToken: null }]) {
        expect((await request(admin, "PUT", "/api/telegram/settings", body)).status).toBe(400);
      }
      expect((await request(admin, "PUT", "/api/telegram/settings", { accessDays: null })).status).toBe(200);
      expect(getTelegramBotSettings()).toMatchObject({ botToken: BOT_TOKEN, commandsEnabled: true, accessDays: null });
      await request(admin, "PUT", "/api/telegram/settings", { botToken: "" });
      expect(getTelegramBotSettings()).toMatchObject({ botToken: null, username: null, commandsEnabled: true });
    });

    test("turning it off keeps everything, but nobody can use it", async () => {
      const put = (body: object) => request<TelegramSettings>(admin, "PUT", "/api/telegram/settings", body);
      enableBot();
      addLink(adminId, "55");
      await start();
      const chat = await request<TelegramConnectStart>(admin, "POST", "/api/telegram/chats/connect");

      expect((await put({ enabled: "no" })).status).toBe(400);
      const off = await put({ enabled: false });
      expect(off.body).toMatchObject({
        enabled: false, tokenStored: true, botStatus: "disabled", commandsEnabled: true, connectionCount: 1,
      });
      expect(resolveTelegramAccess("55")).toEqual({ ok: false, problem: "commands-off" });
      expect((await request(admin, "GET", "/api/account/telegram")).body).toMatchObject({ available: false, links: [{}] });
      expect((await request(admin, "GET", `/api/telegram/chats/connect/${chat.body.id}`)).body.status).toBe("expired");
      expect(await request(admin, "POST", "/api/telegram/chats/connect"))
        .toMatchObject({ status: 409, body: { error: expect.stringContaining("turned off") } });

      // Another token does not turn it on.
      expect((await put({ botToken: OTHER_BOT_TOKEN })).body.enabled).toBe(false);
      expect((await put({ enabled: true })).body).toMatchObject({ enabled: true, commandsEnabled: true });
      expect(resolveTelegramAccess("55").ok).toBe(true);
    });

    test("a bot that is set up after one was removed is turned on", async () => {
      const put = async (body: object) => (await request<TelegramSettings>(admin, "PUT", "/api/telegram/settings", body)).body;
      enableBot();
      await put({ enabled: false });
      expect(await put({ botToken: "" })).toMatchObject({ tokenStored: false, botStatus: "not-configured" });
      expect(await put({ botToken: BOT_TOKEN })).toMatchObject({ enabled: true, tokenStored: true });
    });

    test("removing or replacing the bot while it is off does not turn on channels with their own", async () => {
      const put = async (body: object) => (await request<TelegramSettings>(admin, "PUT", "/api/telegram/settings", body)).body;
      enableBot();
      const id = getDb().insert(notifications).values({
        name: "Old channel",
        type: "telegram",
        config: JSON.stringify({ telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN), chatId: "77" }),
      }).returning().get().id;
      await put({ enabled: false });
      expect(await put({ botToken: "" })).toMatchObject({ enabled: false, tokenStored: false, ownBotChannels: [{ id }] });
      expect(await put({ botToken: BOT_TOKEN })).toMatchObject({ enabled: false, tokenStored: true });
      await put({ botToken: "" });
      const send = () => request(admin, "POST", `/api/notifications/${id}/test`);
      expect((await send()).body).toMatchObject({ success: false, error: expect.stringContaining("turned off") });
      expect(env.telegram.of("sendMessage")).toEqual([]);

      await put({ enabled: true });
      expect((await send()).body.success).toBe(true);
    });

    test("lists channels with their own bot until it is the one in the settings", async () => {
      enableBot();
      const id = getDb().insert(notifications).values({
        name: "Old",
        type: "telegram",
        enabled: 1,
        notifyOn: "[]",
        config: JSON.stringify({ telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN), chatId: "42" }),
      }).returning().get().id;
      expect((await request<TelegramSettings>(admin, "GET", "/api/telegram/settings")).body.ownBotChannels)
        .toEqual([{ id, name: "Old" }]);
      expect((await request<TelegramSettings>(admin, "PUT", "/api/telegram/settings", { botToken: OTHER_BOT_TOKEN })).body.ownBotChannels)
        .toEqual([]);
    });
  });

  describe("chats of notifications", () => {
    test("finds out the chat and stores it with the notification", async () => {
      enableBot();
      const started = await request<TelegramConnectStart>(admin, "POST", "/api/telegram/chats/connect");
      expect(started.status).toBe(200);
      const statePath = `/api/telegram/chats/connect/${started.body.id}`;
      expect((await request<TelegramConnectState>(admin, "GET", statePath)).body.status).toBe("waiting");
      // The code itself stays between this link and Telegram.
      expect(started.body.url).not.toContain(started.body.id);

      await pressStart(started.body.url);
      expect((await request(admin, "GET", statePath)).body)
        .toEqual({ status: "found", account: { id: "55", name: "Alice", username: null } });
      // A notification chat gives no access to commands.
      expect(resolveTelegramAccess("55")).toEqual({ ok: false, problem: "not-connected" });

      const created = await request(admin, "POST", "/api/notifications", {
        name: "Ops",
        type: "telegram",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: { telegramBotToken: "", chatId: "55", chatDisplayName: "Alice" },
      });
      expect(created.status).toBe(201);
      const row = getDb().select().from(notifications).where(eq(notifications.id, created.body.id)).get()!;
      expect(JSON.parse(row.config)).toEqual({ chatId: "55", chatDisplayName: "Alice" });

      await request(admin, "DELETE", statePath);
      expect((await request(admin, "GET", statePath)).body).toEqual({ status: "expired" });
    });

    test("a copy of a channel with its own bot keeps that bot", async () => {
      const source = getDb().insert(notifications).values({
        name: "Old",
        type: "telegram",
        enabled: 1,
        notifyOn: "[]",
        config: JSON.stringify({ telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN), chatId: "42" }),
      }).returning().get().id;
      const created = await request(admin, "POST", "/api/notifications", {
        name: "Copy",
        type: "telegram",
        enabled: true,
        notifyOn: ["updates"],
        systemIds: null,
        config: { telegramBotToken: "(stored)", chatId: "42", chatDisplayName: "" },
        sourceNotificationId: source,
      });
      expect(created.status).toBe(201);
      const row = getDb().select().from(notifications).where(eq(notifications.id, created.body.id)).get()!;
      expect(getEncryptor().decrypt(JSON.parse(row.config).telegramBotToken)).toBe(OTHER_BOT_TOKEN);
    });

    test("a notification cannot get a bot of its own, whatever the token looks like", async () => {
      enableBot();
      const base = { name: "Ops", type: "telegram", enabled: true, notifyOn: ["updates"], systemIds: null };
      const { body: { id } } = await request(admin, "POST", "/api/notifications", { ...base, config: { chatId: "42" } });
      for (const telegramBotToken of [OTHER_BOT_TOKEN, getEncryptor().encrypt(OTHER_BOT_TOKEN), "A".repeat(64)]) {
        const config = { chatId: "42", telegramBotToken };
        expect((await request(admin, "POST", "/api/notifications", { ...base, config })).status).toBe(400);
        expect((await request(admin, "PUT", `/api/notifications/${id}`, { config })).status).toBe(400);
        expect((await request(admin, "POST", "/api/notifications/test", { ...base, config })).status).toBe(400);
      }
      expect(env.telegram.of("sendMessage")).toEqual([]);
      expect(getDb().select().from(notifications).all().map((row) => row.config)).toEqual(['{"chatId":"42"}']);
    });

    test("needs a bot, and explains a code that is wrong or used up", async () => {
      expect((await request(admin, "POST", "/api/telegram/chats/connect")).status).toBe(409);
      enableBot();
      const { body } = await request<TelegramConnectStart>(admin, "POST", "/api/telegram/chats/connect");
      await pressStart(body.url, "55");
      await pressStart(body.url, "66");
      await __testing.processUpdate(BOT_TOKEN, messageFrom("66", "/start abc"));
      await pressStart(body.url, "77", OTHER_BOT_TOKEN);
      expect(env.telegram.texts("55")[0]).toContain("save the notification");
      for (const chat of ["66", "66", "77"]) expect(env.telegram.texts(chat)[0]).toContain("not valid any more");
      expect((await request(admin, "GET", `/api/telegram/chats/connect/${body.id}`)).body.account.id).toBe("55");
    });
  });

  describe("accounts of users", () => {
    const connect = async (cookie: string, telegramUserId = "55") => {
      const started = await request<TelegramConnectStart>(cookie, "POST", "/api/account/telegram/connect", { password: PASSWORD });
      expect(started.status).toBe(200);
      await pressStart(started.body.url, telegramUserId);
      return request<TelegramAccountState>(cookie, "POST", `/api/account/telegram/connect/${started.body.id}/confirm`, { telegramUserId });
    };

    test("connects after the password, Start in Telegram, and a confirmation", async () => {
      enableBot();
      const connected = await connect(admin);
      expect(connected.status).toBe(201);
      expect(connected.body.links).toEqual([expect.objectContaining({
        account: { id: "55", name: "Alice", username: null },
        allowUpgrades: false,
        systemIds: null,
        paused: false,
        migrated: false,
        editable: true,
      })]);
      await settle();
      expect(env.telegram.texts("55").at(-1)).toContain("is now connected");
      expect(resolveTelegramAccess("55")).toMatchObject({ ok: true, access: { userId: adminId, permissions: ["updates:check"] } });
    });

    test("pressing Start alone gives no access", async () => {
      enableBot();
      const { body } = await request<TelegramConnectStart>(admin, "POST", "/api/account/telegram/connect", { password: PASSWORD });
      await pressStart(body.url);
      expect(resolveTelegramAccess("55")).toEqual({ ok: false, problem: "not-connected" });
      const confirm = `/api/account/telegram/connect/${body.id}/confirm`;
      expect((await request(admin, "POST", confirm, { telegramUserId: "66" })).status).toBe(409);
      expect((await request(viewer, "POST", confirm, { telegramUserId: "55" })).status).toBe(410);
      expect((await request(admin, "POST", confirm, { telegramUserId: "55" })).status).toBe(201);
      expect((await request(admin, "POST", confirm, { telegramUserId: "55" })).status).toBe(410);
    });

    test("asks for the right password", async () => {
      enableBot();
      expect((await request(admin, "POST", "/api/account/telegram/connect", {})).status).toBe(400);
      expect((await request(admin, "POST", "/api/account/telegram/connect", { password: "wrong" })).status).toBe(401);
      saveTelegramBotSettings({ commandsEnabled: false });
      expect((await request(admin, "POST", "/api/account/telegram/connect", { password: PASSWORD })).status).toBe(409);
    });

    test("asks SSO users for a recent sign-in instead", async () => {
      enableBot();
      const ssoId = addUser("sso", { passwordHash: null, authProvider: "oidc", oidcIssuer: "https://sso.invalid", oidcSubject: "1" });
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 20 * 60_000 });
      const old = await signIn(ssoId, "oidc");
      vi.useRealTimers();
      expect(await request(old, "POST", "/api/account/telegram/connect", {}))
        .toMatchObject({ status: 403, body: { code: "RECENT_SIGN_IN_REQUIRED" } });
      expect((await request(await signIn(ssoId, "oidc"), "POST", "/api/account/telegram/connect", {})).status).toBe(200);
    });

    test("a Telegram account belongs to one user, who can connect it again", async () => {
      enableBot();
      await connect(admin);
      const taken = await connect(viewer);
      expect(taken).toMatchObject({ status: 409, body: { error: expect.stringContaining("another user") } });
      // Connecting again must not extend what the connection sees.
      getDb().update(telegramLinks).set({ systemIds: "[3]" }).run();
      expect((await connect(admin)).body.links).toEqual([expect.objectContaining({ systemIds: [3] })]);
    });

    test("a sign-in cannot extend a connection that has more rights than it", async () => {
      enableBot();
      getDb().update(users).set({ oidcRole: "admin", oidcLinkedAt: "2026-01-01 00:00:00", authProvider: "oidc", oidcIssuer: "https://sso.invalid", oidcSubject: "2" }).where(eq(users.id, viewerId)).run();
      const linkId = addLink(viewerId, "55", { roleSource: "oidc", systemIds: "[1]" });
      const state = await request<TelegramAccountState>(viewer, "GET", "/api/account/telegram");
      expect(state.body.links[0].editable).toBe(false);
      expect((await request(viewer, "PATCH", `/api/account/telegram/${linkId}`, { systemIds: null })).status).toBe(403);
      expect(resolveTelegramAccess("55")).toMatchObject({ access: { role: "admin", systemIds: [1] } });
      expect((await request(await signIn(viewerId, "oidc"), "PATCH", `/api/account/telegram/${linkId}`, { systemIds: [2] })).status).toBe(200);

      getDb().update(users).set({ oidcRole: "read-only", oidcLinkedAt: "2026-01-01 00:00:00" }).where(eq(users.id, adminId)).run();
      const ssoLink = addLink(adminId, "66", { roleSource: "oidc" });
      expect((await request(admin, "PATCH", `/api/account/telegram/${ssoLink}`, { systemIds: [2] })).status).toBe(200);
    });

    test.each([
      ["commands are turned off", { commandsEnabled: false }, "turned off"],
      ["the bot is changed", { botToken: OTHER_BOT_TOKEN }, "was changed"],
    ])("makes no link when %s while Telegram is asked", async (_reason, changes, message) => {
      enableBot();
      env.telegram.on.getMe = () => {
        saveTelegramBotSettings(changes);
        return telegramReply(200, { ok: true, result: { username: "ludash_test_bot" } });
      };
      expect(await request(admin, "POST", "/api/account/telegram/connect", { password: PASSWORD }))
        .toMatchObject({ status: 409, body: { error: expect.stringContaining(message) } });
    });

    test("connects nobody after commands were turned off", async () => {
      enableBot();
      const { body } = await request<TelegramConnectStart>(admin, "POST", "/api/account/telegram/connect", { password: PASSWORD });
      await pressStart(body.url);
      saveTelegramBotSettings({ commandsEnabled: false });
      expect((await request(admin, "POST", `/api/account/telegram/connect/${body.id}/confirm`, { telegramUserId: "55" })).status).toBe(409);
      expect(getDb().select().from(telegramLinks).all()).toEqual([]);
    });

    test("users change and remove only their own connections", async () => {
      enableBot();
      const linkId = addLink(adminId, "55", { permissions: '["updates:check"]', migrated: 1 });
      expect((await request(viewer, "PATCH", `/api/account/telegram/${linkId}`, { allowUpgrades: true })).status).toBe(404);
      expect((await request(viewer, "DELETE", `/api/account/telegram/${linkId}`)).status).toBe(404);
      for (const body of [{ allowUpgrades: 1 }, { systemIds: "all" }, { systemIds: [0] }]) {
        expect((await request(admin, "PATCH", `/api/account/telegram/${linkId}`, body)).status).toBe(400);
      }
      const changed = await request<TelegramAccountState>(admin, "PATCH", `/api/account/telegram/${linkId}`, { allowUpgrades: true, systemIds: [3] });
      expect(changed.body.links[0]).toMatchObject({ allowUpgrades: true, systemIds: [3], migrated: false });
      expect((await request<TelegramAccountState>(admin, "DELETE", `/api/account/telegram/${linkId}`)).body.links).toEqual([]);
    });

    test("a read-only user gets no upgrades and cannot save them for later", async () => {
      enableBot();
      const linkId = addLink(viewerId, "55");
      const state = await request<TelegramAccountState>(viewer, "GET", "/api/account/telegram");
      expect(state.body).toMatchObject({ available: true, upgradesAvailable: false });
      expect((await request(viewer, "PATCH", `/api/account/telegram/${linkId}`, { allowUpgrades: false })).status).toBe(200);
      expect((await request(viewer, "PATCH", `/api/account/telegram/${linkId}`, { allowUpgrades: true })).status).toBe(403);
      expect(getDb().select().from(telegramLinks).get()?.permissions).not.toContain("updates:apply");
      expect(resolveTelegramAccess("55")).toMatchObject({ ok: true, access: { permissions: [] } });
    });

    test("pauses when the dashboard is not used, until the next sign-in", async () => {
      enableBot();
      saveTelegramBotSettings({ accessDays: 30 });
      addLink(adminId, "55", { lastActiveAt: "2020-01-01 00:00:00" });
      expect((await request<TelegramAccountState>(admin, "GET", "/api/account/telegram")).body.links[0].paused).toBe(true);
      await signIn(viewerId);
      expect(resolveTelegramAccess("55").ok).toBe(false);
      await signIn(adminId);
      expect(resolveTelegramAccess("55").ok).toBe(true);
    });
  });

  describe("when accounts change", () => {
    const linkCount = () => getDb().select().from(telegramLinks).all().length;

    beforeEach(() => {
      enableBot();
      addLink(viewerId, "55", { name: "Vic", username: "vic" });
    });

    test("administrators see and disconnect the accounts of others", async () => {
      const { body } = await request(admin, "GET", "/api/users");
      expect(body.users.map((user: { telegramAccounts: string[] }) => user.telegramAccounts)).toEqual([[], ["Vic (@vic)"]]);
      expect((await request(viewer, "POST", `/api/users/${viewerId}/disconnect-telegram`)).status).toBe(403);
      expect((await request(admin, "POST", `/api/users/${viewerId}/disconnect-telegram`)).body.user.telegramAccounts).toEqual([]);
      expect((await request(admin, "POST", `/api/users/${viewerId}/disconnect-telegram`)).status).toBe(400);
      expect(linkCount()).toBe(0);
    });

    test("disabling stops the commands, and enabling brings them back", async () => {
      await request(admin, "PATCH", `/api/users/${viewerId}`, { disabled: true });
      expect(resolveTelegramAccess("55")).toEqual({ ok: false, problem: "account-unavailable" });
      await request(admin, "PATCH", `/api/users/${viewerId}`, { disabled: false });
      expect(resolveTelegramAccess("55").ok).toBe(true);
    });

    test.each([
      ["a new password from an administrator", () =>
        request(admin, "POST", `/api/users/${viewerId}/password`, { password: "Password2", requirePasswordChange: false })],
      ["an own new password", () =>
        request(viewer, "POST", "/api/auth/change-password", { currentPassword: PASSWORD, newPassword: "Password2" })],
      ["deleting the user", () => request(admin, "DELETE", `/api/users/${viewerId}`)],
    ])("%s disconnects Telegram", async (_reason, change) => {
      expect((await change()).status).toBe(200);
      expect(linkCount()).toBe(0);
    });

    test("removing the SSO link removes what was connected with it", () => {
      linkOidcIdentity(viewerId, { issuer: "https://sso.invalid", subject: "1", username: "vic", role: "admin" }, "verified");
      addLink(viewerId, "66", { roleSource: "oidc" });
      unlinkOidcIdentity(viewerId);
      expect(getDb().select().from(telegramLinks).all().map(({ telegramUserId }) => telegramUserId)).toEqual(["55"]);
    });
  });

  describe("the bot's own requests", () => {
    const access = (telegramUserId = "55") => {
      const result = resolveTelegramAccess(telegramUserId);
      if (!result.ok) throw new Error(result.problem);
      return result.access;
    };

    beforeEach(() => {
      enableBot();
      getDb().insert(systems).values({
        name: "alpha",
        hostname: "alpha.invalid",
        port: 22,
        authType: "password",
        username: "root",
      } as typeof systems.$inferInsert).run();
    });

    test("read what the user can read, without a session or token", async () => {
      addLink(viewerId, "55");
      const { systems: visible } = await callDashboardApi<{ systems: Array<{ name: string }> }>(access(), "GET", "/api/systems?scope=visible");
      expect(visible.map(({ name }) => name)).toEqual(["alpha"]);
      await __testing.processUpdate(BOT_TOKEN, messageFrom("55", "/status"));
      expect(env.telegram.texts("55").at(-1)).toContain("alpha");
    });

    test("have the limits of an API token", async () => {
      addLink(adminId, "55", { permissions: '["updates:check"]' });
      const status = (method: "GET" | "POST", path: string) =>
        callDashboardApi(access(), method, path).then(() => 200, (error: DashboardApiError) => error.status);
      expect(await status("POST", "/api/systems/1/upgrade")).toBe(403);
      expect(await status("GET", "/api/users")).toBe(403);
      expect(await status("GET", "/api/telegram/settings")).toBe(403);
      expect(await status("GET", "/api/account/telegram")).toBe(403);
      expect(await status("POST", "/api/systems/reorder")).not.toBe(200);
    });

    test("end with the connection", async () => {
      const linkId = addLink(adminId, "55");
      const before = access();
      getDb().delete(telegramLinks).where(eq(telegramLinks.id, linkId)).run();
      addLink(viewerId, "55");
      await expect(callDashboardApi(before, "GET", "/api/systems")).rejects.toThrow(TelegramAccessEndedError);
    });

    test("cannot be imitated from outside", async () => {
      addLink(adminId, "55");
      const res = await app.request("/api/systems", { headers: { host: "localhost" } }, { telegramUserId: "55", linkId: 1 });
      expect(res.status).toBe(401);
    });
  });

  describe("branded bot profile photo", () => {
    const PNG_LOGO = {
      contentType: "image/png" as const,
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    };
    const jpeg = (marker: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, marker]);
    const uploads = () => Promise.all(env.telegram.of("setMyProfilePhoto").map(async ({ body }) =>
      Buffer.from(await ((body.form as FormData).get("avatar") as File).arrayBuffer())));

    test("is uploaded once per logo when connecting", async () => {
      enableBot();
      saveAppLogo(PNG_LOGO, jpeg(1));
      await request(admin, "POST", "/api/telegram/chats/connect");
      await request(admin, "POST", "/api/telegram/chats/connect");
      expect(await uploads()).toEqual([jpeg(1)]);
    });

    test("does not keep anybody from connecting when it fails", async () => {
      enableBot();
      env.telegram.on.setMyProfilePhoto = () => telegramReply(400, { ok: false, description: "bad photo" });
      vi.spyOn(logger, "warn").mockImplementation(() => {});
      expect((await request(admin, "POST", "/api/telegram/chats/connect")).status).toBe(200);
    });

    test("is not uploaded when Telegram is turned off while somebody connects", async () => {
      enableBot();
      env.telegram.on.getMe = async () => {
        await request(admin, "PUT", "/api/telegram/settings", { enabled: false });
        return telegramReply(200, { ok: true, result: { username: "ludash_test_bot" } });
      };
      expect(await request(admin, "POST", "/api/telegram/chats/connect"))
        .toMatchObject({ status: 409, body: { error: expect.stringContaining("turned off") } });
      expect(await uploads()).toEqual([]);
    });

    test("follows the logo for every bot in use", async () => {
      enableBot();
      saveAppLogo(PNG_LOGO, jpeg(1));
      await syncBrandingProfilePhotos();
      expect(await uploads()).toEqual([]);
      await start();
      await syncBrandingProfilePhotos();
      await syncBrandingProfilePhotos();
      saveAppLogo(PNG_LOGO, jpeg(2));
      await syncBrandingProfilePhotos();
      expect(await uploads()).toEqual([jpeg(1), jpeg(2)]);
    });
  });
});
