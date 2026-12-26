import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { resolve } from "path";
import { fileURLToPath } from "url";
import { logger } from "../../logger";
import { getAppLogoJpeg } from "../branding-service";
import { callTelegram } from "./api";

const FILENAME = "telegram-bot-avatar.jpg";
const DEFAULT_VERSION = "default";

// Bot token -> version of the profile photo last uploaded for that bot.
const syncedVersions = new Map<string, string>();
let defaultPhotoPath: string | null | undefined;

function findDefaultPhoto(): string | null {
  if (defaultPhotoPath === undefined) {
    const candidates = [
      fileURLToPath(new URL(`../../assets/${FILENAME}`, import.meta.url)),
      fileURLToPath(new URL(`../../../../server/assets/${FILENAME}`, import.meta.url)),
      resolve(process.cwd(), "server/assets", FILENAME),
      resolve(process.cwd(), "dist/server/assets", FILENAME),
    ];
    defaultPhotoPath = candidates.find((path) => existsSync(path)) ?? null;
  }
  return defaultPhotoPath;
}

/** The branding logo's JPEG rendition, or the bundled default photo. */
async function resolvePhoto(): Promise<{ data: Buffer; version: string } | null> {
  const branded = getAppLogoJpeg();
  if (branded) return branded;
  const path = findDefaultPhoto();
  if (!path) {
    logger.warn("Telegram bot profile photo asset not found", { file: FILENAME });
    return null;
  }
  return { data: await readFile(path), version: DEFAULT_VERSION };
}

/** Gives the bot the dashboard's logo as its photo. The bot works without, so failing is no error. */
export async function syncBotProfilePhoto(botToken: string): Promise<void> {
  try {
    const photo = await resolvePhoto();
    if (!photo || syncedVersions.get(botToken) === photo.version) return;
    const form = new FormData();
    form.set("photo", JSON.stringify({ type: "static", photo: "attach://avatar" }));
    form.set("avatar", new File([new Uint8Array(photo.data)], FILENAME, { type: "image/jpeg" }));
    await callTelegram(botToken, "setMyProfilePhoto", form);
    syncedVersions.set(botToken, photo.version);
  } catch (error) {
    logger.warn("Telegram bot profile photo sync failed", { error: String(error) });
  }
}

export function resetProfilePhotoState(): void {
  syncedVersions.clear();
  defaultPhotoPath = undefined;
}
