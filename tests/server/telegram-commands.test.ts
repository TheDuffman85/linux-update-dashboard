import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { getDb } from "../../server/db";
import { telegramLinks, userPreferences, users } from "../../server/db/schema";
import { __testing, resetForNewBot, stop } from "../../server/services/telegram/bot";
import { getTelegramRequestAccess, setTelegramRequestHandler } from "../../server/services/telegram/gateway";
import { updateTelegramLink } from "../../server/services/telegram/links";
import { saveTelegramBotSettings } from "../../server/services/telegram/settings";
import { addLink, addUser, BOT_TOKEN, messageFrom, pressFrom, setUpTelegram, settle, telegramReply } from "../helpers/telegram";

const ALICE = "55";

interface FakeSystem {
  id: number;
  name: string;
  updateCount: number;
  [key: string]: unknown;
}

describe("telegram bot commands", () => {
  let env: ReturnType<typeof setUpTelegram>;
  let userId: number;
  let linkId: number;
  let systems: FakeSystem[];
  let updates: Array<Record<string, unknown>>;
  /** What the bot asked the dashboard to do, e.g. "POST /api/systems/1/check". */
  let actions: string[];
  let jobResult: (path: string) => Record<string, unknown>;
  let respond: ((path: string, method: string) => Response | undefined) | undefined;

  const send = (text: string, extra?: Record<string, unknown>) =>
    __testing.processUpdate(BOT_TOKEN, messageFrom(ALICE, text, extra)).then(settle);
  const press = (data: string) => __testing.processUpdate(BOT_TOKEN, pressFrom(ALICE, data)).then(settle);
  const texts = () => env.telegram.texts(ALICE);
  const buttons = () => env.telegram.buttons();
  const buttonData = () => Object.values(buttons());

  beforeEach(() => {
    env = setUpTelegram();
    userId = addUser("alice");
    linkId = addLink(userId, ALICE);
    saveTelegramBotSettings({ botToken: BOT_TOKEN, commandsEnabled: true, upgradesEnabled: true });
    systems = [
      { id: 1, name: "alpha", updateCount: 2, isReachable: 1, supportsFullUpgrade: true },
      { id: 2, name: "beta", updateCount: 0, isReachable: 1, supportsFullUpgrade: true },
    ];
    updates = [];
    actions = [];
    jobResult = () => ({ status: "success", updateCount: 2 });
    respond = undefined;
    setTelegramRequestHandler((request, requestEnv) => {
      expect(getTelegramRequestAccess(requestEnv)?.userId).toBe(userId);
      const { pathname } = new URL(request.url);
      const custom = respond?.(pathname, request.method);
      if (custom) return custom;
      if (request.method === "POST") {
        actions.push(pathname);
        return telegramReply(200, { status: "started", jobId: encodeURIComponent(pathname) });
      }
      if (pathname === "/api/systems") return telegramReply(200, { systems });
      if (pathname.startsWith("/api/jobs/")) {
        const result = jobResult(decodeURIComponent(pathname.slice("/api/jobs/".length)));
        return telegramReply(200, { status: result.status === "failed" ? "failed" : "done", result });
      }
      return telegramReply(200, { updates });
    });
  });

  afterEach(() => env.tearDown());

  describe("checking and reading", () => {
    test("checks one system and reports the result", async () => {
      await send("/refresh 1");
      expect(actions).toEqual(["/api/systems/1/check"]);
      expect(texts()).toEqual(["Checking alpha (#1)…", "alpha (#1): 2 updates"]);
    });

    test("accepts the name of a system", async () => {
      await send("/refresh BETA");
      expect(actions).toEqual(["/api/systems/2/check"]);
    });

    test("checks every system, whether or not it has updates", async () => {
      jobResult = (path) => ({ status: "success", updateCount: path.includes("/1/") ? 3 : 0 });
      await press("menu:runall:check");
      expect(actions).toEqual(["/api/systems/1/check", "/api/systems/2/check"]);
      expect(texts()[1]).toBe(
        "Finished. Successful: 2, with warnings: 0, failed: 0\n- alpha (#1): 3 updates\n- beta (#2): 0 updates",
      );
    });

    test("keeps error output of failed checks out of the chat", async () => {
      jobResult = () => ({ status: "failed", error: "backend exploded password=secret" });
      await send("/refresh 1");
      await send("/refresh all");
      expect(texts().join("\n")).toContain("alpha (#1): check failed");
      expect(texts().join("\n")).toContain("- alpha (#1): failed");
      expect(texts().join("\n")).not.toMatch(/exploded|secret/);

      respond = (_path, method) => method === "POST" ? telegramReply(500, { error: "backend secret" }) : undefined;
      await send("/refresh 1");
      expect(texts().at(-1)).toContain("check failed");
      expect(texts().at(-1)).not.toContain("secret");
    });

    test("shows the status as HTML, in the order of the dashboard", async () => {
      systems = [
        { id: 1, name: "alpha & beta", updateCount: 3, securityCount: 2, keptBackCount: 1, isReachable: 1 },
        { id: 2, name: "gamma <prod>", updateCount: 0, isReachable: 0 },
        { id: 3, name: "down", updateCount: 0, isReachable: -1 },
      ];
      await send("/status");
      const { text, parse_mode } = env.telegram.lastMessage()!;
      expect(parse_mode).toBe("HTML");
      expect(text).toBe([
        "⚠️ 3 updates (2 security, 1 kept back), affected systems: 1",
        "",
        "<code>#1</code> 🟢 <b>alpha &amp; beta</b>: 3 updates (2 security, 1 kept back)",
        "<code>#2</code> 🟠 <b>gamma &lt;prod&gt;</b>: 0 updates",
        "<code>#3</code> 🔴 <b>down</b>: 0 updates",
      ].join("\n"));
    });

    test("limits a long status and says how many systems are left out", async () => {
      systems = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, name: `s${i + 1}`, updateCount: 1 }));
      await send("/status");
      expect(texts()[0]).toContain("… and 15 more");
    });

    test("lists the updates of a system", async () => {
      updates = [
        { packageName: "bash", currentVersion: "5.2.15", newVersion: "5.2.21", isKeptBack: 1 },
        { packageName: "web", currentVersion: "sha256:a", newVersion: "sha256:b", currentVersionLabel: "26.1", newVersionLabel: "26.2" },
      ];
      await send("/packages 1");
      expect(texts()[0]).toBe("alpha (#1): 2 updates\n- bash: 5.2.15 -> 5.2.21 (kept back)\n- web: 26.1 -> 26.2");
      await press("menu:run:pkglist:1:0");
      expect(buttons()).toEqual({ Back: "menu:list:pkglist:0", Menu: "menu:root" });
    });

    test("shows the version and explains missing arguments and unknown systems", async () => {
      await send("/version");
      expect(texts()[0]).toMatch(/^Linux Update Dashboard .+ \(.+\)$/);
      await send("/packages");
      expect(texts()[1]).toBe("Usage: /packages <id>");
      await send("/refresh 99");
      expect(texts()[2]).toBe("System not found. /status lists the IDs.");
    });
  });

  describe("installing updates", () => {
    const confirm = async () => press(buttons().Confirm);

    test("asks before updating one package, and runs it only once", async () => {
      await send("/upgradepkg 1 bash");
      expect(actions).toEqual([]);
      expect(texts()[0]).toBe("Update bash on alpha (#1)?");
      const { Confirm } = buttons();
      await Promise.all([press(Confirm), press(Confirm)]);
      expect(actions).toEqual(["/api/systems/1/upgrade/bash"]);
      expect(texts().slice(1)).toEqual(["Installing updates: alpha (#1), bash…", "✅ alpha (#1), bash: updates installed"]);
    });

    test("cancelling and old questions run nothing", async () => {
      await send("/upgrade 1");
      const { Cancel, Confirm } = buttons();
      await press(Cancel);
      expect(texts().at(-1)).toBe("Cancelled.");
      await press(Confirm);
      expect(actions).toEqual([]);
      expect(env.telegram.of("answerCallbackQuery").at(-1)!.body.text).toContain("expired");

      await send("/upgrade 1");
      vi.useFakeTimers({ now: Date.now() + 5 * 60_000, toFake: ["Date"] });
      await confirm();
      expect(actions).toEqual([]);
    });

    test("nobody else can confirm someone's question", async () => {
      addLink(userId, "66");
      await send("/upgrade 1");
      await __testing.processUpdate(BOT_TOKEN, pressFrom("66", buttons().Confirm));
      expect(actions).toEqual([]);
    });

    test("one question covers all systems that take part", async () => {
      systems = [
        { id: 1, name: "alpha", updateCount: 2, supportsFullUpgrade: true },
        { id: 2, name: "beta", updateCount: 0, supportsFullUpgrade: true },
        { id: 3, name: "gamma", updateCount: 1, supportsFullUpgrade: true, excludeFromUpgradeAll: 1 },
        { id: 4, name: "delta", updateCount: 3, supportsFullUpgrade: false },
        { id: 5, name: "locked", updateCount: 3, supportsFullUpgrade: true, readOnly: 1 },
      ];
      jobResult = (path) => ({ status: path.includes("/4/") ? "warning" : "success" });
      await send("/upgrade all");
      expect(texts()[0]).toBe("Install all updates? Systems: 2\n- alpha (#1)\n- delta (#4)");
      await confirm();
      expect(actions).toEqual(["/api/systems/1/upgrade", "/api/systems/4/upgrade"]);
      expect(texts().at(-1)).toBe(
        "Finished. Successful: 1, with warnings: 1, failed: 0\n- alpha (#1): done\n- delta (#4): done with warnings",
      );

      actions.length = 0;
      await send("/fullupgrade all");
      expect(texts().at(-1)).toContain("Systems: 1\n- alpha (#1)");
      await confirm();
      expect(actions).toEqual(["/api/systems/1/full-upgrade"]);
    });

    test("systems are checked again when the answer comes", async () => {
      systems[1].updateCount = 1;
      await send("/upgrade all");
      systems[1].excludeFromUpgradeAll = 1;
      await confirm();
      expect(actions).toEqual(["/api/systems/1/upgrade"]);

      actions.length = 0;
      await send("/upgrade 1");
      updateTelegramLink(linkId, { systemIds: [2] });
      await confirm();
      expect(actions).toEqual([]);
      expect(texts().at(-1)).toContain("System not found");
    });

    test("mentions what an upgrade does beyond the usual", async () => {
      Object.assign(systems[0], {
        detectedPkgManagers: ["apt"],
        pkgManagerConfigs: { apt: { defaultUpgradeMode: "full-upgrade" } },
      });
      await send("/upgrade 1");
      expect(texts()[0]).toBe("Install all updates on alpha (#1)?\nAPT upgrade uses full-upgrade on this system.");

      Object.assign(systems[0], {
        detectedPkgManagers: ["pkg"],
        pkgManagerConfigs: { pkg: { allowPfSenseFirmwareUpgrade: true } },
      });
      await send("/upgrade 1");
      expect(texts()[1]).toContain("The firewall may reboot and interrupt network access.");
    });

    test("refuses what a system does not support", async () => {
      systems[0].supportsFullUpgrade = false;
      systems[1].readOnly = 1;
      await send("/fullupgrade 1");
      expect(texts().at(-1)).toBe("alpha (#1) does not support a full upgrade.");
      await send("/upgrade 2");
      expect(texts().at(-1)).toContain("beta (#2) is read-only");
    });
  });

  describe("menu", () => {
    test("leads to a package and back to the same page", async () => {
      systems = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, name: `sys-${i + 1}`, updateCount: 1 }));
      updates = [{ packageName: "bash" }];
      await send("/menu");
      expect(buttons()["Update a package"]).toBe("menu:list:pkgsys:0");
      await press("menu:list:pkgsys:0");
      expect(buttons()).toMatchObject({ "1/2": "menu:noop", Next: "menu:list:pkgsys:1" });
      await press("menu:list:pkgsys:1");
      expect(buttons()).toEqual({
        "#9 sys-9": "menu:run:pkgsys:9:1",
        Previous: "menu:list:pkgsys:0",
        "2/2": "menu:noop",
        Back: "menu:root",
      });
      await press("menu:run:pkgsys:9:1");
      expect(buttons()).toEqual({ bash: "menu:pkg:9:1:bash", Back: "menu:list:pkgsys:1" });
      await press("menu:pkg:9:1:bash");
      expect(texts().at(-1)).toBe("Update bash on sys-9 (#9)?");
    });

    test("package names too long for a button still work", async () => {
      const packageName = `docker.io/library/${"very-long-name".repeat(5)}`;
      updates = [{ packageName }];
      await press("menu:run:pkgsys:1:0");
      const data = buttons()[packageName];
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      await press(data);
      expect(texts().at(-1)).toBe(`Update ${packageName} on alpha (#1)?`);
    });

    test("lists only the systems an action works for", async () => {
      systems.push({ id: 3, name: "snap", updateCount: 2, supportsFullUpgrade: false });
      await press("menu:list:upgrade:0");
      expect(buttonData()).toEqual(["menu:runall:upgrade", "menu:run:upgrade:1:0", "menu:run:upgrade:3:0", "menu:root"]);
      await press("menu:list:fullupgrade:0");
      expect(buttonData()).toEqual(["menu:runall:fullupgrade", "menu:run:fullupgrade:1:0", "menu:root"]);
      await press("menu:list:pkglist:0");
      expect(buttonData()).toEqual(["menu:run:pkglist:1:0", "menu:run:pkglist:3:0", "menu:root"]);
      await press("menu:list:check:0");
      expect(buttonData()).toHaveLength(5);
    });
  });

  describe("what a connection may do", () => {
    const upgradeButtons = ["Install updates", "Full upgrade", "Update a package"];

    test.each([
      ["the user did not allow it", () => updateTelegramLink(linkId, { allowUpgrades: false })],
      ["the administrator turned it off", () => saveTelegramBotSettings({ upgradesEnabled: false })],
    ])("no updates are installed when %s", async (_reason, change) => {
      change();
      await send("/menu");
      for (const name of upgradeButtons) expect(buttons()).not.toHaveProperty(name);
      await send("/help");
      expect(texts().at(-1)).not.toContain("/upgrade");
      expect(texts().at(-1)).toContain("/refresh");
      for (const command of ["/upgrade 1", "/upgrade all", "/fullupgrade 1", "/upgradepkg 1 bash"]) {
        await send(command);
        expect(texts().at(-1)).toContain("This connection cannot do that.");
      }
      for (const data of ["menu:runall:upgrade", "menu:run:fullupgrade:1:0", "menu:pkg:1:0:bash", "menu:list:pkgsys:0"]) {
        await press(data);
        expect(texts().at(-1)).toContain("This connection cannot do that.");
      }
      expect(actions).toEqual([]);
    });

    test("read-only users can look but not check", async () => {
      getDb().update(users).set({ role: "read-only", isAdmin: 0 }).where(eq(users.id, userId)).run();
      await send("/menu");
      expect(Object.keys(buttons())).toEqual(["Status", "Show packages", "Version"]);
      await send("/refresh 1");
      expect(texts().at(-1)).toContain("This connection cannot do that.");
      await send("/status");
      expect(texts().at(-1)).toContain("alpha");
    });

    test("a question asked before the permission was taken away runs nothing", async () => {
      await send("/upgrade 1");
      updateTelegramLink(linkId, { allowUpgrades: false });
      await press(buttons().Confirm);
      expect(actions).toEqual([]);
      expect(texts().at(-1)).toContain("This connection cannot do that.");
    });

    test("only sees the systems it is limited to", async () => {
      updateTelegramLink(linkId, { systemIds: [2] });
      await send("/status");
      expect(texts()[0]).toContain("beta");
      expect(texts()[0]).not.toContain("alpha");
      await send("/packages 1");
      expect(texts()[1]).toContain("System not found");
      await send("/refresh all");
      expect(actions).toEqual(["/api/systems/2/check"]);
    });

    test("results stay unsent when access ended in the meantime", async () => {
      respond = (path) => {
        if (path.startsWith("/api/jobs/")) getDb().delete(telegramLinks).run();
        return undefined;
      };
      await send("/refresh 1");
      expect(texts()).toEqual(["Checking alpha (#1)…"]);
    });

    test("results of a system stay unsent when it was taken from the connection", async () => {
      respond = (path) => {
        if (path.startsWith("/api/jobs/")) updateTelegramLink(linkId, { systemIds: [2] });
        return undefined;
      };
      await send("/refresh 1");
      expect(texts()).toEqual(["Checking alpha (#1)…"]);

      updateTelegramLink(linkId, { systemIds: null });
      await send("/refresh all");
      expect(texts().at(-1)).toContain("beta");
      expect(texts().at(-1)).not.toContain("alpha");
    });

    test("a question from before a restore runs nothing afterwards", async () => {
      await send("/upgrade 1");
      const { Confirm } = buttons();
      stop();
      await press(Confirm);
      expect(actions).toEqual([]);
    });

    test("nothing that was going on continues with another bot", async () => {
      await send("/upgrade 1");
      const { Confirm } = buttons();
      respond = (path) => {
        if (path.startsWith("/api/jobs/")) resetForNewBot();
        return undefined;
      };
      await send("/refresh 1");
      expect(texts().at(-1)).toBe("Checking alpha (#1)…");
      actions.length = 0;
      await press(Confirm);
      expect(actions).toEqual([]);
    });

    test("a command that waits during a restore is not run afterwards", async () => {
      respond = (path) => {
        if (path === "/api/systems") stop();
        return undefined;
      };
      const first = send("/upgrade 1");
      const second = send("/refresh 1");
      await Promise.all([first, second]);
      expect(actions).toEqual([]);
      expect(texts()).toEqual([]);
    });

    test.each([
      ["commands are off", "Commands are turned off", () => saveTelegramBotSettings({ commandsEnabled: false })],
      ["nothing is connected", "is not connected", () => getDb().delete(telegramLinks).run()],
      ["the user is disabled", "is disabled", () => getDb().update(users).set({ disabled: 1 }).run()],
      ["the user was away too long", "is paused", () => {
        saveTelegramBotSettings({ accessDays: 7 });
        getDb().update(telegramLinks).set({ lastActiveAt: "2020-01-01 00:00:00" }).run();
      }],
      ["the last use is unreadable", "is paused", () => {
        saveTelegramBotSettings({ accessDays: 7 });
        getDb().update(telegramLinks).set({ lastActiveAt: "?" }).run();
      }],
    ])("says why nothing works when %s", async (_reason, text, change) => {
      change();
      await send("/status");
      await press("menu:runall:check");
      expect(texts()).toHaveLength(2);
      expect(texts()[0]).toContain(text);
      expect(actions).toEqual([]);
    });

    test("disconnects itself after a question", async () => {
      await send("/disconnect");
      await press(buttons().Confirm);
      expect(getDb().select().from(telegramLinks).all()).toEqual([]);
      expect(texts().at(-1)).toContain("no longer connected");
    });
  });

  describe("receiving messages", () => {
    test("ignores groups, bots, other people's chats, and plain text", async () => {
      await send("/status", { chat: { id: 55, type: "group" } });
      await send("/status", { from: { id: 55, is_bot: true } });
      await send("/status", { chat: { id: 66, type: "private" } });
      await send("hello");
      expect(env.telegram.calls).toEqual([]);
    });

    test("does not run commands from while it was offline", async () => {
      const now = Math.floor(Date.now() / 1000);
      await send("/refresh all", { date: now - 120 });
      expect(actions).toEqual([]);
      expect(texts()[0]).toContain("/refresh was sent while the bot was offline");
      await send("/refresh 1", { date: now - 5 });
      expect(actions).toEqual(["/api/systems/1/check"]);
    });

    test("measures the age of a command with Telegram's clock", async () => {
      // This server's clock is an hour ahead.
      const telegramTime = new Date(Date.now() - 60 * 60_000);
      env.telegram.on.sendMessage = () =>
        new Response(JSON.stringify({ ok: true, result: true }), { headers: { date: telegramTime.toUTCString() } });
      await send("/version");
      await send("/version", { date: Math.floor(telegramTime.getTime() / 1000) });
      expect(texts()[1]).not.toContain("offline");
    });

    test("stops answering someone who writes too much, without stopping others", async () => {
      addLink(userId, "66");
      for (let i = 0; i < 40; i += 1) await __testing.processUpdate(BOT_TOKEN, messageFrom(ALICE, "/version"));
      expect(texts()).toHaveLength(31);
      expect(texts().at(-1)).toContain("Too many messages");
      await __testing.processUpdate(BOT_TOKEN, messageFrom("66", "/version"));
      expect(env.telegram.texts("66")).toHaveLength(1);
    });

    test("handles one person's messages in order while others go ahead", async () => {
      addLink(userId, "66");
      let release = () => {};
      env.telegram.on.sendMessage = ({ body }) =>
        body.chat_id === ALICE && env.telegram.texts(ALICE).length === 1
          ? new Promise((resolve) => { release = () => resolve(telegramReply(200, { ok: true })); })
          : telegramReply(200, { ok: true });
      const first = __testing.processUpdate(BOT_TOKEN, messageFrom(ALICE, "/version"));
      const second = __testing.processUpdate(BOT_TOKEN, messageFrom(ALICE, "/help"));
      await __testing.processUpdate(BOT_TOKEN, messageFrom("66", "/version"));
      expect(texts()).toHaveLength(1);
      expect(env.telegram.texts("66")).toHaveLength(1);
      release();
      await Promise.all([first, second]);
      expect(texts()).toHaveLength(2);
    });

    test("writes in the user's language, then in that of their Telegram app", async () => {
      systems = [];
      const inFrench = { from: { id: 55, language_code: "fr-CA" } };
      await send("/status", inFrench);
      expect(texts()[0]).toBe("Aucun système disponible.");
      getDb().insert(userPreferences).values({ userId, key: "language", value: "de" }).run();
      await send("/status", inFrench);
      expect(texts()[1]).toBe("Keine Systeme verfügbar.");
      await send("/status", { from: { id: 55, language_code: "xx" } });
      expect(texts()[2]).toBe("Keine Systeme verfügbar.");
    });

    test("the command menu of a chat shows what it may do", async () => {
      updateTelegramLink(linkId, { allowUpgrades: false });
      await send("/version");
      const { commands, scope } = env.telegram.of("setMyCommands").at(-1)!.body;
      expect(scope).toEqual({ type: "chat", chat_id: ALICE });
      expect(commands.map(({ command }: { command: string }) => command))
        .toEqual(["menu", "status", "packages", "refresh", "version", "help", "disconnect"]);
      await send("/version");
      expect(env.telegram.of("setMyCommands")).toHaveLength(1);
    });
  });
});
