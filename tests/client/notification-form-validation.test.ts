import { describe, expect, test } from "vitest";
import { validateNotificationFormAction } from "../../client/lib/notification-form-validation";

describe("validateNotificationFormAction", () => {
  test("requires notification names to be non-empty", () => {
    expect(
      validateNotificationFormAction(
        "email",
        {
          smtpHost: "smtp.example.com",
          smtpFrom: "bot@example.com",
          emailTo: "ops@example.com",
        },
        { name: "   " },
      ),
    ).toBe("Name is required");
  });

  test("mqtt needs a topic", () => {
    const check = (config: object) => validateNotificationFormAction("mqtt", { ...config });
    expect(check({ topic: "   " })).toBe("MQTT topic is required");
    expect(check({ topic: "ludash/#" })).toBe("MQTT topic must not contain MQTT wildcards");
    expect(check({ topic: "ludash/events" })).toBeNull();
  });

  test("validates email inputs", () => {
    expect(
      validateNotificationFormAction("email", {
        smtpHost: "smtp.example.com",
        smtpPort: "587",
        smtpFrom: "bad-address",
        emailTo: "ops@example.com",
      }),
    ).toBe("Invalid sender email address");
  });

  test("validates gotify urls", () => {
    expect(
      validateNotificationFormAction("gotify", {
        gotifyUrl: "ftp://example.com",
        gotifyToken: "secret",
      }),
    ).toBe("Gotify URL must use http or https");
  });

  test("validates webhook timeout bounds", () => {
    expect(
      validateNotificationFormAction("webhook", {
        url: "https://hooks.example.com/notify",
        timeoutMs: 500,
        retryAttempts: 1,
        retryDelayMs: 1000,
      }),
    ).toBe("Timeout must be between 1000 and 30000");
  });

  test("allows stored gotify tokens when editing", () => {
    expect(
      validateNotificationFormAction("gotify", {
        gotifyUrl: "https://gotify.example.com",
        gotifyToken: "(stored)",
      }),
    ).toBeNull();
  });

  test("allows stored webhook bearer tokens when editing", () => {
    expect(
      validateNotificationFormAction("webhook", {
        url: "https://hooks.example.com/notify",
        timeoutMs: 10000,
        retryAttempts: 1,
        retryDelayMs: 1000,
        auth: { mode: "bearer", token: "(stored)" },
      }),
    ).toBeNull();
  });

  test("returns null for valid webhook settings", () => {
    expect(
      validateNotificationFormAction("webhook", {
        url: "https://hooks.example.com/notify",
        timeoutMs: 10000,
        retryAttempts: 1,
        retryDelayMs: 1000,
        auth: { mode: "none" },
      }),
    ).toBeNull();
  });
});
