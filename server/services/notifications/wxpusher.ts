import { getEncryptor, looksLikeEncryptedValue } from "../../security";
import { getServerTranslator } from "../i18n";
import { createFlatProvider } from "./flat-provider";
import type { NotificationEventType } from "./types";

const INVALID_TOKEN = "Enter one WxPusher SPT starting with SPT_";

function readToken(value?: string): string | null {
  if (!value) return null;
  try {
    const token = (looksLikeEncryptedValue(value) ? getEncryptor().decrypt(value) : value).trim();
    return /^SPT_[A-Za-z0-9_-]+$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

// Use only built-in labels. Titles and bodies can contain private system details.
function formatContent(events: NotificationEventType[]): string {
  const t = getServerTranslator();
  const labels: string[] = [];
  if (events.includes("updates")) labels.push(t("pages.notifications.event.updates"));
  if (events.includes("unreachable")) labels.push(t("server.notifications.title.unreachable"));
  if (events.includes("appUpdates")) labels.push(t("server.notifications.title.appUpdate"));
  if (events.includes("rebootRequired")) labels.push(t("server.notifications.title.rebootRequired"));
  if (!events.length) labels.push(t("server.notifications.test.title"));
  return ["Linux Update Dashboard", ...labels].join("\n");
}

function accepted(result: unknown): boolean {
  return !!result && typeof result === "object" &&
    "code" in result && result.code === 1000 &&
    (!("success" in result) || result.success === true);
}

export const wxpusherProvider = createFlatProvider({
  name: "wxpusher",
  allowedKeys: ["wxpusherSpt"],
  sensitiveKeys: ["wxpusherSpt"],

  validateConfig(config) {
    return readToken(config.wxpusherSpt) ? null : INVALID_TOKEN;
  },

  async send(payload, config) {
    const spt = readToken(config.wxpusherSpt);
    if (!spt) return { success: false, error: INVALID_TOKEN };

    try {
      const response = await fetch("https://wxpusher.zjiecode.com/api/send/message/simple-push", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spt, contentType: 1, content: formatContent(payload.event.eventTypes) }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { success: false, statusCode: response.status, error: `WxPusher returned HTTP ${response.status}` };
      }

      const result = await response.json();
      if (!accepted(result) || !Array.isArray(result.data) || result.data.length !== 1 || !accepted(result.data[0])) {
        return { success: false, error: "WxPusher did not confirm acceptance for this recipient" };
      }
      return { success: true };
    } catch {
      // Transport errors and response bodies may contain the token.
      return { success: false, error: "WxPusher request failed or returned an invalid response" };
    }
  },
});
