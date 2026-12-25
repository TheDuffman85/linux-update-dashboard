import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createHash } from "crypto";
import { eq } from "drizzle-orm";
import { getDb } from "../../server/db";
import { apiTokens, notifications, telegramLinks, users } from "../../server/db/schema";
import { logger } from "../../server/logger";
import { getEncryptor, initEncryptor } from "../../server/security";
import { listNotifications, testNotification } from "../../server/services/notification-service";
import { __testing, start } from "../../server/services/telegram/bot";
import { resolveTelegramAccess } from "../../server/services/telegram/links";
import { dropRedundantBotTokens, migrateTelegramSetups } from "../../server/services/telegram/migration";
import {
  decryptStored,
  getTelegramBotSettings,
  hasTelegramBotRow,
  saveTelegramBotSettings,
} from "../../server/services/telegram/settings";
import { addUser, BOT_TOKEN, messageFrom, OTHER_BOT_TOKEN, setUpTelegram } from "../helpers/telegram";

describe("moving Telegram setups of earlier versions", () => {
  let env: ReturnType<typeof setUpTelegram>;
  let adminId: number;
  let tokenCount: number;

  beforeEach(() => {
    env = setUpTelegram();
    vi.spyOn(logger, "info").mockImplementation(() => {});
    adminId = addUser("admin");
    tokenCount = 0;
  });

  afterEach(() => env.tearDown());

  interface OldChannel {
    name?: string;
    enabled?: number;
    botToken?: string | null;
    chatId?: string | null;
    commands?: boolean;
    systemIds?: number[] | null;
    /** The owner of the channel's API token; null when the token is missing. */
    owner?: number | null;
    token?: Partial<typeof apiTokens.$inferInsert>;
    config?: Record<string, unknown>;
  }

  /** A channel as the previous version stored it, with the API token it ran commands with. */
  function addOldChannel({
    name = "Ops",
    enabled = 1,
    botToken = BOT_TOKEN,
    chatId = "55",
    commands = true,
    systemIds = null,
    owner = adminId,
    token = {},
    config = {},
  }: OldChannel = {}): number {
    const encrypt = (value: string) => getEncryptor().encrypt(value);
    let command = {};
    if (commands) {
      tokenCount += 1;
      const plain = `ludash_command_token_${tokenCount}`;
      const id = owner === null ? 999 : getDb().insert(apiTokens).values({
        userId: owner,
        name: `Telegram bot: ${name}`,
        tokenHash: createHash("sha256").update(plain).digest("hex"),
        permissions: '["updates:check","updates:apply"]',
        ...token,
      }).returning().get().id;
      command = { commandApiTokenEncrypted: encrypt(plain), commandApiTokenId: id };
    }
    return getDb().insert(notifications).values({
      name,
      type: "telegram",
      enabled,
      notifyOn: '["updates"]',
      systemIds: systemIds && JSON.stringify(systemIds),
      config: JSON.stringify({
        ...(botToken ? { telegramBotToken: encrypt(botToken), botUsername: "old_bot" } : {}),
        ...(chatId ? { chatId, chatDisplayName: "Alice", chatBoundAt: "2026-01-01T00:00:00Z" } : {}),
        chatBindingStatus: chatId ? "bound" : "unbound",
        commandsEnabled: commands,
        ...command,
        ...config,
      }),
    }).returning().get().id;
  }

  const configOf = (id: number) =>
    JSON.parse(getDb().select().from(notifications).where(eq(notifications.id, id)).get()!.config);
  const ownTokenOf = (id: number) => {
    const { telegramBotToken } = configOf(id);
    return telegramBotToken ? decryptStored(telegramBotToken) : null;
  };
  const links = () => getDb().select().from(telegramLinks).all();
  const tokens = () => getDb().select().from(apiTokens).all();

  test("a bot with commands goes on working without anybody doing something", async () => {
    const id = addOldChannel({ systemIds: [1, 2] });
    migrateTelegramSetups();

    expect(getTelegramBotSettings()).toEqual({
      enabled: true,
      botToken: BOT_TOKEN,
      username: "old_bot",
      commandsEnabled: true,
      upgradesEnabled: true,
      accessDays: null,
    });
    expect(configOf(id)).toEqual({ chatId: "55", chatDisplayName: "Alice" });
    expect(tokens()).toEqual([]);
    expect(resolveTelegramAccess("55")).toMatchObject({
      ok: true,
      access: { userId: adminId, permissions: ["updates:check", "updates:apply"], systemIds: [1, 2] },
    });
    expect(links()[0]).toMatchObject({ name: "Alice", migrated: 1, roleSource: "local" });

    await __testing.processUpdate(BOT_TOKEN, messageFrom("55", "/version"));
    expect(env.telegram.texts("55")).toHaveLength(1);
    expect((await testNotification(id)).success).toBe(true);
    expect(env.telegram.of("sendMessage").at(-1)).toMatchObject({ token: BOT_TOKEN, body: { chat_id: "55" } });
  });

  test("runs only once, and leaves later changes alone", () => {
    addOldChannel();
    migrateTelegramSetups();
    saveTelegramBotSettings({ commandsEnabled: false, accessDays: 30 });
    getDb().delete(telegramLinks).run();
    const before = getDb().select().from(notifications).all();
    migrateTelegramSetups();
    expect(getDb().select().from(notifications).all()).toEqual(before);
    expect(links()).toEqual([]);
    expect(getTelegramBotSettings()).toMatchObject({ commandsEnabled: false, accessDays: 30 });
  });

  test("a removed bot does not come back", () => {
    addOldChannel();
    migrateTelegramSetups();
    saveTelegramBotSettings({ botToken: null });
    migrateTelegramSetups();
    expect(getTelegramBotSettings().botToken).toBeNull();
  });

  test("does nothing without Telegram channels", () => {
    getDb().insert(notifications).values({ name: "Mail", type: "email", notifyOn: "[]", config: "{}" }).run();
    migrateTelegramSetups();
    expect(hasTelegramBotRow()).toBe(false);
  });

  test("notifications without commands turn no commands on", () => {
    const id = addOldChannel({ commands: false });
    migrateTelegramSetups();
    expect(getTelegramBotSettings()).toMatchObject({
      botToken: BOT_TOKEN,
      commandsEnabled: false,
      upgradesEnabled: false,
      accessDays: 90,
    });
    expect(links()).toEqual([]);
    expect(configOf(id)).toEqual({ chatId: "55", chatDisplayName: "Alice" });
  });

  test("channels with the same bot share it, others keep theirs", async () => {
    const plain = addOldChannel({ name: "Plain", botToken: OTHER_BOT_TOKEN, chatId: "77", commands: false });
    const main = addOldChannel({ name: "Main" });
    const same = addOldChannel({ name: "Same", chatId: "66", commands: false });
    migrateTelegramSetups();
    // The bot whose commands work is the one to set up, wherever it is in the list.
    expect(getTelegramBotSettings().botToken).toBe(BOT_TOKEN);
    expect([plain, main, same].map(ownTokenOf)).toEqual([OTHER_BOT_TOKEN, null, null]);
    expect((await testNotification(plain)).success).toBe(true);
    expect(env.telegram.of("sendMessage")[0]).toMatchObject({ token: OTHER_BOT_TOKEN, body: { chat_id: "77" } });

    saveTelegramBotSettings({ botToken: OTHER_BOT_TOKEN });
    dropRedundantBotTokens();
    expect(ownTokenOf(plain)).toBeNull();
  });

  test("a restored channel with the bot from Settings gets no bot of its own while Telegram is off", () => {
    saveTelegramBotSettings({ botToken: BOT_TOKEN, enabled: false });
    const id = addOldChannel({ commands: false });
    migrateTelegramSetups();
    const { config } = getDb().select().from(notifications).where(eq(notifications.id, id)).get()!;
    expect(JSON.parse(config)).toEqual({ chatId: "55", chatDisplayName: "Alice" });
    expect(getTelegramBotSettings().enabled).toBe(false);
  });

  test("commands to a second bot go on working there", async () => {
    addOldChannel({ name: "One" });
    addOldChannel({ name: "Two", botToken: OTHER_BOT_TOKEN, chatId: "66" });
    migrateTelegramSetups();
    await __testing.processUpdate(OTHER_BOT_TOKEN, messageFrom("66", "/version"));
    expect(env.telegram.of("sendMessage")).toEqual([expect.objectContaining({ token: OTHER_BOT_TOKEN })]);

    // That bot is only for the chat of its channel.
    await __testing.processUpdate(OTHER_BOT_TOKEN, messageFrom("55", "/version"));
    expect(env.telegram.of("sendMessage")).toHaveLength(1);
  });

  test("removing the bot from Settings stops commands to every bot", async () => {
    addOldChannel({ name: "One" });
    const second = addOldChannel({ name: "Two", botToken: OTHER_BOT_TOKEN, chatId: "66" });
    migrateTelegramSetups();
    saveTelegramBotSettings({ botToken: null, username: null });
    expect(resolveTelegramAccess("66")).toEqual({ ok: false, problem: "commands-off" });
    await start();
    expect(env.telegram.of("getUpdates")).toEqual([]);
    expect(env.telegram.of("setMyCommands")).toEqual([]);
    expect((await testNotification(second)).success).toBe(true);
  });

  const CHECK = { permissions: '["updates:check"]' };
  test.each<[string, OldChannel[], number[] | null, string[]]>([
    ["the same permissions", [{ systemIds: [1] }, { systemIds: [2] }], [1, 2], ["updates:check", "updates:apply"]],
    ["upgrades for one of two systems", [{ systemIds: [1], token: CHECK }, { systemIds: [2] }], [1, 2], ["updates:check"]],
    ["upgrades for one of all systems", [{ token: CHECK }, { systemIds: [2] }], null, ["updates:check"]],
    ["upgrades for every system", [{ systemIds: [1], token: CHECK }, { systemIds: [1, 2] }], [1, 2], ["updates:check", "updates:apply"]],
    ["upgrades for all systems", [{ systemIds: [1], token: CHECK }, {}], null, ["updates:check", "updates:apply"]],
  ])("a chat of several channels gets nothing they did not allow it: %s", (_name, channels, systemIds, permissions) => {
    for (const channel of channels) addOldChannel(channel);
    migrateTelegramSetups();
    expect(links()).toHaveLength(1);
    expect(JSON.parse(links()[0].systemIds ?? "null")).toEqual(systemIds);
    expect(JSON.parse(links()[0].permissions)).toEqual(permissions);
    expect(tokens()).toEqual([]);
  });

  test("a chat linked by two administrators goes to one who can still use it", () => {
    const former = addUser("former", { role: "read-only", isAdmin: 0 });
    addOldChannel({ name: "A", owner: former, systemIds: null });
    addOldChannel({ name: "B", owner: adminId, systemIds: [3] });
    migrateTelegramSetups();
    expect(links()).toEqual([expect.objectContaining({ userId: adminId, systemIds: "[3]" })]);
  });

  test("each administrator keeps their own chat", () => {
    const other = addUser("other");
    addOldChannel({ name: "A" });
    addOldChannel({ name: "B", chatId: "66", owner: other });
    migrateTelegramSetups();
    expect(links().map(({ userId, telegramUserId }) => [userId, telegramUserId]))
      .toEqual([[adminId, "55"], [other, "66"]]);
  });

  test("keeps limiting a connection of an SSO sign-in to the SSO role", () => {
    const linked = addUser("linked", { oidcRole: "read-only", oidcLinkedAt: "2026-01-01 00:00:00" });
    addOldChannel({ owner: linked, token: { roleSource: "oidc" } });
    migrateTelegramSetups();
    expect(resolveTelegramAccess("55")).toMatchObject({ ok: true, access: { role: "read-only", permissions: [] } });
  });

  test.each<[string, OldChannel]>([
    ["the channel is disabled", { enabled: 0 }],
    ["the API token was revoked", { owner: null }],
    ["the API token expired", { token: { expiresAt: "2020-01-01 00:00:00" } }],
    ["the chat is a group", { chatId: "-100123" }],
    ["no chat was linked", { chatId: null }],
    ["commands were turned off", { config: { commandsEnabled: false } }],
  ])("commands that did not work do not start to: %s", (_reason, channel) => {
    const id = addOldChannel(channel);
    migrateTelegramSetups();
    expect(links()).toEqual([]);
    expect(tokens()).toEqual([]);
    expect(getTelegramBotSettings()).toMatchObject({ botToken: BOT_TOKEN, commandsEnabled: false });
    expect(Object.keys(configOf(id))).not.toContain("commandApiTokenEncrypted");
  });

  test("leaves channels it cannot read alone, and moves the others", () => {
    const damaged = getDb().insert(notifications)
      .values({ name: "Damaged", type: "telegram", notifyOn: "[]", config: "{oops" }).returning().get().id;
    const encryptor = getEncryptor();
    initEncryptor("another key, as after a wrong LUDASH_ENCRYPTION_KEY");
    const foreign = addOldChannel({ name: "Foreign", botToken: OTHER_BOT_TOKEN, chatId: "66" });
    const foreignConfig = configOf(foreign);
    initEncryptor(Buffer.alloc(32, 1).toString("base64"));
    expect(getEncryptor()).not.toBe(encryptor);
    addOldChannel({ name: "Good" });
    migrateTelegramSetups();
    expect(getTelegramBotSettings().botToken).toBe(BOT_TOKEN);
    // Looking at the notifications must not remove what the migration needs later.
    expect(JSON.stringify(listNotifications())).not.toContain("commandApiToken");
    expect(configOf(foreign)).toEqual(foreignConfig);
    expect(getDb().select().from(notifications).where(eq(notifications.id, damaged)).get()!.config).toBe("{oops");

    initEncryptor("another key, as after a wrong LUDASH_ENCRYPTION_KEY");
    migrateTelegramSetups();
    expect(links().map((link) => link.telegramUserId)).toEqual(["55", "66"]);
  });

  test("encrypts a token from before secrets were encrypted", () => {
    addOldChannel({ name: "Main" });
    const plain = addOldChannel({ name: "Plain", commands: false, chatId: "7", config: { telegramBotToken: OTHER_BOT_TOKEN } });
    migrateTelegramSetups();
    expect(configOf(plain).telegramBotToken).not.toBe(OTHER_BOT_TOKEN);
    expect(ownTokenOf(plain)).toBe(OTHER_BOT_TOKEN);
  });

  test("a failure changes nothing and does not stop the dashboard", () => {
    const id = addOldChannel();
    const before = configOf(id);
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    getDb().run("DROP TABLE telegram_links");
    expect(() => migrateTelegramSetups()).not.toThrow();
    expect(error).toHaveBeenCalledOnce();
    expect(configOf(id)).toEqual(before);
    expect(hasTelegramBotRow()).toBe(false);
    expect(tokens()).toHaveLength(1);
  });

  test("connections go when their user is deleted", () => {
    addOldChannel();
    migrateTelegramSetups();
    getDb().delete(users).where(eq(users.id, adminId)).run();
    expect(links()).toEqual([]);
  });
});
