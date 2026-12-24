import { createHash, randomUUID } from "crypto";
import { logger } from "../../logger";
import { getManagerConfig, type PackageManagerConfigs } from "../../package-manager-configs";
import { sanitizeOutput } from "../../utils/sanitize";
import { getCurrentAppVersionInfo } from "../app-update-service";
import { getAppName } from "../branding-service";
import type { Translator } from "../i18n";
import { formatUpdateCounts } from "../notifications/presentation";
import type { TelegramCallbackQuery } from "./api";
import {
  callDashboardApi,
  can,
  DashboardApiError,
  refreshAccess,
  TelegramAccessEndedError,
} from "./gateway";
import { deleteTelegramLink, getTelegramRun, resolveTelegramAccess, type TelegramAccess } from "./links";
import {
  answerCallback,
  describeProblem,
  listCommands,
  sendMessage,
  truncateMessage,
  type MessageOptions,
  type TelegramButton,
} from "./messages";

const CONFIRM_TTL_MS = 5 * 60_000;
const JOB_POLL_INTERVAL_MS = 2000;
const JOB_POLL_ATTEMPTS = 300;
const PAGE_SIZE = 8;
const MAX_STATUS_SYSTEMS = 25;
const MAX_STATUS_LENGTH = 3300;
const MAX_PACKAGE_LINES = 40;
const MAX_RESULT_LINES = 12;
const MAX_CALLBACK_BYTES = 64;

type UpgradeAction = "upgrade" | "fullupgrade";
type RunAction = "check" | UpgradeAction;
type ListAction = RunAction | "pkgsys" | "pkglist";

/** One chat with the bot, for the person whose message is being answered. */
export interface Chat {
  botToken: string;
  chatId: string;
  access: TelegramAccess;
  t: Translator;
  /** Called after the person disconnected their account. */
  onDisconnect?: () => void;
}

interface BotSystem {
  id: number;
  name: string;
  pkgManager?: string | null;
  detectedPkgManagers?: string[] | null;
  disabledPkgManagers?: string[] | null;
  pkgManagerConfigs?: PackageManagerConfigs | null;
  updateCount?: number;
  securityCount?: number;
  keptBackCount?: number;
  isReachable?: number;
  supportsFullUpgrade?: boolean;
  excludeFromUpgradeAll?: number;
  readOnly?: number;
}

interface SystemUpdate {
  packageName: string;
  currentVersion?: string | null;
  newVersion?: string | null;
  currentVersionLabel?: string | null;
  newVersionLabel?: string | null;
  isKeptBack?: number;
}

type JobResult = Record<string, unknown>;

type Confirmation =
  & { botToken: string; linkId: number; expiresAt: number }
  & (
    | { kind: "disconnect" }
    | { kind: UpgradeAction; systemIds: number[]; all: boolean }
    | { kind: "package"; systemId: number; packageName: string }
  );
type NewConfirmation = Confirmation extends infer C
  ? C extends Confirmation ? Omit<C, "botToken" | "linkId" | "expiresAt"> : never
  : never;

/** A command that cannot run, with the reason in the person's language. */
class CommandRefusal extends Error {}

const confirmations = new Map<string, Confirmation>();

export function resetCommandState(): void {
  confirmations.clear();
}

/** Sends something about the user's systems, unless the connection ended in the meantime. */
async function send(chat: Chat, text: string, options?: MessageOptions): Promise<void> {
  if (!refreshAccess(chat.access)) throw new TelegramAccessEndedError();
  await sendMessage(chat.botToken, chat.chatId, text, options);
}

function describeError(chat: Chat, error: unknown): string {
  if (error instanceof CommandRefusal) return error.message;
  if (error instanceof DashboardApiError && (error.status === 401 || error.status === 403)) {
    return chat.t("server.telegram.notAllowed");
  }
  const message = error instanceof Error ? error.message : String(error);
  return chat.t("server.telegram.failed", { error: sanitizeOutput(truncateMessage(message)) });
}

/** Runs what a message or button asked for, and says why when it does not work. */
async function run(chat: Chat, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof TelegramAccessEndedError)) {
      return send(chat, describeError(chat, error)).catch((sendError) => {
        if (!(sendError instanceof TelegramAccessEndedError)) throw sendError;
      });
    }
    if (chat.access.run !== getTelegramRun()) return;
    const access = resolveTelegramAccess(chat.access.telegramUserId);
    await sendMessage(
      chat.botToken,
      chat.chatId,
      describeProblem(chat.t, access.ok ? "not-connected" : access.problem),
    );
  }
}

/** The same for work that goes on after the answer. Someone who lost access hears nothing more. */
function runInBackground(chat: Chat, action: () => Promise<void>): void {
  void action()
    .catch((error) => send(chat, describeError(chat, error)))
    .catch((error) => {
      if (!(error instanceof TelegramAccessEndedError)) {
        logger.error("Telegram command result could not be reported", { error: String(error) });
      }
    });
}

/** Whether the connection may still see a system, for results that come later. */
function maySee(chat: Chat, systemId: number): boolean {
  const access = refreshAccess(chat.access);
  if (!access) throw new TelegramAccessEndedError();
  return access.systemIds === null || access.systemIds.includes(systemId);
}

/** Reports how a job on one system ended, unless the system was taken from the connection. */
function reportJob(chat: Chat, systemId: number, jobId: string, describe: (result: JobResult) => string): void {
  runInBackground(chat, async () => {
    let text: string;
    try {
      text = describe(await awaitJob(chat, jobId));
    } catch (error) {
      if (error instanceof TelegramAccessEndedError) throw error;
      text = describeError(chat, error);
    }
    if (maySee(chat, systemId)) await send(chat, text);
  });
}

function requirePermission(chat: Chat, permission: "updates:check" | "updates:apply"): void {
  if (!can(chat.access, permission)) throw new CommandRefusal(chat.t("server.telegram.notAllowed"));
}

function logAction(chat: Chat, action: string, systemIds: number[], packageName?: string): void {
  logger.info(`Telegram: ${action}`, {
    actor: chat.access.username,
    systemIds: systemIds.join(", "),
    ...(packageName ? { package: packageName } : {}),
  });
}

// --- Reading systems -------------------------------------------------------------------------

/** The systems of the connection, in the order of the dashboard. */
async function fetchSystems(chat: Chat): Promise<BotSystem[]> {
  const { systems } = await callDashboardApi<{ systems: BotSystem[] }>(
    chat.access,
    "GET",
    "/api/systems?scope=visible",
  );
  // Read again: the user may have changed the scope since the message came in.
  const access = refreshAccess(chat.access);
  if (!access) throw new TelegramAccessEndedError();
  const scope = access.systemIds ? new Set(access.systemIds) : null;
  return systems.filter((system) => !scope || scope.has(system.id));
}

async function fetchUpdates(chat: Chat, systemId: number): Promise<SystemUpdate[]> {
  const { updates } = await callDashboardApi<{ updates: SystemUpdate[] }>(
    chat.access,
    "GET",
    `/api/systems/${systemId}`,
  );
  return Array.isArray(updates) ? updates : [];
}

function label(system: Pick<BotSystem, "id" | "name">): string {
  return `${system.name} (#${system.id})`;
}

function updateCounts(chat: Chat, system: BotSystem | JobResult): string {
  return formatUpdateCounts(
    Number(system.updateCount ?? 0),
    Number(system.securityCount ?? 0),
    Number(system.keptBackCount ?? 0),
    chat.t,
  );
}

function filterForAction(systems: BotSystem[], action: ListAction): BotSystem[] {
  if (action === "check") return systems;
  return systems.filter((system) =>
    (system.updateCount ?? 0) > 0 &&
    // Read-only systems are only listed for actions that do not change them.
    (action === "pkglist" || system.readOnly !== 1) &&
    (action !== "fullupgrade" || system.supportsFullUpgrade === true)
  );
}

function resolveSystem(chat: Chat, systems: BotSystem[], raw: string | undefined): BotSystem {
  const key = raw?.trim().toLowerCase() ?? "";
  const matches = /^\d+$/.test(key)
    ? systems.filter((system) => system.id === Number(key))
    : systems.filter((system) => system.name.trim().toLowerCase() === key);
  if (matches.length !== 1) throw new CommandRefusal(chat.t("server.telegram.unknownSystem"));
  return matches[0];
}

function requireUpgradable(chat: Chat, system: BotSystem, action: UpgradeAction | "package"): void {
  if (system.readOnly === 1) {
    throw new CommandRefusal(chat.t("server.telegram.readOnlySystem", { system: label(system) }));
  }
  if (action === "fullupgrade" && !system.supportsFullUpgrade) {
    throw new CommandRefusal(chat.t("server.telegram.fullUpgradeUnsupported", { system: label(system) }));
  }
}

/** What an upgrade does beyond the usual, as the system's settings make it. */
function describeUpgradeWarnings(chat: Chat, system: BotSystem): string[] {
  const managers = (system.detectedPkgManagers ?? (system.pkgManager ? [system.pkgManager] : []))
    .filter((manager) => !(system.disabledPkgManagers ?? []).includes(manager));
  const config = (manager: string) =>
    (managers.includes(manager) ? getManagerConfig(system.pkgManagerConfigs, manager) : undefined) as
      | { defaultUpgradeMode?: string; allowPfSenseFirmwareUpgrade?: boolean }
      | undefined;
  return [
    config("apt")?.defaultUpgradeMode === "full-upgrade" && "pages.systemDetail.aptUpgradeUsesFullUpgrade",
    config("dnf")?.defaultUpgradeMode === "distro-sync" && "pages.systemDetail.dnfUpgradeUsesDistroSync",
    config("pkg")?.allowPfSenseFirmwareUpgrade === true && "server.telegram.pfSenseFirmware",
  ].filter((key): key is string => !!key).map((key) => chat.t(key));
}

// --- Jobs ------------------------------------------------------------------------------------

async function awaitJob(chat: Chat, jobId: string): Promise<JobResult> {
  for (let attempt = 0; attempt < JOB_POLL_ATTEMPTS; attempt += 1) {
    const job = await callDashboardApi<{ status: string; result?: JobResult }>(
      chat.access,
      "GET",
      `/api/jobs/${jobId}`,
    );
    if (job.status === "done") return job.result ?? {};
    if (job.status === "failed") return { status: "failed", ...job.result };
    await new Promise((resolve) => setTimeout(resolve, JOB_POLL_INTERVAL_MS));
  }
  throw new CommandRefusal(chat.t("server.telegram.stillRunning"));
}

type Outcome = "success" | "warning" | "failed";

function jobOutcome(result: JobResult): Outcome {
  const status = String(result.status ?? "success").toLowerCase();
  if (status === "success" || status === "warning") return status;
  return "failed";
}

async function startJob(chat: Chat, path: string): Promise<string> {
  return (await callDashboardApi<{ jobId: string }>(chat.access, "POST", path)).jobId;
}

function describeOutcome(chat: Chat, subject: string, result: JobResult): string {
  const outcome = jobOutcome(result);
  const output = sanitizeOutput(String(result.output || result.error || "")).trim();
  return [
    chat.t(`server.telegram.outcome.${outcome}`, { system: subject }),
    output,
  ].filter(Boolean).join("\n");
}

async function checkSystem(chat: Chat, system: BotSystem): Promise<void> {
  requirePermission(chat, "updates:check");
  const failed = chat.t("server.telegram.checkFailed", { system: label(system) });
  let jobId: string;
  try {
    jobId = await startJob(chat, `/api/systems/${system.id}/check`);
  } catch (error) {
    if (error instanceof DashboardApiError && error.status >= 500) throw new CommandRefusal(failed);
    throw error;
  }
  logAction(chat, "check started", [system.id]);
  await send(chat, chat.t("server.telegram.checking", { system: label(system) }));
  // The history has the details; error output does not belong in a chat.
  reportJob(chat, system.id, jobId, (result) =>
    jobOutcome(result) === "failed" ? failed : `${label(system)}: ${updateCounts(chat, result)}`);
}

const ACTION_PATHS: Record<RunAction, string> = {
  check: "check",
  upgrade: "upgrade",
  fullupgrade: "full-upgrade",
};

async function runForAll(chat: Chat, action: RunAction, systems: BotSystem[]): Promise<void> {
  requirePermission(chat, action === "check" ? "updates:check" : "updates:apply");
  const failedLine = (system: BotSystem, error?: unknown) => {
    const detail = action === "check" || error === undefined
      ? chat.t("server.telegram.result.failed")
      : sanitizeOutput(error instanceof Error ? error.message : String(error)).slice(0, 200);
    return `- ${label(system)}: ${detail}`;
  };

  const starts = await Promise.all(systems.map(async (system) => {
    try {
      return { system, jobId: await startJob(chat, `/api/systems/${system.id}/${ACTION_PATHS[action]}`) };
    } catch (error) {
      if (error instanceof TelegramAccessEndedError) throw error;
      if (error instanceof DashboardApiError && (error.status === 401 || error.status === 403)) throw error;
      return { system, error };
    }
  }));
  const started = starts.filter((start): start is { system: BotSystem; jobId: string } => "jobId" in start);
  const notStarted = starts.filter((start) => "error" in start);

  if (started.length > 0) {
    logAction(chat, `${ACTION_PATHS[action]} started`, started.map(({ system }) => system.id));
    await send(chat, chat.t(
      action === "check" ? "server.telegram.checkingAll" : "server.telegram.upgradingAll",
      { count: started.length },
    ));
  }

  runInBackground(chat, async () => {
    const results = await Promise.all(started.map(async ({ system, jobId }) => {
      try {
        return { system, result: await awaitJob(chat, jobId) };
      } catch (error) {
        if (error instanceof TelegramAccessEndedError) throw error;
        return { system, error };
      }
    }));
    const refused = notStarted.filter(({ system }) => maySee(chat, system.id));
    const lines = refused.map((start) => failedLine(start.system, start.error));
    const counts = { success: 0, warning: 0, failed: refused.length };
    for (const entry of results) {
      if (!maySee(chat, entry.system.id)) continue;
      const outcome = entry.result ? jobOutcome(entry.result) : "failed";
      counts[outcome] += 1;
      if (!entry.result) lines.push(failedLine(entry.system, entry.error));
      else if (action === "check" && outcome !== "failed") {
        lines.push(`- ${label(entry.system)}: ${updateCounts(chat, entry.result)}`);
      } else lines.push(`- ${label(entry.system)}: ${chat.t(`server.telegram.result.${outcome}`)}`);
    }
    if (lines.length === 0) return;
    await send(chat, [
      chat.t("server.telegram.summary", {
        success: counts.success,
        warnings: counts.warning,
        failed: counts.failed,
      }),
      ...limitLines(chat, lines, MAX_RESULT_LINES),
    ].join("\n"));
  });
}

function limitLines(chat: Chat, lines: string[], max: number): string[] {
  return lines.length > max
    ? [...lines.slice(0, max), chat.t("server.telegram.more", { count: lines.length - max })]
    : lines;
}

// --- Confirmations ---------------------------------------------------------------------------

async function askToConfirm(chat: Chat, prompt: string, confirmation: NewConfirmation): Promise<void> {
  for (const [id, entry] of confirmations) {
    if (entry.expiresAt <= Date.now()) confirmations.delete(id);
  }
  const id = randomUUID();
  confirmations.set(id, {
    ...confirmation,
    botToken: chat.botToken,
    linkId: chat.access.linkId,
    expiresAt: Date.now() + CONFIRM_TTL_MS,
  });
  await send(chat, prompt, {
    keyboard: [[
      { text: chat.t("server.telegram.button.confirm"), callback_data: `confirm:${id}` },
      { text: chat.t("server.telegram.button.cancel"), callback_data: `cancel:${id}` },
    ]],
  });
}

async function askToUpgrade(chat: Chat, action: UpgradeAction, system: BotSystem): Promise<void> {
  requirePermission(chat, "updates:apply");
  requireUpgradable(chat, system, action);
  await askToConfirm(
    chat,
    [
      chat.t(`server.telegram.confirm.${action}`, { system: label(system) }),
      ...(action === "upgrade" ? describeUpgradeWarnings(chat, system) : []),
    ].join("\n"),
    { kind: action, systemIds: [system.id], all: false },
  );
}

async function askToUpgradeAll(chat: Chat, action: UpgradeAction): Promise<void> {
  requirePermission(chat, "updates:apply");
  const systems = filterForAction(await fetchSystems(chat), action)
    .filter((system) => system.excludeFromUpgradeAll !== 1);
  if (systems.length === 0) throw new CommandRefusal(chat.t("server.telegram.noUpdates"));
  await askToConfirm(
    chat,
    [
      chat.t(`server.telegram.confirm.${action}All`, { count: systems.length }),
      ...limitLines(chat, systems.map((system) => `- ${label(system)}`), MAX_RESULT_LINES),
    ].join("\n"),
    { kind: action, systemIds: systems.map((system) => system.id), all: true },
  );
}

async function askToUpgradePackage(chat: Chat, system: BotSystem, packageName: string): Promise<void> {
  requirePermission(chat, "updates:apply");
  requireUpgradable(chat, system, "package");
  await askToConfirm(
    chat,
    chat.t("server.telegram.confirm.package", { system: label(system), package: packageName }),
    { kind: "package", systemId: system.id, packageName },
  );
}

async function runConfirmed(chat: Chat, confirmation: Confirmation): Promise<void> {
  const { t } = chat;
  if (confirmation.kind === "disconnect") {
    if (!refreshAccess(chat.access)) throw new TelegramAccessEndedError();
    deleteTelegramLink(chat.access.linkId);
    logger.info("Telegram: account disconnected", { actor: chat.access.username });
    await sendMessage(chat.botToken, chat.chatId, t("server.telegram.disconnected", { appName: getAppName() }));
    chat.onDisconnect?.();
    return;
  }

  requirePermission(chat, "updates:apply");
  // The systems, their settings, or the scope may have changed since the question.
  const systems = await fetchSystems(chat);

  if (confirmation.kind === "package") {
    const { systemId, packageName } = confirmation;
    const system = resolveSystem(chat, systems, String(systemId));
    requireUpgradable(chat, system, "package");
    const subject = `${label(system)}, ${packageName}`;
    const jobId = await startJob(chat, `/api/systems/${systemId}/upgrade/${encodeURIComponent(packageName)}`);
    logAction(chat, "package upgrade started", [systemId], packageName);
    await send(chat, t("server.telegram.upgrading", { system: subject }));
    reportJob(chat, systemId, jobId, (result) => describeOutcome(chat, subject, result));
    return;
  }

  const action = confirmation.kind;
  if (confirmation.all) {
    const targets = systems.filter((system) =>
      confirmation.systemIds.includes(system.id) &&
      system.readOnly !== 1 &&
      system.excludeFromUpgradeAll !== 1
    );
    if (targets.length === 0) throw new CommandRefusal(t("server.telegram.noUpdates"));
    await runForAll(chat, action, targets);
    return;
  }

  const system = resolveSystem(chat, systems, String(confirmation.systemIds[0]));
  requireUpgradable(chat, system, action);
  const jobId = await startJob(chat, `/api/systems/${system.id}/${ACTION_PATHS[action]}`);
  logAction(chat, `${ACTION_PATHS[action]} started`, [system.id]);
  await send(chat, t("server.telegram.upgrading", { system: label(system) }));
  reportJob(chat, system.id, jobId, (result) => describeOutcome(chat, label(system), result));
}

// --- Answers ---------------------------------------------------------------------------------

async function sendHelp(chat: Chat): Promise<void> {
  const commands = listCommands(chat.access, chat.t);
  await send(chat, [
    ...commands.map(({ usage, description }) => `${usage} – ${description}`),
    ...(can(chat.access, "updates:check") ? ["", chat.t("server.telegram.helpAll")] : []),
  ].join("\n"));
}

async function sendVersion(chat: Chat): Promise<void> {
  const { currentVersion, currentBranch } = getCurrentAppVersionInfo();
  await send(chat, chat.t("server.telegram.version", {
    appName: getAppName(),
    version: currentVersion || "–",
    branch: currentBranch,
  }));
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function reachabilityIcon(isReachable?: number): string {
  if (isReachable === -1) return "🔴";
  return isReachable === 1 ? "🟢" : "🟠";
}

async function sendStatus(chat: Chat): Promise<void> {
  const systems = await fetchSystems(chat);
  if (systems.length === 0) throw new CommandRefusal(chat.t("server.telegram.noSystems"));

  const sum = (key: "updateCount" | "securityCount" | "keptBackCount") =>
    systems.reduce((total, system) => total + Number(system[key] ?? 0), 0);
  const totals = { updateCount: sum("updateCount"), securityCount: sum("securityCount"), keptBackCount: sum("keptBackCount") };
  const header = chat.t("server.telegram.statusSummary", {
    updates: updateCounts(chat, totals),
    systems: systems.filter((system) => Number(system.updateCount ?? 0) > 0).length,
  });

  const lines: string[] = [];
  let length = header.length;
  for (const system of systems.slice(0, MAX_STATUS_SYSTEMS)) {
    const line = `<code>#${system.id}</code> ${reachabilityIcon(system.isReachable)} <b>${escapeHtml(system.name)}</b>: ${escapeHtml(updateCounts(chat, system))}`;
    length += line.length + 1;
    if (length > MAX_STATUS_LENGTH) break;
    lines.push(line);
  }
  if (lines.length < systems.length) {
    lines.push(`\n<i>${escapeHtml(chat.t("server.telegram.more", { count: systems.length - lines.length }))}</i>`);
  }
  const icon = totals.securityCount > 0 || totals.keptBackCount > 0 ? "⚠️" : "📦";
  await send(chat, `${icon} ${escapeHtml(header)}\n\n${lines.join("\n")}`, { html: true });
}

function describePackage(chat: Chat, update: SystemUpdate): string {
  const current = update.currentVersionLabel || update.currentVersion;
  const next = update.newVersionLabel || update.newVersion;
  const versions = next ? `${current ? `${current} ` : ""}-> ${next}` : current;
  const keptBack = Number(update.isKeptBack ?? 0) > 0 ? ` (${chat.t("server.telegram.keptBack")})` : "";
  return `- ${update.packageName}${versions ? `: ${versions}` : ""}${keptBack}`;
}

async function sendPackages(chat: Chat, system: BotSystem, systemPage?: number): Promise<void> {
  const updates = await fetchUpdates(chat, system.id);
  if (updates.length === 0) {
    throw new CommandRefusal(chat.t("server.telegram.noPackages", { system: label(system) }));
  }
  await send(
    chat,
    [
      `${label(system)}: ${formatUpdateCounts(updates.length, 0, 0, chat.t)}`,
      ...limitLines(chat, updates.map((update) => describePackage(chat, update)), MAX_PACKAGE_LINES),
    ].join("\n"),
    systemPage === undefined ? undefined : {
      keyboard: [[
        { text: chat.t("server.telegram.button.back"), callback_data: `menu:list:pkglist:${systemPage}` },
        { text: chat.t("server.telegram.button.menu"), callback_data: "menu:root" },
      ]],
    },
  );
}

// --- Menu ------------------------------------------------------------------------------------

async function sendMenu(chat: Chat): Promise<void> {
  const button = (key: string, data: string): TelegramButton => ({
    text: chat.t(`server.telegram.button.${key}`),
    callback_data: `menu:${data}`,
  });
  const check = can(chat.access, "updates:check");
  const apply = can(chat.access, "updates:apply");
  await send(chat, chat.t("server.telegram.menuTitle"), {
    keyboard: [
      [button("status", "status"), ...(check ? [button("check", "list:check:0")] : [])],
      ...(apply ? [[button("upgrade", "list:upgrade:0"), button("fullupgrade", "list:fullupgrade:0")]] : []),
      [...(apply ? [button("pkgsys", "list:pkgsys:0")] : []), button("pkglist", "list:pkglist:0")],
      [button("version", "version")],
    ],
  });
}

/** The buttons of one page of a list, with those to turn the page. */
function pageOf<T>(
  chat: Chat,
  items: T[],
  requestedPage: number,
  toButton: (item: T, page: number) => TelegramButton,
  pageData: (page: number) => string,
  backData: string,
): TelegramButton[][] {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const page = Math.max(0, Math.min(requestedPage, pages - 1));
  const { t } = chat;
  return [
    ...items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((item) => [toButton(item, page)]),
    ...(pages > 1
      ? [[
        ...(page > 0 ? [{ text: t("server.telegram.button.previous"), callback_data: pageData(page - 1) }] : []),
        { text: `${page + 1}/${pages}`, callback_data: "menu:noop" },
        ...(page < pages - 1 ? [{ text: t("server.telegram.button.next"), callback_data: pageData(page + 1) }] : []),
      ]]
      : []),
    [{ text: t("server.telegram.button.back"), callback_data: backData }],
  ];
}

function requireListPermission(chat: Chat, action: ListAction): void {
  if (action === "pkglist") return;
  requirePermission(chat, action === "check" ? "updates:check" : "updates:apply");
}

async function sendSystemList(chat: Chat, action: ListAction, page: number): Promise<void> {
  requireListPermission(chat, action);
  const systems = filterForAction(await fetchSystems(chat), action);
  if (systems.length === 0) {
    throw new CommandRefusal(chat.t(action === "check" ? "server.telegram.noSystems" : "server.telegram.noUpdates"));
  }
  const keyboard = pageOf(
    chat,
    systems,
    page,
    (system, current) => ({
      text: `#${system.id} ${system.name}`,
      callback_data: `menu:run:${action}:${system.id}:${current}`,
    }),
    (next) => `menu:list:${action}:${next}`,
    "menu:root",
  );
  if (action === "check" || action === "upgrade" || action === "fullupgrade") {
    keyboard.unshift([{ text: chat.t("server.telegram.button.all"), callback_data: `menu:runall:${action}` }]);
  }
  await send(
    chat,
    `${chat.t(`server.telegram.button.${action}`)}: ${chat.t("server.telegram.chooseSystem")}`,
    { keyboard },
  );
}

function packageHash(packageName: string): string {
  return createHash("sha256").update(packageName).digest("base64url").slice(0, 16);
}

/** Telegram refuses a message when the data of one of its buttons is too long. */
function packageButtonData(systemId: number, systemPage: number, packageName: string): string {
  const data = `menu:pkg:${systemId}:${systemPage}:${encodeURIComponent(packageName)}`;
  return Buffer.byteLength(data) <= MAX_CALLBACK_BYTES
    ? data
    : `menu:pkghash:${systemId}:${systemPage}:${packageHash(packageName)}`;
}

async function fetchPackageNames(chat: Chat, systemId: number): Promise<string[]> {
  const updates = await fetchUpdates(chat, systemId);
  return [...new Set(updates.map((update) => update.packageName).filter(Boolean))];
}

async function sendPackageList(chat: Chat, system: BotSystem, page: number, systemPage: number): Promise<void> {
  requirePermission(chat, "updates:apply");
  requireUpgradable(chat, system, "package");
  const packages = await fetchPackageNames(chat, system.id);
  if (packages.length === 0) {
    throw new CommandRefusal(chat.t("server.telegram.noPackages", { system: label(system) }));
  }
  await send(chat, chat.t("server.telegram.choosePackage", { system: label(system) }), {
    keyboard: pageOf(
      chat,
      packages,
      page,
      (name) => ({ text: name, callback_data: packageButtonData(system.id, systemPage, name) }),
      (next) => `menu:pkgpage:${system.id}:${next}:${systemPage}`,
      `menu:list:pkgsys:${systemPage}`,
    ),
  });
}

function isListAction(value: string): value is ListAction {
  return ["check", "upgrade", "fullupgrade", "pkgsys", "pkglist"].includes(value);
}

function isRunAction(value: string): value is RunAction {
  return ["check", "upgrade", "fullupgrade"].includes(value);
}

async function runAction(chat: Chat, action: RunAction, target: string | undefined): Promise<void> {
  requirePermission(chat, action === "check" ? "updates:check" : "updates:apply");
  if (target?.toLowerCase() === "all") {
    if (action !== "check") return askToUpgradeAll(chat, action);
    const systems = await fetchSystems(chat);
    if (systems.length === 0) throw new CommandRefusal(chat.t("server.telegram.noSystems"));
    return runForAll(chat, "check", systems);
  }
  const system = resolveSystem(chat, await fetchSystems(chat), target);
  return action === "check" ? checkSystem(chat, system) : askToUpgrade(chat, action, system);
}

async function handleMenu(chat: Chat, data: string): Promise<void> {
  const [, menu, ...args] = data.split(":");
  const number = (value: string | undefined) => Number.parseInt(value ?? "", 10) || 0;
  switch (menu) {
    case "root": return sendMenu(chat);
    case "status": return sendStatus(chat);
    case "version": return sendVersion(chat);
    case "list": {
      const [action, page] = args;
      if (isListAction(action)) await sendSystemList(chat, action, number(page));
      return;
    }
    case "runall": {
      if (isRunAction(args[0])) await runAction(chat, args[0], "all");
      return;
    }
    case "run": {
      const [action, systemId, page] = args;
      if (isRunAction(action)) return runAction(chat, action, systemId);
      const system = resolveSystem(chat, await fetchSystems(chat), systemId);
      if (action === "pkgsys") await sendPackageList(chat, system, 0, number(page));
      if (action === "pkglist") await sendPackages(chat, system, number(page));
      return;
    }
    case "pkgpage": {
      const [systemId, page, systemPage] = args;
      const system = resolveSystem(chat, await fetchSystems(chat), systemId);
      return sendPackageList(chat, system, number(page), number(systemPage));
    }
    case "pkg":
    case "pkghash": {
      const [systemId, , ...name] = args;
      const system = resolveSystem(chat, await fetchSystems(chat), systemId);
      const packageName = menu === "pkg"
        ? decodeURIComponent(name.join(":"))
        : (await fetchPackageNames(chat, system.id)).find((candidate) => packageHash(candidate) === name[0]);
      if (!packageName) {
        throw new CommandRefusal(chat.t("server.telegram.noPackages", { system: label(system) }));
      }
      return askToUpgradePackage(chat, system, packageName);
    }
  }
}

// --- Entry points ----------------------------------------------------------------------------

export async function handleCommand(chat: Chat, text: string): Promise<void> {
  const [first, ...args] = text.trim().split(/\s+/);
  if (!first.startsWith("/")) return;
  const command = first.slice(1).split("@")[0].toLowerCase();
  const usage = (name: string) =>
    new CommandRefusal(chat.t("server.telegram.usage", {
      usage: listCommands(chat.access, chat.t).find((entry) => entry.command === name)?.usage ?? `/${name}`,
    }));

  await run(chat, async () => {
    switch (command) {
      case "menu":
      case "start": return sendMenu(chat);
      case "status": return sendStatus(chat);
      case "version": return sendVersion(chat);
      case "refresh":
      case "upgrade":
      case "fullupgrade": {
        const action = command === "refresh" ? "check" : command;
        requirePermission(chat, action === "check" ? "updates:check" : "updates:apply");
        if (!args[0]) throw usage(command);
        return runAction(chat, action, args[0]);
      }
      case "packages": {
        if (!args[0]) throw usage(command);
        return sendPackages(chat, resolveSystem(chat, await fetchSystems(chat), args[0]));
      }
      case "upgradepkg": {
        requirePermission(chat, "updates:apply");
        if (!args[1]) throw usage(command);
        return askToUpgradePackage(chat, resolveSystem(chat, await fetchSystems(chat), args[0]), args[1]);
      }
      case "disconnect":
        return askToConfirm(
          chat,
          chat.t("server.telegram.confirm.disconnect", { appName: getAppName() }),
          { kind: "disconnect" },
        );
      default: return sendHelp(chat);
    }
  });
}

export async function handleButton(chat: Chat, callback: TelegramCallbackQuery): Promise<void> {
  const callbackId = callback.id ?? "";
  const data = callback.data ?? "";
  if (data.startsWith("menu:")) {
    await answerCallback(chat.botToken, callbackId);
    return run(chat, () => handleMenu(chat, data));
  }

  const [action, id] = data.split(":");
  const confirmation = confirmations.get(id);
  // Taken at once, so that pressing twice cannot run it twice.
  confirmations.delete(id);
  if (
    !confirmation ||
    confirmation.expiresAt <= Date.now() ||
    confirmation.botToken !== chat.botToken ||
    confirmation.linkId !== chat.access.linkId
  ) {
    await answerCallback(chat.botToken, callbackId, chat.t("server.telegram.confirmationExpired"));
    return;
  }
  await answerCallback(chat.botToken, callbackId);
  if (action !== "confirm") {
    return run(chat, () => send(chat, chat.t("server.telegram.cancelled")));
  }
  return run(chat, () => runConfirmed(chat, confirmation));
}
