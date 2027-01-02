import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { initEncryptor } from "../../server/security";
import type { NotificationEventType } from "../../server/services/notifications/types";
import { wxpusherProvider as provider } from "../../server/services/notifications/wxpusher";
import { makeNotificationPayload } from "../helpers/notification-payload";

vi.mock("../../server/db", () => ({ getDb: () => { throw new Error("No database"); } }));

const config = { wxpusherSpt: "SPT_fixture" };
const accepted = { code: 1000, success: true, data: [{ code: 1000 }] };
const request = vi.fn<typeof fetch>();

function payload(...eventTypes: NotificationEventType[]) {
  const message = makeNotificationPayload({
    title: "private title",
    body: "private package details",
    channelName: "private channel",
  });
  message.event.eventTypes = eventTypes;
  message.event.unreachable = [{ systemId: 42, systemName: "private hostname" }];
  return message;
}

describe("WxPusher", () => {
  beforeEach(() => {
    initEncryptor(Buffer.alloc(32, 7).toString("base64"));
    vi.stubGlobal("fetch", request.mockReset());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("keeps the encrypted SPT on edit and sends only the selected event labels", async () => {
    const stored = provider.prepareConfigForStorage(config);
    expect(stored.wxpusherSpt).not.toBe(config.wxpusherSpt);
    const masked = provider.maskConfig(stored);
    expect(masked).toEqual({ wxpusherSpt: "(stored)" });
    const merged = provider.mergeConfig(stored, masked);
    expect(provider.validateConfig(merged)).toBeNull();
    expect(provider.prepareConfigForStorage(merged)).toEqual(stored);

    request.mockResolvedValue(Response.json(accepted));
    const result = await provider.send(payload("updates", "unreachable", "appUpdates", "rebootRequired"), merged);
    expect(result).toEqual({ success: true });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0];
    expect(url).toBe("https://wxpusher.zjiecode.com/api/send/message/simple-push");
    expect(options).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(String(options?.body))).toEqual({
      spt: config.wxpusherSpt,
      contentType: 1,
      content: "Linux Update Dashboard\nUpdates\nSystem(s) unreachable\nApplication update available\nSystem reboot required",
    });
  });

  test("supports a test with a new SPT without including the channel name", async () => {
    request.mockResolvedValue(Response.json(accepted));
    expect(await provider.send(payload(), { wxpusherSpt: " SPT_fixture " })).toEqual({ success: true });
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
      spt: config.wxpusherSpt,
      contentType: 1,
      content: "Linux Update Dashboard\nTest Notification",
    });
  });

  test("rejects unknown keys, invalid tokens, unresolved placeholders and unreadable secrets", async () => {
    expect(provider.validateConfig({ ...config, url: "https://example.invalid" })).toBeTruthy();
    const encrypted = provider.prepareConfigForStorage(config);
    initEncryptor(Buffer.alloc(32, 8).toString("base64"));
    for (const invalid of [{}, { wxpusherSpt: "(stored)" }, { wxpusherSpt: "SPT_a;SPT_b" }, encrypted]) {
      expect(provider.validateConfig(invalid)).toBeTruthy();
      expect((await provider.send(payload(), invalid)).success).toBe(false);
    }
    expect(request).not.toHaveBeenCalled();
  });

  test.each([
    { code: 1001, msg: config.wxpusherSpt },
    { ...accepted, success: false },
    { code: 1000 },
    { code: 1000, data: [] },
    { code: 1000, data: [{ code: 1000 }, { code: 1000 }] },
    { code: 1000, data: [{ code: 1001, status: config.wxpusherSpt }] },
    { code: 1000, data: [{ code: 1000, success: false }] },
  ])("requires API and recipient acceptance (case %#)", async (body) => {
    request.mockResolvedValue(Response.json(body));
    const result = await provider.send(payload("updates"), config);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(config.wxpusherSpt);
  });

  test("omits transport errors and raw response bodies from diagnostics", async () => {
    request
      .mockResolvedValueOnce(new Response(config.wxpusherSpt, { status: 429 }))
      .mockResolvedValueOnce(new Response(config.wxpusherSpt))
      .mockRejectedValueOnce(new Error(config.wxpusherSpt));
    for (let i = 0; i < 3; i++) {
      const result = await provider.send(payload("rebootRequired"), config);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).not.toContain(config.wxpusherSpt);
    }
  });
});
