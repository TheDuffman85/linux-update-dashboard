import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { getEncryptor } from "../../server/security";
import {
  resolveTelegramBotToken,
  telegramProvider,
  TELEGRAM_NOT_CONFIGURED_MESSAGE,
  TELEGRAM_NOT_CONNECTED_MESSAGE,
} from "../../server/services/notifications/telegram";
import { setTelegramBotStatus } from "../../server/services/telegram/bot-status";
import { saveTelegramBotSettings } from "../../server/services/telegram/settings";
import { __testing as requestSecurityTesting, rememberTrustedPublicOrigin } from "../../server/request-security";
import { BOT_TOKEN, OTHER_BOT_TOKEN, setUpTelegram, telegramReply } from "../helpers/telegram";

let env: ReturnType<typeof setUpTelegram>;
beforeEach(() => {
  env = setUpTelegram();
});
afterEach(() => env.tearDown());

describe("telegram provider config", () => {
  const ownBot = () => ({ telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN), chatId: "42", chatDisplayName: "Ops" });

  test("a channel needs only a chat, and can be saved before it has one", () => {
    expect(telegramProvider.validateConfig({})).toBeNull();
    expect(telegramProvider.validateConfig({ telegramBotToken: "", chatId: "42", chatDisplayName: "Ops" })).toBeNull();
    expect(telegramProvider.validateConfig({ chatId: "-100123" })).toBeNull();
    expect(telegramProvider.validateConfig({ chatId: "@ops" })).toContain("chat ID");
    expect(telegramProvider.validateConfig({ commandsEnabled: true })).toContain("Unsupported");
  });

  test("does not accept a bot token for a single channel any more", () => {
    expect(telegramProvider.validateConfig({ telegramBotToken: BOT_TOKEN })).toContain("Settings");
    expect(telegramProvider.validateConfig({ telegramBotToken: "(stored)" })).toContain("Settings");
  });

  test("a channel with its own bot keeps it until it gets another chat", () => {
    const stored = ownBot();
    expect(telegramProvider.maskConfig(stored)).toEqual({ telegramBotToken: "(stored)", chatId: "42", chatDisplayName: "Ops" });

    const kept = telegramProvider.mergeConfig(stored, { telegramBotToken: "(stored)", chatId: "42", chatDisplayName: "Ops" });
    expect(kept).toEqual(stored);
    expect(telegramProvider.validateConfig(kept)).toBeNull();
    expect(resolveTelegramBotToken(telegramProvider.prepareConfigForStorage(kept))).toBe(OTHER_BOT_TOKEN);

    expect(telegramProvider.mergeConfig(stored, { telegramBotToken: "", chatId: "7", chatDisplayName: "Me" }))
      .toEqual({ chatId: "7", chatDisplayName: "Me" });
    expect(telegramProvider.mergeConfig(stored, { telegramBotToken: "", chatId: "", chatDisplayName: "" })).toEqual({});
  });

  test("shows the status of the bot the channel sends with", () => {
    expect(telegramProvider.maskConfig({ chatId: "42" }).botStatus).toBe("not-configured");
    saveTelegramBotSettings({ botToken: BOT_TOKEN });
    expect(telegramProvider.maskConfig({ chatId: "42" })).toEqual({ chatId: "42" });
    setTelegramBotStatus(BOT_TOKEN, "conflict");
    expect(telegramProvider.maskConfig({ chatId: "42" }).botStatus).toBe("conflict");
    expect(telegramProvider.maskConfig(ownBot())).not.toHaveProperty("botStatus");
  });
});

describe("telegram provider sending", () => {
  afterEach(() => {
    requestSecurityTesting.resetKnownPublicOrigin();
  });

  const payload = { title: "Updates", body: "Body" } as Parameters<typeof telegramProvider.send>[0];

  test("says what is missing", async () => {
    expect(await telegramProvider.send(payload, { chatId: "42" }))
      .toMatchObject({ success: false, error: TELEGRAM_NOT_CONFIGURED_MESSAGE });
    saveTelegramBotSettings({ botToken: BOT_TOKEN });
    expect(await telegramProvider.send(payload, {}))
      .toMatchObject({ success: false, error: TELEGRAM_NOT_CONNECTED_MESSAGE });
    setTelegramBotStatus(BOT_TOKEN, "invalid-token");
    expect((await telegramProvider.send(payload, {})).error).toContain("rejected the bot token");
  });

  test("sends with the channel's own bot, or that of the settings", async () => {
    saveTelegramBotSettings({ botToken: BOT_TOKEN });
    await telegramProvider.send(payload, { chatId: "42" });
    await telegramProvider.send(payload, { chatId: "42", telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN) });
    expect(env.telegram.of("sendMessage").map(({ token }) => token)).toEqual([BOT_TOKEN, OTHER_BOT_TOKEN]);
  });

  test("sends nothing while Telegram is turned off, not even with a channel's own bot", async () => {
    saveTelegramBotSettings({ botToken: BOT_TOKEN, enabled: false });
    const own = { chatId: "42", telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN) };
    for (const config of [{ chatId: "42" }, own]) {
      expect(await telegramProvider.send(payload, config))
        .toMatchObject({ success: false, error: expect.stringContaining("Telegram is turned off") });
      expect(telegramProvider.maskConfig(config).botStatus).toBe("disabled");
    }
    expect(env.telegram.calls).toEqual([]);
  });

  test("explains refusals of Telegram", async () => {
    saveTelegramBotSettings({ botToken: BOT_TOKEN });
    env.telegram.on.sendMessage = () => telegramReply(403, { ok: false, description: "Forbidden: bot was blocked by the user" });
    expect((await telegramProvider.send(payload, { chatId: "42" })).error).toContain("press Start");
    env.telegram.on.sendMessage = () => telegramReply(500, { ok: false, description: "Internal" });
    expect((await telegramProvider.send(payload, { chatId: "42" })).error).toBe("telegram returned 500: Internal");
    env.telegram.validTokens.clear();
    expect((await telegramProvider.send(payload, { chatId: "42" })).error).toContain("rejected the bot token");
  });

  test("waits once when Telegram asks to slow down", async () => {
    saveTelegramBotSettings({ botToken: BOT_TOKEN });
    env.telegram.on.sendMessage = () => env.telegram.of("sendMessage").length === 1
      ? telegramReply(429, { ok: false, description: "Too Many Requests", parameters: { retry_after: 0.01 } })
      : telegramReply(200, { ok: true });
    expect((await telegramProvider.send(payload, { chatId: "42" })).success).toBe(true);
  });

  test("does not try again when Telegram was turned off while it waited", async () => {
    saveTelegramBotSettings({ botToken: BOT_TOKEN });
    env.telegram.on.sendMessage = () => {
      saveTelegramBotSettings({ enabled: false });
      return telegramReply(429, { ok: false, description: "Too Many Requests", parameters: { retry_after: 0.01 } });
    };
    expect(await telegramProvider.send(payload, { chatId: "42" }))
      .toMatchObject({ success: false, error: expect.stringContaining("turned off") });
    expect(env.telegram.of("sendMessage")).toHaveLength(1);
  });

  test("says that there is no bot, even if Telegram was turned off before it was removed", async () => {
    saveTelegramBotSettings({ enabled: false });
    expect(await telegramProvider.send(payload, { chatId: "42" }))
      .toMatchObject({ success: false, error: TELEGRAM_NOT_CONFIGURED_MESSAGE });
    expect(telegramProvider.maskConfig({ chatId: "42" }).botStatus).toBe("not-configured");
  });

  test("posts sendMessage to the chat of the channel", async () => {
    const previousBaseUrl = process.env.LUDASH_BASE_URL;
    delete process.env.LUDASH_BASE_URL;

    let requestBody = "";
    try {
      globalThis.fetch = (async (_input, init) => {
        requestBody = String(init?.body || "");
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }) as typeof fetch;

      rememberTrustedPublicOrigin("https://dashboard.example.com");

      const result = await telegramProvider.send(
        {
          title: "Updates",
          body: "2 packages",
          tags: ["package"],
          event: {
            title: "Updates",
            body: "2 packages",
            priority: "default",
            tags: ["package"],
            sentAt: new Date().toISOString(),
            eventTypes: [],
            totals: {
              systemsWithUpdates: 0,
              totalUpdates: 0,
              totalSecurity: 0,
              totalKeptBack: 0,
              unreachableSystems: 0,
            },
            updates: [],
            unreachable: [],
            appUpdate: null,
          },
        },
        {
          telegramBotToken: getEncryptor().encrypt(BOT_TOKEN),
          chatId: "55",
        }
      );

      expect(result.success).toBe(true);
      const parsedBody = JSON.parse(requestBody) as {
        chat_id: string;
        text: string;
        parse_mode?: string;
        reply_markup?: { inline_keyboard?: Array<Array<{ text?: string; url?: string }>> };
      };
      expect(parsedBody.chat_id).toBe("55");
      expect(parsedBody.parse_mode).toBe("HTML");
      expect(parsedBody.text).toBe("<b>📦 Updates</b>\n\n2 packages");
      expect(parsedBody.reply_markup?.inline_keyboard?.[0]?.[0]).toEqual({
        text: "Open LUD",
        url: "https://dashboard.example.com/",
      });
    } finally {
      if (previousBaseUrl === undefined) delete process.env.LUDASH_BASE_URL;
      else process.env.LUDASH_BASE_URL = previousBaseUrl;
    }
  });

  test("adds an Open release button for app updates", async () => {
    let requestBody = "";
    globalThis.fetch = (async (_input, init) => {
      requestBody = String(init?.body || "");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }) as typeof fetch;

    const result = await telegramProvider.send(
      {
        title: "Application update available",
        body: "Linux Update Dashboard: v2026.3.1 -> v2026.3.2",
        tags: ["arrow_up"],
        event: {
          title: "Application update available",
          body: "Linux Update Dashboard: v2026.3.1 -> v2026.3.2",
          priority: "default",
          tags: ["arrow_up"],
          sentAt: new Date().toISOString(),
          eventTypes: ["appUpdates"],
          totals: {
            systemsWithUpdates: 0,
            totalUpdates: 0,
            totalSecurity: 0,
            totalKeptBack: 0,
            unreachableSystems: 0,
          },
          updates: [],
          unreachable: [],
          appUpdate: {
            currentVersion: "2026.3.1",
            currentBranch: "main",
            remoteVersion: "2026.3.2",
            releaseUrl: "https://github.com/TheDuffman85/linux-update-dashboard/releases/tag/2026.3.2",
            repoUrl: "https://github.com/TheDuffman85/linux-update-dashboard",
          },
        },
      },
      {
        telegramBotToken: getEncryptor().encrypt(BOT_TOKEN),
        chatId: "55",
      }
    );

    expect(result.success).toBe(true);
    const parsedBody = JSON.parse(requestBody) as {
      reply_markup?: { inline_keyboard?: Array<Array<{ text?: string; url?: string }>> };
    };
    expect(parsedBody.reply_markup?.inline_keyboard?.[0]?.[0]).toEqual({
      text: "Open release",
      url: "https://github.com/TheDuffman85/linux-update-dashboard/releases/tag/2026.3.2",
    });
  });
});
