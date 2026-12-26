import { eq } from "drizzle-orm";
import { getDb } from "../../db";
import { notifications } from "../../db/schema";
import { logger } from "../../logger";
import { getAppName } from "../branding-service";
import { createTranslator, type Translator } from "../i18n";
import { readTelegramConfig } from "../notifications/telegram";
import type { NotificationConfig } from "../notifications/types";
import {
  callTelegram,
  fetchBotUsername,
  isInvalidTokenError,
  resetTelegramClock,
  TelegramApiError,
  telegramDisplayName,
  telegramNow,
  type TelegramUpdate,
  type TelegramUser,
} from "./api";
import {
  getTelegramBotStatus,
  retainTelegramBotStatuses,
  setTelegramBotStatus,
  type LiveBotStatus,
} from "./bot-status";
import type { TelegramBotStatus, TelegramConnectStart } from "../../../shared/telegram";
import { handleButton, handleCommand, resetCommandState, type Chat } from "./commands";
import {
  clearConnectCodes,
  createConnectCode,
  hasOpenConnectCode,
  isConnectCode,
  redeemConnectCode,
  type ConnectKind,
} from "./connect";
import {
  endTelegramAccess,
  getTelegramRun,
  listTelegramLinks,
  resolveTelegramAccess,
  type LinkRoleSource,
} from "./links";
import { answerCallback, describeProblem, languageFor, listCommands, sendMessage, translatorFor } from "./messages";
import { resetProfilePhotoState, syncBotProfilePhoto } from "./profile-photo";
import {
  decryptStored,
  getMainBotToken,
  getTelegramBotSettings,
  saveTelegramBotSettings,
  TELEGRAM_TURNED_OFF_MESSAGE,
} from "./settings";

const POLL_TIMEOUT_SECONDS = 30;
const POLL_RETRY_MIN_MS = 5_000;
const POLL_RETRY_MAX_MS = 5 * 60_000;
/** Older commands were sent while the bot was offline. Nobody expects them to run any more. */
const MAX_COMMAND_AGE_MS = 60_000;
/** Telegram hands out waiting updates in batches of this size. */
const UPDATE_BATCH_SIZE = 100;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;

interface WorkerState {
  controller: AbortController;
  offset: number | undefined;
  /** Whether what comes in next may have waited while nothing listened. */
  catchingUp: boolean;
  /** When Telegram last answered. */
  heardAt: number;
  /** Until when Telegram asked not to be called again (429). */
  holdUntil: number;
  /** Ends the current wait between two polls early. */
  wake?: () => void;
}

interface OwnBotChannel {
  id: number;
  name: string;
  enabled: boolean;
  botToken: string;
  chatId: string | undefined;
}

let started = false;
let syncing: Promise<void> | null = null;
let syncAgain = false;
/** Whether Telegram was turned off since the start. */
let wasOff = false;
/** Bots that received everything that waited since Telegram was last turned off. */
const caughtUpSinceOff = new Set<string>();
const workers = new Map<string, WorkerState>();
/** Bots whose menu for everybody was removed. Earlier versions set one, for every chat. */
const clearedDefaultMenus = new Set<string>();
/** `<bot token> <chat ID>` -> the command menu last set for that chat. */
const chatMenus = new Map<string, string>();
/** Telegram user ID -> language of their Telegram app, known once they write. */
const telegramLanguages = new Map<string, string>();
/** Telegram user ID -> their updates still being handled, one after the other. */
const queues = new Map<string, Promise<void>>();
/** Telegram user ID -> when their latest updates came in. */
const recentUpdates = new Map<string, number[]>();

// --- Which bots there are and what they are needed for ---------------------------------------

function parseConfig(raw: string): NotificationConfig {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Channels from an earlier version that still have a bot of their own. */
export function listOwnBotChannels(): OwnBotChannel[] {
  return getDb()
    .select({
      id: notifications.id,
      name: notifications.name,
      enabled: notifications.enabled,
      config: notifications.config,
    })
    .from(notifications)
    .where(eq(notifications.type, "telegram"))
    .all()
    .flatMap((row) => {
      const config = parseConfig(row.config);
      const { telegramBotToken, chatId } = readTelegramConfig(config);
      const botToken = telegramBotToken ? decryptStored(telegramBotToken) : null;
      return botToken ? [{ id: row.id, name: row.name, enabled: row.enabled === 1, botToken, chatId }] : [];
    });
}

/** Every bot in use, and the ones that have to receive messages now. */
function planBots(): { inUse: Set<string>; listening: Set<string> } {
  const { enabled, botToken: mainToken, commandsEnabled } = getTelegramBotSettings();
  if (!enabled) return { inUse: new Set(), listening: new Set() };
  const ownBots = listOwnBotChannels().filter((channel) => channel.enabled);
  const linkedChats = new Set(mainToken && commandsEnabled ? listTelegramLinks().map((link) => link.telegramUserId) : []);
  const inUse = new Set(ownBots.map((channel) => channel.botToken));
  // A chat that sent commands to its channel's own bot can go on doing so.
  const listening = new Set(
    ownBots.filter(({ chatId }) => chatId && linkedChats.has(chatId)).map(({ botToken }) => botToken),
  );
  if (mainToken) {
    inUse.add(mainToken);
    if (linkedChats.size > 0 || hasOpenConnectCode()) listening.add(mainToken);
  }
  return { inUse, listening };
}

/** The bot from Settings answers everybody; a channel's own bot only the chat of that channel. */
function servesChat(botToken: string, chatId: string): boolean {
  return botToken === getMainBotToken() || listOwnBotChannels().some(
    (channel) => channel.enabled && channel.botToken === botToken && channel.chatId === chatId,
  );
}

function describeBot(botToken: string): Record<string, string | undefined> {
  if (botToken === getMainBotToken()) return { bot: getTelegramBotSettings().username ?? undefined };
  const names = listOwnBotChannels().filter((channel) => channel.botToken === botToken).map(({ name }) => name);
  return { notification: names.join(", ") || undefined };
}

// --- Status ----------------------------------------------------------------------------------

/** Stops using a token that Telegram rejects. Logged once, until the token works again. */
function markTokenInvalid(botToken: string, error: unknown): void {
  stopWorker(botToken);
  if (getTelegramBotStatus(botToken) === "invalid-token") return;
  setTelegramBotStatus(botToken, "invalid-token");
  logger.error("Telegram rejected the bot token, polling stopped", {
    ...describeBot(botToken),
    error: String(error),
    fix: botToken === getMainBotToken()
      ? "Copy the current token from @BotFather and save it under Settings → Integrations."
      : "Edit the notification and connect its chat again to use the bot from Settings.",
  });
}

/** Whether the bot can be used, asking Telegram when that is not known yet. */
async function verifyBot(botToken: string): Promise<boolean> {
  const status = getTelegramBotStatus(botToken);
  const isMain = botToken === getMainBotToken();
  if (status && status !== "invalid-token" && (!isMain || getTelegramBotSettings().username)) return true;
  try {
    const username = await fetchBotUsername(botToken);
    if (botToken === getMainBotToken() && getTelegramBotSettings().username !== username) {
      saveTelegramBotSettings({ username });
    }
    // Only polling can tell whether a conflict or an outage is over.
    if (!status || status === "invalid-token") setTelegramBotStatus(botToken, "ok");
    return true;
  } catch (error) {
    if (isInvalidTokenError(error)) {
      markTokenInvalid(botToken, error);
      return false;
    }
    // Polling retries, and reports it when it lasts.
    logger.warn("Telegram bot could not be checked", { ...describeBot(botToken), error: String(error) });
    return true;
  }
}

// --- Command menus ---------------------------------------------------------------------------

/** Shows the commands a chat can use now in its Telegram app, in its language. */
async function syncChatMenu(botToken: string, chatId: string): Promise<void> {
  if (!planBots().inUse.has(botToken)) return;
  const key = `${botToken} ${chatId}`;
  // A bot that only sends notifications answers no commands, so it must not offer any.
  const result = planBots().listening.has(botToken) && servesChat(botToken, chatId) ? resolveTelegramAccess(chatId) : null;
  const known = chatMenus.get(key);
  const scope = { type: "chat", chat_id: chatId };
  try {
    if (!result?.ok) {
      if (!known) return;
      chatMenus.delete(key);
      await callTelegram(botToken, "deleteMyCommands", { scope });
      return;
    }
    const t = createTranslator(languageFor(result.access.userId, telegramLanguages.get(chatId)));
    const commands = listCommands(result.access, t).map(({ command, description }) => ({ command, description }));
    const signature = JSON.stringify(commands);
    if (known === signature) return;
    chatMenus.set(key, signature);
    await callTelegram(botToken, "setMyCommands", { commands, scope });
  } catch (error) {
    chatMenus.delete(key);
    // Expected until the person has started this bot.
    logger.debug("Telegram command menu sync failed", { error: String(error) });
  }
}

async function syncMenus(botToken: string): Promise<void> {
  if (!planBots().inUse.has(botToken)) return;
  if (!clearedDefaultMenus.has(botToken)) {
    try {
      await callTelegram(botToken, "deleteMyCommands");
      clearedDefaultMenus.add(botToken);
    } catch (error) {
      logger.debug("Telegram command menu sync failed", { error: String(error) });
    }
  }
  const linkedChats = new Set(listTelegramLinks().map((link) => link.telegramUserId));
  const prefix = `${botToken} `;
  for (const key of chatMenus.keys()) {
    if (key.startsWith(prefix)) linkedChats.add(key.slice(prefix.length));
  }
  for (const chatId of linkedChats) await syncChatMenu(botToken, chatId);
}

// --- Handling updates ------------------------------------------------------------------------

function isRateLimited(telegramUserId: string): "no" | "first" | "yes" {
  const now = Date.now();
  if (recentUpdates.size > 1000) {
    for (const [id, times] of recentUpdates) {
      if (now - times[times.length - 1] >= RATE_LIMIT_WINDOW_MS) recentUpdates.delete(id);
    }
  }
  const times = (recentUpdates.get(telegramUserId) ?? []).filter((time) => now - time < RATE_LIMIT_WINDOW_MS);
  recentUpdates.set(telegramUserId, times);
  if (times.length > RATE_LIMIT_MAX) return "yes";
  times.push(now);
  return times.length > RATE_LIMIT_MAX ? "first" : "no";
}

function readStartCode(text: string): string | undefined {
  return /^\/start(?:@\w+)?\s+(\S+)$/i.exec(text)?.[1];
}

async function handleConnectCode(botToken: string, code: string, from: TelegramUser): Promise<void> {
  const chatId = String(from.id);
  const found = botToken === getMainBotToken()
    ? redeemConnectCode(code, { id: chatId, name: telegramDisplayName(from), username: from.username ?? null })
    : null;
  const t = translatorFor(null, from.language_code);
  const key = found === "chat" ? "chatFound" : found === "account" ? "accountFound" : "codeInvalid";
  await sendMessage(botToken, chatId, t(`server.telegram.${key}`, { appName: getAppName() }));
}

async function handleUpdate(botToken: string, update: TelegramUpdate): Promise<void> {
  const callback = update.callback_query;
  const message = callback ? callback.message : update.message;
  const from = callback ? callback.from : update.message?.from;
  // Commands only work in private chats, where nobody else can press the buttons.
  if (!from?.id || from.is_bot || message?.chat?.type !== "private" || String(message.chat.id) !== String(from.id)) return;
  const chatId = String(from.id);
  const text = callback ? "" : update.message?.text?.trim() ?? "";
  if (!callback && !text.startsWith("/")) return;
  if (from.language_code) telegramLanguages.set(chatId, from.language_code);

  const limited = isRateLimited(chatId);
  if (limited !== "no") {
    if (limited === "first") {
      await sendMessage(botToken, chatId, translatorFor(null, from.language_code)("server.telegram.rateLimited"));
    }
    return;
  }

  const code = readStartCode(text);
  if (code) return handleConnectCode(botToken, code, from);
  if (!servesChat(botToken, chatId)) return;

  const result = resolveTelegramAccess(chatId);
  const t: Translator = translatorFor(result.ok ? result.access.userId : null, from.language_code);
  if (!result.ok) {
    if (callback?.id) await answerCallback(botToken, callback.id);
    await sendMessage(botToken, chatId, describeProblem(t, result.problem));
    return;
  }

  const sentAt = callback ? undefined : update.message?.date;
  if (sentAt && telegramNow() - sentAt * 1000 > MAX_COMMAND_AGE_MS) {
    await sendMessage(botToken, chatId, t("server.telegram.stale", { command: text.split(/\s/)[0].slice(0, 40) }));
    return;
  }

  const chat: Chat = { botToken, chatId, access: result.access, t, onDisconnect: requestSync };
  if (callback) await handleButton(chat, callback);
  else await handleCommand(chat, text);
  void syncChatMenu(botToken, chatId);
}

/** Handles one person's updates in order, without making anybody else wait for them. */
function processUpdate(botToken: string, update: TelegramUpdate): Promise<void> {
  const from = update.callback_query?.from ?? update.message?.from;
  const key = String(from?.id ?? "");
  const run = getTelegramRun();
  const task = (queues.get(key) ?? Promise.resolve())
    .then(() => run === getTelegramRun() ? handleUpdate(botToken, update) : undefined)
    .catch((error) => {
      logger.error("Telegram update handling failed", { error: String(error) });
    })
    .finally(() => {
      if (queues.get(key) === task) queues.delete(key);
    });
  queues.set(key, task);
  return task;
}

// --- Receiving updates -----------------------------------------------------------------------

function stopWorker(botToken: string): void {
  const worker = workers.get(botToken);
  if (!worker) return;
  workers.delete(botToken);
  worker.controller.abort();
  worker.wake?.();
}

function waitForNextPoll(state: WorkerState, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      state.wake = undefined;
      resolve();
    };
    const timer = setTimeout(finish, ms);
    state.wake = finish;
  });
}

async function fetchUpdates(botToken: string, state: WorkerState): Promise<TelegramUpdate[]> {
  // Checked here, because Telegram may have asked for a long wait after a single failure.
  if (Date.now() - state.heardAt > MAX_COMMAND_AGE_MS) state.catchingUp = true;
  const { catchingUp } = state;
  // These requests only collect what came in while nothing listened.
  const timeout = catchingUp ? 0 : POLL_TIMEOUT_SECONDS;
  const updates = await callTelegram<TelegramUpdate[]>(
    botToken,
    "getUpdates",
    { ...(state.offset === undefined ? {} : { offset: state.offset }), timeout, allowed_updates: ["message", "callback_query"] },
    { timeoutMs: (timeout + 15) * 1000, signal: state.controller.signal },
  );
  if (!Array.isArray(updates)) throw new TelegramApiError("Telegram returned no list of updates", 0);
  state.offset = updates.reduce(
    (offset, update) => Math.max(offset, (update.update_id ?? -1) + 1),
    state.offset ?? 0,
  );
  state.catchingUp = catchingUp && updates.length >= UPDATE_BATCH_SIZE;
  state.heardAt = Date.now();
  if (wasOff && !caughtUpSinceOff.has(botToken)) {
    if (!state.catchingUp && !state.controller.signal.aborted) caughtUpSinceOff.add(botToken);
    // Sent while Telegram was turned off, whatever the time says: it is only exact to the second.
    // Connect codes are not from then, because turning it off removes them.
    return updates.filter(({ message }) => isConnectCode(readStartCode(message?.text?.trim() ?? "") ?? ""));
  }
  // Button presses carry no time, so any of these may be from long ago.
  return catchingUp ? updates.filter((update) => !update.callback_query) : updates;
}

async function runWorker(botToken: string, state: WorkerState): Promise<void> {
  const { signal } = state.controller;
  let failures = 0;
  let loggedFailure: string | null = null;

  while (!signal.aborted) {
    let updates: TelegramUpdate[];
    try {
      updates = await fetchUpdates(botToken, state);
    } catch (error) {
      // A stopped worker's last poll says nothing about the bot's current state.
      if (signal.aborted) return;
      if (isInvalidTokenError(error)) {
        markTokenInvalid(botToken, error);
        return;
      }

      const httpStatus = error instanceof TelegramApiError ? error.status : 0;
      const status: LiveBotStatus = httpStatus === 409 ? "conflict" : "unreachable";
      setTelegramBotStatus(botToken, status);

      const retryAfterMs = error instanceof TelegramApiError ? error.retryAfterMs : 0;
      const delayMs = Math.max(
        Math.min(POLL_RETRY_MIN_MS * 2 ** failures, POLL_RETRY_MAX_MS),
        retryAfterMs,
      );
      failures += 1;
      state.holdUntil = retryAfterMs > 0 ? Date.now() + retryAfterMs : 0;

      // Repeats of the same failure are not logged again.
      const failure = `${status}:${httpStatus}`;
      if (failure !== loggedFailure) {
        loggedFailure = failure;
        logger.error("Telegram polling failed, retrying with increasing delays", {
          ...describeBot(botToken),
          error: String(error),
          fix: status === "conflict"
            ? "Another app or instance is using this bot. Use a separate bot for each instance."
            : undefined,
        });
      }
      await waitForNextPoll(state, delayMs);
      continue;
    }
    if (signal.aborted) return;

    setTelegramBotStatus(botToken, "ok");
    if (loggedFailure) logger.info("Telegram polling recovered", describeBot(botToken));
    failures = 0;
    loggedFailure = null;
    for (const update of updates) void processUpdate(botToken, update);

    // An unused connect code expires without anybody telling.
    if (!planBots().listening.has(botToken)) {
      stopWorker(botToken);
      await acknowledge(botToken, state);
      return;
    }
  }
}

/** Tells Telegram what was handled, so that it does not deliver it again when the bot listens next. */
async function acknowledge(botToken: string, state: WorkerState): Promise<void> {
  if (!state.offset) return;
  await callTelegram(botToken, "getUpdates", { offset: state.offset, timeout: 0, limit: 1 }).catch(() => {});
}

function noteTurnedOff(): void {
  wasOff = true;
  caughtUpSinceOff.clear();
}

async function applyPlan(): Promise<void> {
  if (!started) return;
  if (!getTelegramBotSettings().enabled) noteTurnedOff();
  const { inUse } = planBots();
  retainTelegramBotStatuses(inUse);
  for (const botToken of [...workers.keys()]) {
    if (!planBots().listening.has(botToken)) stopWorker(botToken);
  }

  for (const botToken of inUse) {
    // Asking about the bots before this one took time as well.
    if (!planBots().inUse.has(botToken)) continue;
    const usable = await verifyBot(botToken);
    // Asking Telegram took time, so the bot may no longer be wanted.
    if (!started) return;
    if (!usable || !planBots().inUse.has(botToken)) continue;

    if (planBots().listening.has(botToken)) {
      const worker = workers.get(botToken);
      // A change may have fixed the problem, so do not sit out a long retry delay.
      if (worker) {
        if (worker.holdUntil <= Date.now()) worker.wake?.();
      } else {
        const state: WorkerState = {
          controller: new AbortController(),
          offset: undefined,
          catchingUp: true,
          heardAt: Date.now(),
          holdUntil: 0,
        };
        workers.set(botToken, state);
        void runWorker(botToken, state);
      }
    }
    void syncMenus(botToken);
  }
}

/** Brings the bots in line with the settings, channels, and connections. */
export async function syncTelegram(): Promise<void> {
  if (syncing) {
    syncAgain = true;
    return syncing;
  }
  syncing = (async () => {
    do {
      syncAgain = false;
      await applyPlan();
    } while (syncAgain);
  })().finally(() => {
    syncing = null;
  });
  return syncing;
}

/** The same, without waiting for Telegram: for changes whose answer should not depend on it. */
export function requestSync(): void {
  syncTelegram().catch((error) => {
    logger.error("Telegram bot sync failed", { error: String(error) });
  });
}

/** Drops everything that was going on: unfinished commands, open questions, and connect links. */
function forgetPending(): void {
  endTelegramAccess();
  resetCommandState();
  clearConnectCodes();
  queues.clear();
}

/** Forgets what belonged to the previous bot after its token changed. */
export function resetForNewBot(): void {
  forgetPending();
  requestSync();
}

/** Stops every bot at once after Telegram was turned off, even if a sync is still running. */
export function stopTurnedOff(): void {
  noteTurnedOff();
  for (const botToken of [...workers.keys()]) stopWorker(botToken);
  forgetPending();
  requestSync();
}

export function getMainBotStatus(): TelegramBotStatus | null {
  const { enabled, botToken } = getTelegramBotSettings();
  if (!botToken) return "not-configured";
  return enabled ? getTelegramBotStatus(botToken) ?? null : "disabled";
}

/** Why nobody can connect now. The message says what to do about it. */
export class TelegramBotError extends Error {}

/** Makes a link that shows the bot who opened it and pressed Start. */
export async function startConnect(
  kind: ConnectKind,
  userId: number,
  roleSource?: LinkRoleSource,
): Promise<TelegramConnectStart> {
  const { enabled, botToken } = getTelegramBotSettings();
  if (botToken && !enabled) throw new TelegramBotError(TELEGRAM_TURNED_OFF_MESSAGE);
  if (!botToken) throw new TelegramBotError("No Telegram bot is set up. Add one under Settings → Integrations.");
  let username: string;
  try {
    username = await fetchBotUsername(botToken);
  } catch (error) {
    if (isInvalidTokenError(error)) {
      markTokenInvalid(botToken, error);
      throw new TelegramBotError(
        "Telegram rejected the bot token. An administrator has to check it under Settings → Integrations.",
      );
    }
    throw new TelegramBotError("Telegram could not be reached. Check this server's internet connection and try again.");
  }
  if (getTelegramBotStatus(botToken) === "invalid-token") setTelegramBotStatus(botToken, "ok");
  // Asking Telegram takes time, in which an administrator may change the settings.
  const checkUnchanged = () => {
    if (!getTelegramBotSettings().enabled) throw new TelegramBotError(TELEGRAM_TURNED_OFF_MESSAGE);
    if (getMainBotToken() !== botToken) throw new TelegramBotError("The Telegram bot was changed. Try again.");
  };
  checkUnchanged();
  // People should recognize the bot when the link opens it.
  await syncBotProfilePhoto(botToken);
  checkUnchanged();
  if (kind === "account" && !getTelegramBotSettings().commandsEnabled) {
    throw new TelegramBotError("Telegram commands are turned off");
  }
  const { id, code, expiresAt } = createConnectCode(kind, userId, roleSource);
  // The bot may not have been listening, or be waiting to retry.
  requestSync();
  return { id, url: `https://t.me/${username}?start=${code}`, expiresAt: new Date(expiresAt).toISOString() };
}

/** Welcomes a Telegram account that was just connected, and shows it its commands. */
export function announceConnection(userId: number, telegramUserId: string): void {
  requestSync();
  const botToken = getMainBotToken();
  if (!botToken) return;
  const t = translatorFor(userId, telegramLanguages.get(telegramUserId));
  void sendMessage(botToken, telegramUserId, t("server.telegram.accountConnected", { appName: getAppName() }));
}

/** Uploads the profile photo of every bot in use again after a logo change. */
export async function syncBrandingProfilePhotos(): Promise<void> {
  if (!started) return;
  for (const botToken of planBots().inUse) {
    if (planBots().inUse.has(botToken)) await syncBotProfilePhoto(botToken);
  }
}

export async function start(): Promise<void> {
  started = true;
  await syncTelegram();
}

/** Stops the bots and forgets what was going on: a restore may replace the database before the next start. */
export function stop(): void {
  started = false;
  for (const botToken of [...workers.keys()]) stopWorker(botToken);
  forgetPending();
}

export const __testing = {
  processUpdate,
  reset(): void {
    stop();
    syncing = null;
    syncAgain = false;
    wasOff = false;
    caughtUpSinceOff.clear();
    resetProfilePhotoState();
    resetTelegramClock();
    retainTelegramBotStatuses(new Set());
    clearedDefaultMenus.clear();
    chatMenus.clear();
    telegramLanguages.clear();
    recentUpdates.clear();
  },
  setStarted(value: boolean): void {
    started = value;
  },
};
