import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getDb } from "../../server/db";
import { notifications, telegramLinks } from "../../server/db/schema";
import { getEncryptor } from "../../server/security";
import { logger } from "../../server/logger";
import { testNotification } from "../../server/services/notification-service";
import {
  getMainBotStatus,
  startConnect,
  start,
  stop,
  stopTurnedOff,
  syncTelegram,
} from "../../server/services/telegram/bot";
import { sendMessage } from "../../server/services/telegram/messages";
import { getTelegramBotSettings, saveTelegramBotSettings } from "../../server/services/telegram/settings";
import { addLink, addUser, BOT_TOKEN, OTHER_BOT_TOKEN, setUpTelegram, telegramReply as reply } from "../helpers/telegram";

const unauthorized = () => reply(401, { ok: false, description: "Unauthorized" });
const accepted = (result: unknown = true) => reply(200, { ok: true, result });
/** A long poll without any messages. */
const idle = () => new Promise<Response>(() => {});

describe("telegram polling", () => {
  let env: ReturnType<typeof setUpTelegram>;
  let userId: number;
  let onPoll: (call: number) => Response | Promise<Response>;
  let errorLog: ReturnType<typeof vi.spyOn>;
  let infoLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    env = setUpTelegram();
    errorLog = vi.spyOn(logger, "error").mockImplementation(() => {});
    infoLog = vi.spyOn(logger, "info").mockImplementation(() => {});
    userId = addUser("alice");
    addLink(userId, "55");
    saveTelegramBotSettings({ botToken: BOT_TOKEN, username: "ludash_test_bot", commandsEnabled: true });
    onPoll = idle;
    env.telegram.on.getUpdates = () => onPoll(polls().length);
  });

  afterEach(() => env.tearDown());

  const polls = () => env.telegram.of("getUpdates").map(({ token }) => token);

  function addChannel(config: Record<string, unknown>, enabled = 1): number {
    return getDb().insert(notifications).values({
      name: "homelab",
      type: "telegram",
      enabled,
      notifyOn: '["updates"]',
      systemIds: null,
      config: JSON.stringify(config),
    }).returning().get().id;
  }

  describe("only when needed", () => {
    test.each([
      ["commands are off", () => saveTelegramBotSettings({ commandsEnabled: false })],
      ["nobody is connected", () => getDb().delete(telegramLinks).run()],
      ["there is no bot", () => saveTelegramBotSettings({ botToken: null })],
    ])("does not poll when %s", async (_reason, change) => {
      change();
      await start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(polls()).toEqual([]);
    });

    test("polls while somebody connects, and stops afterwards", async () => {
      getDb().delete(telegramLinks).run();
      onPoll = () => new Promise((resolve) => setTimeout(() => resolve(accepted([])), 30_000));
      await start();
      await startConnect("chat", userId);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(polls().length).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(11 * 60_000);
      const count = polls().length;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(polls()).toHaveLength(count);
    });

    test("listens to a channel's own bot only for a connected chat", async () => {
      const telegramBotToken = getEncryptor().encrypt(OTHER_BOT_TOKEN);
      addChannel({ telegramBotToken, chatId: "77" });
      await start();
      await vi.advanceTimersByTimeAsync(0);
      expect(polls()).toEqual([BOT_TOKEN]);
      // It answers no commands, so it offers none.
      const menuBots = () => new Set(env.telegram.of("setMyCommands").map(({ token }) => token));
      expect(menuBots()).toEqual(new Set([BOT_TOKEN]));

      addLink(userId, "77");
      await syncTelegram();
      await vi.advanceTimersByTimeAsync(0);
      expect(polls()).toEqual([BOT_TOKEN, OTHER_BOT_TOKEN]);
      expect(menuBots()).toEqual(new Set([BOT_TOKEN, OTHER_BOT_TOKEN]));
    });

    test("uses no bot while Telegram is turned off, and polls again afterwards", async () => {
      addChannel({ telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN), chatId: "55" });
      saveTelegramBotSettings({ enabled: false });
      await start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(env.telegram.calls).toEqual([]);

      saveTelegramBotSettings({ enabled: true });
      await syncTelegram();
      await vi.advanceTimersByTimeAsync(0);
      expect(new Set(polls())).toEqual(new Set([BOT_TOKEN, OTHER_BOT_TOKEN]));

      saveTelegramBotSettings({ enabled: false });
      await syncTelegram();
      const count = env.telegram.calls.length;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(env.telegram.calls).toHaveLength(count);
    });

    describe("after Telegram was turned off and on again", () => {
      const command = (update_id: number, text: string) => ({
        update_id,
        message: { text, date: Math.floor(Date.now() / 1000), from: { id: 55 }, chat: { id: 55, type: "private" } },
      });
      /** Telegram says what time it is, but only to the second. */
      const answer = (updates: unknown[]) => new Response(JSON.stringify({ ok: true, result: updates }), {
        headers: { date: new Date(Math.floor(Date.now() / 1000) * 1000).toUTCString() },
      });
      const turnOff = () => {
        saveTelegramBotSettings({ enabled: false });
        stopTurnedOff();
      };
      /** Turns it on, and answers the next polls with these updates. */
      const turnOn = async (...batches: Array<() => unknown[]>) => {
        const before = polls().length;
        onPoll = (call) => {
          const batch = batches[call - before - 1];
          return batch ? answer(batch()) : idle();
        };
        saveTelegramBotSettings({ enabled: true });
        await syncTelegram();
        await vi.advanceTimersByTimeAsync(0);
      };

      beforeEach(async () => {
        vi.setSystemTime(new Date("2026-05-01T10:00:00.200Z"));
        await start();
        await vi.advanceTimersByTimeAsync(0);
        turnOff();
      });

      test("runs nothing from that time, even if it was sent in the same second", async () => {
        const early = command(1, "/version");
        await vi.advanceTimersByTimeAsync(550);
        await turnOn(() => [early]);
        expect(env.telegram.texts("55")).toEqual([]);
      });

      test("many commands from that time do not block the next one", async () => {
        const many = Array.from({ length: 130 }, (_, i) => command(i + 1, "/version"));
        await turnOn(() => many.slice(0, 100), () => many.slice(100), () => [command(200, "/version")]);
        expect(env.telegram.texts("55")).toHaveLength(1);
        expect(env.telegram.texts("55")[0]).not.toContain("Too many");
      });

      test("somebody who connects right away is not overlooked", async () => {
        let url = "";
        onPoll = () => reply(502, { ok: false, description: "Bad Gateway" });
        saveTelegramBotSettings({ enabled: true });
        await syncTelegram();
        ({ url } = await startConnect("chat", userId));
        const code = new URL(url).searchParams.get("start");
        onPoll = () => {
          onPoll = idle;
          return answer([command(1, "/version"), command(2, "/start old"), command(3, `/start ${code}`)]);
        };
        await vi.advanceTimersByTimeAsync(60_000);
        expect(env.telegram.texts("55")).toEqual([expect.stringContaining(", confirm this chat, and save the notification.")]);
        expect(polls().length).toBeGreaterThan(1);
      });
    });

    test("asks about no further bot once Telegram is turned off", async () => {
      addChannel({ telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN), chatId: "55" });
      env.telegram.on.getMe = () => {
        saveTelegramBotSettings({ enabled: false });
        stopTurnedOff();
        return accepted({ username: "ludash_test_bot" });
      };
      await start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(env.telegram.calls.map(({ method }) => method)).toEqual(["getMe"]);
    });

    test("sets no further command menu once Telegram is turned off", async () => {
      addLink(userId, "77");
      env.telegram.on.setMyCommands = () => {
        saveTelegramBotSettings({ enabled: false });
        stopTurnedOff();
        return accepted();
      };
      await start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(env.telegram.calls.at(-1)?.method).toBe("setMyCommands");
      expect(env.telegram.of("setMyCommands")).toHaveLength(1);
    });

    test("an answer that is ready after Telegram was turned off is not sent", async () => {
      saveTelegramBotSettings({ enabled: false });
      await sendMessage(BOT_TOKEN, "55", "Done");
      expect(env.telegram.calls).toEqual([]);
      expect(errorLog).not.toHaveBeenCalled();
    });

    test("does not use the own bot of a disabled channel", async () => {
      addChannel({ telegramBotToken: getEncryptor().encrypt(OTHER_BOT_TOKEN), chatId: "55" }, 0);
      await start();
      expect(env.telegram.calls.map(({ token }) => token)).not.toContain(OTHER_BOT_TOKEN);
    });

    test("buttons pressed while offline are dropped, and messages are answered as too old", async () => {
      onPoll = (call) => call === 1
        ? accepted([
          { update_id: 7, callback_query: { id: "x", data: "menu:version", from: { id: 55 }, message: { chat: { id: 55, type: "private" } } } },
          { update_id: 8, message: { text: "/version", date: 1, from: { id: 55 }, chat: { id: 55, type: "private" } } },
        ])
        : idle();
      await start();
      await vi.advanceTimersByTimeAsync(0);
      expect(env.telegram.of("answerCallbackQuery")).toEqual([]);
      expect(env.telegram.texts()).toEqual([expect.stringContaining("/version was sent while the bot was offline")]);
      expect(env.telegram.of("getUpdates")[1].body.offset).toBe(9);
    });

    const press = (update_id: number) =>
      ({ update_id, callback_query: { id: `p${update_id}`, data: "menu:version", from: { id: 55 }, message: { chat: { id: 55, type: "private" } } } });

    test("buttons are dropped until everything from while it was offline came in", async () => {
      const batch = (from: number, count: number) => Array.from({ length: count }, (_, i) => press(from + i));
      const answers = [batch(1, 100), batch(101, 3), batch(104, 1)];
      onPoll = (call) => answers[call - 1] ? accepted(answers[call - 1]) : idle();
      await start();
      await vi.advanceTimersByTimeAsync(0);
      expect(env.telegram.of("getUpdates").map(({ body }) => [body.offset, body.timeout]))
        .toEqual([[undefined, 0], [101, 0], [104, 30], [105, 30]]);
      expect(env.telegram.of("answerCallbackQuery").map(({ body }) => body.callback_query_id)).toEqual(["p104"]);
    });

    test("buttons pressed during a long outage are dropped, after a short one they work", async () => {
      let down = true;
      let id = 0;
      onPoll = (call) => {
        if (call === 1) return accepted([]);
        if (down) return reply(502, { ok: false, description: "Bad Gateway" });
        id += 1;
        return id === 1 ? accepted([press(1)]) : idle();
      };
      await start();
      await vi.advanceTimersByTimeAsync(1_000);
      down = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(env.telegram.of("answerCallbackQuery")).toHaveLength(1);

      stop();
      env.telegram.calls.length = 0;
      down = true;
      id = 0;
      await start();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      down = false;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(id).toBeGreaterThan(1);
      expect(env.telegram.of("answerCallbackQuery")).toEqual([]);
    });

    test("buttons pressed while Telegram asked to wait for long are dropped", async () => {
      onPoll = (call) => {
        if (call === 1) return accepted([]);
        if (call === 2) return reply(429, { ok: false, description: "Too Many Requests", parameters: { retry_after: 120 } });
        return call === 3 ? accepted([press(1)]) : idle();
      };
      await start();
      await vi.advanceTimersByTimeAsync(130_000);
      expect(polls()).toHaveLength(4);
      expect(env.telegram.of("answerCallbackQuery")).toEqual([]);
    });

    test("removes the menu that earlier versions showed to everybody", async () => {
      await start();
      await vi.advanceTimersByTimeAsync(0);
      expect(env.telegram.of("deleteMyCommands")).toEqual([{ token: BOT_TOKEN, method: "deleteMyCommands", body: {} }]);
      expect(env.telegram.of("setMyCommands")[0].body.scope).toEqual({ type: "chat", chat_id: "55" });
    });
  });

  test("a token rejected on start is reported once and never polled", async () => {
    env.telegram.validTokens.clear();
    await start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(polls()).toHaveLength(0);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]).toEqual([
      "Telegram rejected the bot token, polling stopped",
      expect.objectContaining({ bot: "ludash_test_bot", error: expect.stringContaining("Unauthorized") }),
    ]);
    expect(getMainBotStatus()).toBe("invalid-token");

    // Saving an unrelated change checks again, but does not repeat the log entry.
    await syncTelegram();
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  test("a token revoked while polling stops the polling", async () => {
    onPoll = unauthorized;
    await start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(polls()).toHaveLength(1);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(getMainBotStatus()).toBe("invalid-token");
  });

  test("saving a working token starts polling again", async () => {
    env.telegram.validTokens.delete(BOT_TOKEN);
    await start();
    expect(getMainBotStatus()).toBe("invalid-token");

    saveTelegramBotSettings({ botToken: OTHER_BOT_TOKEN });
    await syncTelegram();
    expect(polls()).toEqual([OTHER_BOT_TOKEN]);
    expect(getMainBotStatus()).toBe("ok");
  });

  test("connecting explains a rejected token and restarts polling once it works", async () => {
    env.telegram.validTokens.clear();
    await start();
    await expect(startConnect("chat", userId)).rejects.toThrow("Telegram rejected the bot token");

    env.telegram.validTokens.add(BOT_TOKEN);
    const link = await startConnect("chat", userId);
    expect(link.url).toContain("https://t.me/ludash_test_bot?start=");
    await vi.advanceTimersByTimeAsync(0);
    expect(polls()).toEqual([BOT_TOKEN]);
    expect(getMainBotStatus()).toBe("ok");
  });

  test("sending notices a rejected token too, when the bot is not polled", async () => {
    saveTelegramBotSettings({ commandsEnabled: false });
    const id = addChannel({ chatId: "55" });
    const unconnected = addChannel({});
    await start();
    expect((await testNotification(unconnected)).error).toContain("No Telegram chat is connected yet");

    env.telegram.validTokens.clear();
    expect((await testNotification(id)).error).toContain("Telegram rejected the bot token");
    expect(getMainBotStatus()).toBe("invalid-token");
    expect((await testNotification(unconnected)).error).toContain("Telegram rejected the bot token");

    env.telegram.validTokens.add(BOT_TOKEN);
    expect((await testNotification(id)).success).toBe(true);
    expect(getMainBotStatus()).toBe("ok");
  });

  test("learns the bot's name when it is not known", async () => {
    saveTelegramBotSettings({ username: null });
    await start();
    expect(getTelegramBotSettings().username).toBe("ludash_test_bot");
  });

  test("temporary failures back off, are logged once, and recover", async () => {
    onPoll = (call) => {
      if (call <= 3) throw new TypeError("fetch failed");
      return call === 4 ? accepted([]) : idle();
    };
    await start();
    await vi.advanceTimersByTimeAsync(0);
    expect(polls()).toHaveLength(1);
    expect(getMainBotStatus()).toBe("unreachable");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(polls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(polls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(polls()).toHaveLength(3);
    expect(errorLog).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(polls()).toHaveLength(5);
    expect(getMainBotStatus()).toBe("ok");
    expect(infoLog).toHaveBeenCalledWith("Telegram polling recovered", { bot: "ludash_test_bot" });
  });

  test("retry delays stop growing at five minutes", async () => {
    onPoll = () => reply(502, { ok: false, description: "Bad Gateway" });
    await start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const before = polls().length;
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(polls().length - before).toBe(6);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  test("a save retries a conflict at once", async () => {
    onPoll = (call) => call === 1
      ? reply(409, { ok: false, description: "Conflict: terminated by other getUpdates request" })
      : idle();
    await start();
    await vi.advanceTimersByTimeAsync(0);
    expect(getMainBotStatus()).toBe("conflict");

    await syncTelegram();
    await vi.advanceTimersByTimeAsync(0);
    expect(polls()).toHaveLength(2);
  });

  test("waits as long as Telegram asks, even when something is saved", async () => {
    onPoll = (call) => call === 1
      ? reply(429, { ok: false, description: "Too Many Requests", parameters: { retry_after: 60 } })
      : idle();
    await start();
    await vi.advanceTimersByTimeAsync(0);
    await syncTelegram();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(polls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(polls()).toHaveLength(2);
  });

  test("a stopped worker's last poll does not change the status", async () => {
    let failOldPoll: (response: Response) => void = () => {};
    onPoll = (call) => call === 1
      ? new Promise<Response>((resolve) => { failOldPoll = resolve; })
      : idle();
    await start();
    stop();
    await start();
    failOldPoll(reply(409, { ok: false, description: "Conflict" }));
    await vi.advanceTimersByTimeAsync(0);

    expect(polls()).toHaveLength(2);
    expect(getMainBotStatus()).toBe("ok");
    expect(errorLog).not.toHaveBeenCalled();
  });
});
