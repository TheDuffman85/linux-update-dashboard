import type { NotificationPayload, NotificationResult } from "./types";
import { getEncryptor } from "../../security";
import { createFlatProvider } from "./flat-provider";
import { resolveNotificationLinkLabel, resolveNotificationLinkUrl } from "./link-target";

const VALID_PRIORITY_OVERRIDES = ["auto", "min", "low", "default", "high", "urgent"] as const;
const ALLOWED_CONFIG_KEYS = new Set([
  "ntfyUrl",
  "ntfyTopic",
  "ntfyToken",
  "ntfyPriorityOverride",
]);

function validateUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "URL must use http or https";
    }
    return null;
  } catch {
    return "Invalid URL format";
  }
}

function resolvePriority(
  payloadPriority: NotificationPayload["priority"],
  override: string | undefined,
): string {
  if (override && override !== "auto") {
    return override;
  }

  return payloadPriority || "default";
}

function sanitizeHeaderText(value: string): string {
  return value
    .replaceAll("⏸️ ", "")
    .replaceAll("⚠️ ", "")
    .replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ")
    .trim();
}

/**
 * HTTP headers only carry ASCII reliably, so ntfy decodes other text from
 * RFC 2047 (any header since ntfy 2.6.2, the title since 2.4.0).
 */
function encodeHeaderValue(value: string): string {
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Commas and semicolons separate the parts of an action, so a label cannot contain them. */
export function sanitizeNtfyActionLabel(value: string): string {
  return sanitizeHeaderText(value.replace(/[,;]/g, " ")) || "Open";
}

/**
 * Only the label is encoded. A server too old to decode it then shows the
 * encoded label, but could not parse an encoded action and would reject the message.
 */
export function buildNtfyActionHeader(payload: NotificationPayload): string {
  const label = sanitizeNtfyActionLabel(resolveNotificationLinkLabel(payload));
  return `view, ${encodeHeaderValue(label)}, ${resolveNotificationLinkUrl(payload)}`;
}

export const ntfyProvider = createFlatProvider({
  name: "ntfy",
  allowedKeys: [
    "ntfyUrl",
    "ntfyTopic",
    "ntfyToken",
    "ntfyPriorityOverride",
  ],
  sensitiveKeys: ["ntfyToken"],

  validateConfig(config) {
    for (const key of Object.keys(config)) {
      if (!ALLOWED_CONFIG_KEYS.has(key)) {
        return `Unsupported ntfy config key: ${key}`;
      }
    }

    if (!config.ntfyUrl) return "ntfy URL is required";
    if (!config.ntfyTopic) return "ntfy topic is required";

    const urlError = validateUrl(config.ntfyUrl);
    if (urlError) return urlError;

    // Validate topic contains only safe characters
    if (!/^[a-zA-Z0-9_-]+$/.test(config.ntfyTopic)) {
      return "ntfy topic must only contain letters, numbers, hyphens, and underscores";
    }

    const priorityOverride = config.ntfyPriorityOverride || "auto";
    if (!VALID_PRIORITY_OVERRIDES.includes(priorityOverride as (typeof VALID_PRIORITY_OVERRIDES)[number])) {
      return `ntfy priority override must be one of: ${VALID_PRIORITY_OVERRIDES.join(", ")}`;
    }

    return null;
  },

  async send(payload: NotificationPayload, config: Record<string, string>): Promise<NotificationResult> {

    const baseUrl = config.ntfyUrl.replace(/\/+$/, "");
    const url = `${baseUrl}/${encodeURIComponent(config.ntfyTopic)}`;

    const headers: Record<string, string> = {
      "Title": encodeHeaderValue(sanitizeHeaderText(payload.title)),
      "Priority": resolvePriority(payload.priority, config.ntfyPriorityOverride),
      "Click": resolveNotificationLinkUrl(payload),
      "Actions": buildNtfyActionHeader(payload),
    };

    if (payload.tags?.length) {
      headers["Tags"] = payload.tags.join(",");
    }

    if (config.ntfyToken) {
      try {
        const token = getEncryptor().decrypt(config.ntfyToken);
        headers["Authorization"] = `Bearer ${token}`;
      } catch {
        headers["Authorization"] = `Bearer ${config.ntfyToken}`;
      }
    }

    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers,
      body: payload.body,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { success: false, error: `ntfy returned ${res.status}: ${text}` };
    }

    return { success: true };
  },
});
