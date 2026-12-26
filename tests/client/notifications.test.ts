import { describe, expect, test } from "vitest";
import { getNotificationsRefetchInterval, getTelegramIssue, readEmailAllowInsecureTls, readEmailTlsMode } from "../../client/lib/notifications";

describe("readEmailTlsMode", () => {
  test("prefers explicit smtpTlsMode", () => {
    expect(readEmailTlsMode({ smtpTlsMode: "tls", smtpSecure: "false" })).toBe("tls");
  });

  test("maps legacy smtpSecure false to plain", () => {
    expect(readEmailTlsMode({ smtpSecure: "false", smtpPort: "25" })).toBe("plain");
  });

  test("maps legacy smtpSecure true on port 465 to implicit tls", () => {
    expect(readEmailTlsMode({ smtpSecure: "true", smtpPort: "465" })).toBe("tls");
  });

  test("maps legacy smtpSecure true on port 587 to starttls", () => {
    expect(readEmailTlsMode({ smtpSecure: "true", smtpPort: "587" })).toBe("starttls");
  });
});

describe("readEmailAllowInsecureTls", () => {
  test("reads the stored string flag", () => {
    expect(readEmailAllowInsecureTls({ allowInsecureTls: "true" })).toBe(true);
    expect(readEmailAllowInsecureTls({ allowInsecureTls: "false" })).toBe(false);
  });
});

describe("getTelegramIssue", () => {
  const channel = (config: Record<string, unknown>, overrides = {}) => ({
    type: "telegram",
    enabled: true,
    config,
    ...overrides,
  });

  test("reports nothing for a linked, working channel", () => {
    expect(getTelegramIssue(channel({ chatId: "42", botStatus: "ok" }))).toBeNull();
    expect(getTelegramIssue(channel({ chatId: "42" }))).toBeNull();
  });

  test("puts bot problems before the missing chat link", () => {
    expect(getTelegramIssue(channel({ chatId: "42", botStatus: "disabled" }))).toBe("turnedOff");
    expect(getTelegramIssue(channel({ botStatus: "not-configured" }))).toBe("missingToken");
    expect(getTelegramIssue(channel({ botStatus: "invalid-token" }))).toBe("invalidToken");
    expect(getTelegramIssue(channel({ telegramBotToken: "(stored)", botStatus: "invalid-token" }))).toBe("invalidOwnToken");
    expect(getTelegramIssue(channel({ botStatus: "conflict" }))).toBe("conflict");
    expect(getTelegramIssue(channel({ botStatus: "unreachable" }))).toBe("unreachable");
    expect(getTelegramIssue(channel({ botStatus: "ok" }))).toBe("notLinked");
  });

  test("ignores disabled and other channels", () => {
    expect(getTelegramIssue(channel({}, { enabled: false }))).toBeNull();
    expect(getTelegramIssue(channel({}, { type: "email" }))).toBeNull();
  });
});

describe("getNotificationsRefetchInterval", () => {
  const healthy = {
    type: "telegram",
    enabled: true,
    config: { chatId: "42", botStatus: "ok" },
  };
  const broken = { ...healthy, config: { ...healthy.config, botStatus: "invalid-token" } };

  test("keeps refreshing a healthy Telegram channel so later failures show up", () => {
    expect(getNotificationsRefetchInterval([healthy])).toBe(30_000);
  });

  test("refreshes faster while a Telegram channel needs fixing", () => {
    expect(getNotificationsRefetchInterval([healthy, broken])).toBe(10_000);
  });

  test("does not refresh without an enabled Telegram channel", () => {
    expect(getNotificationsRefetchInterval(undefined)).toBe(false);
    expect(getNotificationsRefetchInterval([
      { ...broken, enabled: false },
      { type: "email", enabled: true, config: {} },
    ])).toBe(false);
  });
});
