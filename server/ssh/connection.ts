import { createHash, randomUUID } from "crypto";
import { isDeepStrictEqual } from "util";
import ssh2 from "ssh2";
import type { CredentialEncryptor } from "../security";
import { logger } from "../logger";
import { sanitizeOutput } from "../utils/sanitize";
import {
  buildSSHAttemptLogMeta,
  createSafeSshDebugHook,
  type SSHConnectContext,
} from "./diagnostics";
import type { Client, ClientChannel, ConnectConfig, PublicKeyAuthMethod } from "ssh2";
import {
  buildSshCertificateParsedKey,
  resolveSystemCredential,
  type ResolvedSystemCredential,
} from "../services/credential-service";
import {
  MAX_PROXY_JUMP_DEPTH,
  assertSystemConnectionIsUnique,
  getSystem,
  persistTrustedHostKey,
} from "../services/system-service";
import type { ApprovedHostKeyInput } from "../services/system-connection-validation";
import type { SecretInput } from "./secret-input";
import { encodeForPrintf, shellQuote } from "../utils/shell";
import { Utf8StreamDecoder } from "../utils/utf8-stream";

const { Client: SshClient, utils } = ssh2;

/**
 * Test-only escape hatch: `run.sh test` sets LUDASH_TEST_MODE, and with
 * LUDASH_TEST_AUTO_APPROVE_HOST_KEYS=true every host key that would need
 * approval (unknown or changed) is trusted automatically. The test containers
 * get fresh host keys on every rebuild, so approving them by hand gets old.
 * Never in production builds (the Docker image sets NODE_ENV=production): there
 * a changed key may mean a man in the middle.
 */
export function isHostKeyAutoApproveEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.NODE_ENV !== "production" &&
    env.LUDASH_TEST_MODE === "true" &&
    env.LUDASH_TEST_AUTO_APPROVE_HOST_KEYS === "true"
  );
}

// Non-interactive SSH sessions often have a minimal PATH; force C locale so
// package-manager output is always in English for reliable parsing.
const PATH_PREFIX =
  "export LC_ALL=C LANG=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH; ";

const SUDO_STDIN_PATTERN = /\bsudo -S(?: -p ''| -p "")?(?=\s)/g;

export interface RunCommandOptions {
  /** Secret environment delivered over stdin; output is redacted of its values. */
  secretInput?: SecretInput | null;
  /** Also return the output as it was before secrets were redacted, for parsing. */
  keepRawOutput?: boolean;
}

function activeSecretInput(secretInput: SecretInput | null | undefined): SecretInput | null {
  return secretInput && !secretInput.isEmpty ? secretInput : null;
}

export function wrapRemoteCommand(command: string): string {
  // Avoid `sh -l`: login shells source profile files, and user dotfiles often
  // contain bash/zsh-specific init that breaks under /bin/sh during SSH exec.
  // csh/tcsh reject literal newlines in quotes and expand history markers.
  // Decode inside sh, leaving stdin available for sudo and secret input.
  if (/[\r\n!]/.test(command)) {
    return `sh -c 'script=$(printf %b "$1") || exit 1; exec sh -c "$script"' sh '${encodeForPrintf(PATH_PREFIX + command)}'`;
  }
  return `sh -c ${shellQuote(PATH_PREFIX + command)}`;
}

/**
 * For nohup/background execution, there is no interactive stdin channel.
 * Convert stdin-driven sudo invocations to `sudo -n` for systems where
 * elevation is already available non-interactively (root or passwordless sudo).
 */
export function preparePersistentSudoCommand(command: string): string {
  if (!command.includes("sudo -S")) return command;
  return command.replace(SUDO_STDIN_PATTERN, "sudo -n");
}

export function buildPersistentSetupCommand(
  command: string,
  sudoPasswordProvided: boolean,
  secretPreamble = ""
): { setupCmd: string; useSudoStdin: boolean; useStdinPipe: boolean } {
  const needsSudoStdin = command.includes("sudo -S");
  const useSudoStdin = needsSudoStdin && sudoPasswordProvided;
  // Secrets are read from stdin by the preamble, so the script needs the
  // stdin FIFO even when no sudo password is piped after them.
  const useStdinPipe = useSudoStdin || secretPreamble.length > 0;
  const persistentCommand = useSudoStdin
    ? command
    : needsSudoStdin
      ? preparePersistentSudoCommand(command)
      : command;

  const scriptBody = [
    "#!/bin/sh",
    "(",
    secretPreamble + persistentCommand,
    ")",
    "RC=$?",
    'printf "%s" "$RC" > "$1"',
    'rm -f "$0"',
    'exit "$RC"',
    "",
  ].join("\n");
  const setupCmdParts = [
    'BASE=$(mktemp /tmp/ludash_XXXXXX)',
    'SCRIPT="${BASE}.sh"',
    'LOGFILE="${BASE}.log"',
    'EXITFILE="${BASE}.exit"',
    ...(useStdinPipe ? [
      'STDINFILE="${BASE}.stdin"',
      'mkfifo "$STDINFILE"',
      'chmod 600 "$STDINFILE"',
    ] : []),
    'rm -f "$BASE"',
    `printf %b '${encodeForPrintf(scriptBody)}' > "$SCRIPT"`,
    'chmod 700 "$SCRIPT"',
  ];
  const redirects = `> "$3" 2>&1${useStdinPipe ? ' < "$4"' : " < /dev/null"}`;
  // FreeBSD daemon(8) starts a new session but forks. Capture the session
  // leader's PID before opening the input FIFO, not the short-lived parent.
  const daemonScript = `echo "$$"; exec sh "$1" "$2" ${redirects}`;
  const launchInnerCmd = [
    'if command -v setsid >/dev/null 2>&1 && command -v nohup >/dev/null 2>&1; then',
    `  nohup setsid sh "$1" "$2" ${redirects} &`,
    '  pid=$!',
    'elif [ "$(uname -s)" = FreeBSD ]; then',
    `  pid=$(/usr/sbin/daemon sh -c ${shellQuote(daemonScript)} _ "$@") || exit 1`,
    '  [ -n "$pid" ] || exit 1',
    // OpenWrt has no nohup. A new session gets no hangup signal either.
    'elif command -v setsid >/dev/null 2>&1; then',
    `  setsid sh "$1" "$2" ${redirects} &`,
    '  pid=$!',
    'else',
    `  nohup sh "$1" "$2" ${redirects} &`,
    '  pid=$!',
    'fi',
    ...(useStdinPipe ? [
      'cat > "$4"',
      'rm -f "$4"',
    ] : []),
    'echo "LUDASH_BG PID=$pid LOG=$3 EXIT=$2 SCRIPT=$1"',
  ].join("\n");
  const launchCmd =
    `sh -c ${shellQuote(launchInnerCmd)} _ "$SCRIPT" "$EXITFILE" "$LOGFILE"${useStdinPipe ? ' "$STDINFILE"' : ""}`;

  return {
    setupCmd: setupCmdParts.join(" && ") + ` && ${launchCmd}`,
    useSudoStdin,
    useStdinPipe,
  };
}

// Signal permission can change across reconnects. A visible process still
// exists even when the new SSH account cannot signal it.
function processAlive(pid: string): string {
  return `kill -0 "${pid}" 2>/dev/null || [ -d "/proc/${pid}" ] || ps -p "${pid}" >/dev/null 2>&1`;
}

// A sudo child can outlive the session leader and be invisible to kill -0.
// BusyBox lacks pgrep -g. Read both columns in one snapshot, and require a
// successful listing with numeric rows before declaring the group empty.
// OpenWrt's ps has no -o, and minimal containers have no ps at all, so read /proc
// there, and only there: elsewhere a failed ps must stay a failure. The name in a
// stat line is in parentheses and may hold spaces.
const PROCESS_GROUP_STATE = `if kill -0 "$PID" 2>/dev/null; then
  echo alive
else
  case "$(uname -s)" in
    FreeBSD) rows=$(ps -axo pid,pgid) || exit 1 ;;
    *) if [ -x /sbin/procd ] || ! command -v ps >/dev/null 2>&1; then
        rows=$(cat /proc/[0-9]*/stat 2>/dev/null | sed -n 's/^\\([0-9]*\\) (.*) [^ ]* [0-9]* \\([0-9]*\\) .*/\\1 \\2/p')
      else
        rows=$(ps -eo pid,pgid) || exit 1
      fi ;;
  esac
  printf '%s\\n' "$rows" | awk -v pid="$PID" '
    $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ {
      seen = 1
      if ($1 == pid) leader = 1
      if ($2 == pid) group = 1
    }
    END {
      if (!seen) exit 1
      print leader ? "alive" : group ? "survivors" : "dead"
    }'
fi`;

/**
 * The state of a persistent command's process group. After a reboot its PID can belong
 * to another process. A PID is not reused while its group still has members, so a leader
 * that is known to run something else means the whole group has ended. A leader whose
 * command line cannot be read, or that is a zombie, still counts as alive.
 */
function buildPersistentStateCommand(info: PersistentCommandInfo): string {
  return [
    `PID=${shellQuote(String(info.pid))}`,
    `BASE=${shellQuote(info.logFile.replace(/log$/, ""))}`,
    `state=$(${PROCESS_GROUP_STATE}) || exit 1`,
    'if [ "$state" = alive ]; then',
    `  args=$(tr '\\000' ' ' 2>/dev/null < "/proc/$PID/cmdline")`,
    '  [ -n "$args" ] || args=$(ps -ww -o args= -p "$PID" 2>/dev/null)',
    '  case "$args" in ""|*"$BASE"*|*defunct*) ;; *) state=dead ;; esac',
    'fi',
    'echo "$state"',
  ].join("\n");
}

export function buildTailMonitorCommand(logFile: string, pid: number, outputOffset = 0): string {
  const offset = Number.isSafeInteger(outputOffset) && outputOffset > 0 ? outputOffset : 0;
  const monitorInner = [
    'LOGFILE="$1"',
    'PID="$2"',
    offset === 0
      ? 'tail -n +1 -F "$LOGFILE" 2>/dev/null &'
      : `tail -c +${offset + 1} -F "$LOGFILE" 2>/dev/null &`,
    'TAILPID=$!',
    `while ${processAlive("$PID")}; do sleep 1; done`,
    'sleep 1',
    'kill "$TAILPID" 2>/dev/null || true',
    'wait "$TAILPID" 2>/dev/null || true',
  ].join("\n");
  return `sh -c ${shellQuote(monitorInner)} _ ${shellQuote(logFile)} ${shellQuote(String(pid))}`;
}

/** Sentinel exit code: SSH monitoring was lost but the nohup process likely continues on the remote. */
export const EXIT_MONITORING_LOST = -2;

/** Sentinel exit code: remote temp files are gone (e.g. server rebooted and /tmp was cleared). */
export const EXIT_FILES_GONE = -3;

/** Sentinel exit code: the dashboard requested cancellation of the command. */
export const EXIT_CANCELLED = -4;

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /**
   * Stdout with its secrets, if `keepRawOutput` was set and the command ended.
   * Only for parsing: a secret can match ordinary text, such as a container name,
   * and masking would change it. Never show, log or store this.
   */
  rawStdout?: string;
  /** Like `rawStdout`, for stderr. */
  rawStderr?: string;
}

export interface PersistentCommandResult extends CommandResult {
  /** Set when exitCode === EXIT_MONITORING_LOST; contains remote process info for reconnection. */
  persistentInfo?: PersistentCommandInfo;
}

export interface PersistentCommandInfo {
  pid: number;
  logFile: string;
  exitFile: string;
  scriptFile?: string;
  /** The addresses of the hops it was started over. Missing if an older version started it. */
  route?: string;
}

interface SSHConnectionError extends Error {
  level?: string;
  description?: string;
  debugRef?: string;
  serverBanner?: string;
}

export function isSSHAuthenticationError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "level" in error && error.level === "client-authentication";
}

const MAX_SERVER_BANNER_LENGTH = 1000;

/**
 * Normalize a USERAUTH_BANNER for display: keep line breaks, drop terminal
 * escape sequences and other control characters, redact secrets, and cap the
 * length so a misbehaving server cannot flood the UI.
 */
export function normalizeServerBanner(message: unknown): string | undefined {
  if (typeof message !== "string") return undefined;
  const normalized = sanitizeOutput(
    message
      .replace(/\r\n?/g, "\n")
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
  ).trim();
  if (!normalized) return undefined;
  return normalized.length > MAX_SERVER_BANNER_LENGTH
    ? `${normalized.slice(0, MAX_SERVER_BANNER_LENGTH)}…`
    : normalized;
}

export function buildAuthenticationTimeoutMessage(timeoutSeconds: number): string {
  return `Authentication did not complete within ${timeoutSeconds}s. The SSH handshake succeeded, but the server never accepted or rejected the login.`;
}

function getSSHErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message || String(err) : String(err);
}

function appendConnectionError(stderr: string, message: string): string {
  return stderr ? `${stderr}\n${message}` : message;
}

export interface TestConnectionResult {
  success: boolean;
  message: string;
  debugRef?: string;
  serverBanner?: string;
  hostKeyChallenges?: ApprovedHostKeyInput[];
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function isLoopbackHost(hostname: unknown): hostname is string {
  return typeof hostname === "string" && LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

export function buildTestConnectionFailureMessage(
  system: Record<string, unknown>,
  err: SSHConnectionError
): string {
  const baseMessage = `Connection failed: ${sanitizeOutput(err.message || String(err))}`;
  const hasProxyJump = typeof system.proxyJumpSystemId === "number";
  if (!hasProxyJump || !isLoopbackHost(system.hostname)) {
    return baseMessage;
  }

  const rawMessage = err.message || String(err);
  if (!/channel open failure/i.test(rawMessage)) {
    return baseMessage;
  }

  return `${baseMessage}. With Proxy Jump enabled, ${system.hostname} is resolved from the jump host. Use a host or IP that the jump host can reach instead of loopback.`;
}

interface ResolvedSSHHop extends Record<string, unknown> {
  systemId?: number;
  role: "jump" | "target";
  name?: string;
  hostname: string;
  port: number;
  username: string;
  authType: "password" | "key";
  credentialId?: number;
  hostKeyVerificationEnabled: boolean;
  trustedHostKey?: string | null;
}

export class HostKeyVerificationError extends Error {
  challenges: ApprovedHostKeyInput[];

  constructor(challenges: ApprovedHostKeyInput[]) {
    super(
      challenges.some((challenge) => challenge.fingerprintSha256)
        ? "SSH host key approval required"
        : "SSH host key verification failed"
    );
    this.name = "HostKeyVerificationError";
    this.challenges = challenges;
  }
}

/** Whether two stored settings are equal, in whatever order their keys were saved. */
function isSameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "string" || typeof b !== "string") return false;
  try {
    return isDeepStrictEqual(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
}

/**
 * The connection was not tried, or leads to another machine than the one it was meant for.
 * Either way, this tells nothing about whether that one is reachable.
 */
export class ConnectionSettingsChangedError extends Error {
  constructor() {
    super("The connection settings of this system or its jump host changed in the meantime. Try again.");
    this.name = "ConnectionSettingsChangedError";
  }
}

/** The end of a persistent command's output that is not shown until the command's result was read. */
interface HeldBackOutput {
  /** What may be the start of a secret. Counted as read, so it is carried over on a reconnect. */
  pending: string;
  /**
   * Stands for the bytes of a cut-off character. They do not count as read, so
   * a reconnect reads the character again from its first byte.
   */
  cutOff: string;
}

const NOTHING_HELD_BACK: HeldBackOutput = { pending: "", cutOff: "" };

export class SSHConnectionManager {
  private maxConcurrent: number;
  private currentConnections = 0;
  private queue: Array<() => void> = [];
  private defaultTimeout: number;
  private defaultCmdTimeout: number;
  private encryptor: CredentialEncryptor;
  private chainedConnections = new WeakMap<Client, Client[]>();
  private routes = new WeakMap<Client, string>();
  /**
   * What monitoring has read of each persistent command. `pending` is the
   * start of a secret that the redactor still held when monitoring was lost;
   * the resumed monitor continues from it, so neither half is shown unmasked.
   */
  private persistentOutput = new WeakMap<PersistentCommandInfo, { bytes: number; text: string } & HeldBackOutput>();

  constructor(
    maxConcurrent: number,
    defaultTimeout: number,
    defaultCmdTimeout: number,
    encryptor: CredentialEncryptor
  ) {
    this.maxConcurrent = maxConcurrent;
    this.defaultTimeout = defaultTimeout;
    this.defaultCmdTimeout = defaultCmdTimeout;
    this.encryptor = encryptor;
  }

  getRuntimeConfig(): {
    maxConcurrent: number;
    defaultTimeout: number;
    defaultCmdTimeout: number;
  } {
    return {
      maxConcurrent: this.maxConcurrent,
      defaultTimeout: this.defaultTimeout,
      defaultCmdTimeout: this.defaultCmdTimeout,
    };
  }

  updateRuntimeConfig(
    maxConcurrent: number,
    defaultTimeout: number,
    defaultCmdTimeout: number
  ): void {
    this.maxConcurrent = maxConcurrent;
    this.defaultTimeout = defaultTimeout;
    this.defaultCmdTimeout = defaultCmdTimeout;
    this.drainQueue();
  }

  private drainQueue(): void {
    while (this.currentConnections < this.maxConcurrent) {
      const next = this.queue.shift();
      if (!next) break;
      this.currentConnections++;
      next();
    }
  }

  private async acquireSemaphore(): Promise<void> {
    if (this.currentConnections < this.maxConcurrent) {
      this.currentConnections++;
      return;
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  private releaseSemaphore(): void {
    this.currentConnections--;
    this.drainQueue();
  }

  async connect(
    system: Record<string, unknown>,
    context: SSHConnectContext = {}
  ): Promise<Client> {
    await this.acquireSemaphore();

    const clients: Client[] = [];

    try {
      // No await between these two, so what was validated is what gets connected.
      context.beforeConnect?.();
      const chain = this.resolveChain(system, context);
      let forwardClient: Client | null = null;

      for (const [index, hop] of chain.entries()) {
        const sock = forwardClient
          ? await this.openForwardStream(forwardClient, hop.hostname, hop.port)
          : undefined;
        // An untrusted hop must be approved before authenticating or opening
        // a tunnel through it. Discover subsequent keys on the next attempt.
        const client = await this.connectSingleHop(hop, index, chain.length, context, sock);
        clients.push(client);
        forwardClient = client;
      }

      const leaf = clients.at(-1);
      if (!leaf) {
        throw new Error("SSH connection chain resolved to no hops");
      }
      this.chainedConnections.set(leaf, clients);
      this.routes.set(leaf, JSON.stringify(chain.map((hop) => [hop.hostname, hop.port])));
      return leaf;
    } catch (error) {
      for (const client of clients.reverse()) {
        try {
          client.end();
        } catch {}
      }
      this.releaseSemaphore();
      throw error;
    }
  }

  /**
   * The jump hosts are looked up now, but a saved system may have been read long before it
   * got its slot. One that verified its host key back then still does, with the key it had,
   * so another machine cannot answer. Without that, its login and secrets could go through
   * a jump host that was moved only because the system no longer stood in the way.
   */
  private withCurrentTargetSettings(system: Record<string, unknown>): Record<string, unknown> {
    // Unsaved settings have no ID. A direct connection looks up no other system.
    if (typeof system.id !== "number" || typeof system.proxyJumpSystemId !== "number") return system;
    if (system.hostKeyVerificationEnabled !== 0) return system;
    const current = getSystem(system.id);
    if (
      !current ||
      current.hostname !== system.hostname ||
      current.port !== system.port ||
      current.credentialId !== system.credentialId ||
      current.proxyJumpSystemId !== system.proxyJumpSystemId ||
      !isSameJson(current.pkgManagerSecretRefs, system.pkgManagerSecretRefs)
    ) {
      throw new ConnectionSettingsChangedError();
    }
    return {
      ...system,
      hostKeyVerificationEnabled: current.hostKeyVerificationEnabled,
      trustedHostKey: current.trustedHostKey,
    };
  }

  private resolveChain(
    system: Record<string, unknown>,
    context: SSHConnectContext
  ): ResolvedSSHHop[] {
    const chain: ResolvedSSHHop[] = [];
    const seen = new Set<number>();
    if (context.systemId) seen.add(context.systemId);
    system = this.withCurrentTargetSettings(system);

    const target: ResolvedSSHHop = {
      ...system,
      systemId: context.systemId ?? (typeof system.id === "number" ? system.id : undefined),
      role: "target",
      hostname: String(system.hostname || ""),
      port:
        typeof system.port === "number" && Number.isInteger(system.port) && system.port > 0
          ? system.port
          : 22,
      username: String(system.username || ""),
      authType: system.authType === "key" ? "key" : "password",
      credentialId:
        typeof system.credentialId === "number" ? system.credentialId : undefined,
      hostKeyVerificationEnabled:
        system.hostKeyVerificationEnabled === undefined
          ? true
          : system.hostKeyVerificationEnabled === true ||
            system.hostKeyVerificationEnabled === 1,
      trustedHostKey:
        typeof system.trustedHostKey === "string" ? system.trustedHostKey : null,
    };
    chain.push(target);

    let currentProxyJumpId =
      typeof system.proxyJumpSystemId === "number"
        ? system.proxyJumpSystemId
        : null;

    while (currentProxyJumpId) {
      if (seen.has(currentProxyJumpId)) {
        throw new Error("ProxyJump configuration contains a cycle.");
      }
      if (chain.length > MAX_PROXY_JUMP_DEPTH) {
        throw new Error(
          `ProxyJump chain exceeds the maximum depth of ${MAX_PROXY_JUMP_DEPTH}.`
        );
      }
      seen.add(currentProxyJumpId);

      const hop = getSystem(currentProxyJumpId);
      if (!hop) {
        throw new Error("Selected ProxyJump system does not exist.");
      }

      chain.push({
        ...hop,
        systemId: hop.id,
        role: "jump",
        hostname: hop.hostname,
        port: hop.port,
        username: hop.username,
        authType: hop.authType === "key" ? "key" : "password",
        credentialId: hop.credentialId ?? undefined,
        hostKeyVerificationEnabled: hop.hostKeyVerificationEnabled === 1,
        trustedHostKey: hop.trustedHostKey,
      });
      currentProxyJumpId = hop.proxyJumpSystemId ?? null;
    }

    return chain.reverse().map((hop, index, hops) => ({
      ...hop,
      role: index === hops.length - 1 ? "target" : "jump",
    }));
  }

  private buildConnectionConfig(
    hop: ResolvedSSHHop,
    credential: ResolvedSystemCredential | null
  ): Record<string, unknown> {
    // Only legacy systems without a credential reference use inline secrets.
    const auth = credential ?? hop;
    const connectConfig: Record<string, unknown> = {
      host: hop.hostname,
      port: hop.port,
      username: auth.username,
      readyTimeout: this.defaultTimeout * 1000,
    };

    if (credential?.kind === "certificate") {
      const key = buildSshCertificateParsedKey(credential);
      if (!key) throw new Error("Invalid SSH certificate or private key. Check the assigned credential.");
      connectConfig.authHandler = [
        { type: "publickey", username: credential.username, key } satisfies PublicKeyAuthMethod,
      ];
    } else if (auth.authType === "password" && typeof auth.encryptedPassword === "string") {
      connectConfig.password = this.encryptor.decrypt(auth.encryptedPassword);
    } else if (auth.authType === "key" && typeof auth.encryptedPrivateKey === "string") {
      connectConfig.privateKey = this.encryptor.decrypt(auth.encryptedPrivateKey);
      if (typeof auth.encryptedKeyPassphrase === "string" && auth.encryptedKeyPassphrase) {
        connectConfig.passphrase = this.encryptor.decrypt(auth.encryptedKeyPassphrase);
      }
    }

    return connectConfig;
  }

  private findApprovedHostKey(
    hop: ResolvedSSHHop,
    context: SSHConnectContext
  ): ApprovedHostKeyInput | undefined {
    return context.approvedHostKeys?.find((approvedHostKey) =>
      approvedHostKey.role === hop.role &&
      approvedHostKey.host === hop.hostname &&
      approvedHostKey.port === hop.port &&
      (approvedHostKey.systemId ?? null) === (hop.systemId ?? null)
    );
  }

  private createHostKeyChallenge(
    hop: ResolvedSSHHop,
    key: Buffer,
    reason: "missing" | "mismatch"
  ): ApprovedHostKeyInput {
    const parsedKey = utils.parseKey(key);
    const algorithm =
      parsedKey instanceof Error ? "unknown" : parsedKey.type;
    const fingerprintSha256 = `SHA256:${createHash("sha256")
      .update(key)
      .digest("base64")
      .replace(/=+$/g, "")}`;

    return {
      systemId: hop.systemId,
      role: hop.role,
      host: hop.hostname,
      port: hop.port,
      algorithm,
      fingerprintSha256,
      rawKey: key.toString("base64"),
    };
  }

  private autoApproveHostKey(
    hop: ResolvedSSHHop,
    key: Buffer,
    reason: "missing" | "mismatch"
  ): void {
    const challenge = this.createHostKeyChallenge(hop, key, reason);
    const stored = hop.systemId ? getSystem(hop.systemId) : undefined;
    // Only persist for a saved system whose stored address is the one being
    // reached; an unsaved or edited-but-not-saved address is trusted for this
    // connection only.
    const persisted =
      !!stored && stored.hostname === hop.hostname && stored.port === hop.port;
    if (persisted) {
      try {
        persistTrustedHostKey(stored.id, challenge);
      } catch (error) {
        logger.warn("Failed to persist auto-approved SSH host key", {
          systemId: stored.id,
          error: getSSHErrorMessage(error),
        });
      }
    }
    logger.warn("SSH host key auto-approved (LUDASH_TEST_AUTO_APPROVE_HOST_KEYS)", {
      systemId: hop.systemId,
      hopRole: hop.role,
      host: hop.hostname,
      port: hop.port,
      reason,
      algorithm: challenge.algorithm,
      fingerprintSha256: challenge.fingerprintSha256,
      persisted,
    });
  }

  private async connectSingleHop(
    hop: ResolvedSSHHop,
    hopIndex: number,
    hopCount: number,
    context: SSHConnectContext,
    sock?: ClientChannel
  ): Promise<Client> {
    const attemptId = randomUUID();
    const startedAt = Date.now();
    const credential = hop.credentialId === undefined ? null : resolveSystemCredential(hop.credentialId);
    if (hop.credentialId !== undefined && !credential) {
      throw new Error("The assigned credential is missing or invalid for SSH. Check it in Edit System.");
    }
    if (credential && credential.username !== hop.username && hop.systemId) {
      // Older databases can contain a username change that conflicts with
      // another system. Don't silently run maintenance on the same login twice.
      assertSystemConnectionIsUnique({
        hostname: hop.hostname,
        port: hop.port,
        username: credential.username,
        proxyJumpSystemId: typeof hop.proxyJumpSystemId === "number" ? hop.proxyJumpSystemId : null,
        excludeSystemId: hop.systemId,
      });
    }
    const conn = new SshClient();
    const connectConfig = this.buildConnectionConfig(hop, credential);
    const meta = buildSSHAttemptLogMeta(
      credential ? { ...hop, username: credential.username, authType: credential.authType } : hop,
      context,
      connectConfig
    );
    const approvedHostKey = this.findApprovedHostKey(hop, context);
    let hostKeyError: HostKeyVerificationError | null = null;

    connectConfig.readyTimeout = this.defaultTimeout * 1000;
    if (sock) {
      connectConfig.sock = sock;
    }

    connectConfig.hostVerifier = (key: Buffer) => {
      if (!hop.hostKeyVerificationEnabled) return true;

      const currentKey = key.toString("base64");
      const expectedKey = approvedHostKey?.rawKey || hop.trustedHostKey;
      if (expectedKey && expectedKey === currentKey) return true;

      if (isHostKeyAutoApproveEnabled()) {
        this.autoApproveHostKey(hop, key, expectedKey ? "mismatch" : "missing");
        return true;
      }

      hostKeyError = new HostKeyVerificationError([
        this.createHostKeyChallenge(
          hop,
          key,
          expectedKey ? "mismatch" : "missing"
        ),
      ]);
      return false;
    };

    const debugHook = createSafeSshDebugHook(logger, attemptId);
    if (debugHook) {
      connectConfig.debug = debugHook;
    }

    logger.debug("SSH connect attempt started", {
      attemptId,
      hopIndex: hopIndex + 1,
      hopCount,
      hopRole: hop.role,
      ...meta,
    });

    return new Promise<Client>((resolve, reject) => {
      // ssh2 emits "handshake" once key exchange and host-key verification
      // succeeded; a readyTimeout after that means authentication stalled.
      let handshakeCompleted = false;
      // Servers such as Tailscale SSH in "check" mode explain a held login
      // (e.g. with a re-authentication URL) only via a USERAUTH_BANNER.
      const bannerParts: string[] = [];
      const onHandshake = () => {
        handshakeCompleted = true;
      };
      const onBanner = (message: string) => {
        bannerParts.push(message);
      };
      const removeAttemptListeners = () => {
        conn.removeListener("handshake", onHandshake);
        conn.removeListener("banner", onBanner);
      };

      // Node exits on an "error" event nobody listens to, and ssh2 can emit
      // another one after the attempt is settled: when the socket closes after a
      // timeout or a reset, it adds "Connection lost before handshake".
      const logLateErrors = (msg: string) => {
        conn.on("error", (err: SSHConnectionError) => {
          logger.debug(msg, {
            attemptId,
            hopIndex: hopIndex + 1,
            hopCount,
            hopRole: hop.role,
            errorLevel: err.level,
            errorDescription: err.description
              ? sanitizeOutput(err.description)
              : undefined,
            error: sanitizeOutput(getSSHErrorMessage(err)),
          });
        });
      };

      const onReady = () => {
        removeAttemptListeners();
        conn.removeListener("error", onError);
        logLateErrors("SSH client error after connection ready");
        logger.debug("SSH connect attempt succeeded", {
          attemptId,
          hopIndex: hopIndex + 1,
          hopCount,
          hopRole: hop.role,
          elapsedMs: Date.now() - startedAt,
          ...meta,
        });
        resolve(conn);
      };

      const onError = (err: SSHConnectionError) => {
        removeAttemptListeners();
        logLateErrors("SSH client error after failed connect attempt");
        conn.removeListener("ready", onReady);
        err.debugRef = attemptId;
        if (err.level === "client-timeout" && handshakeCompleted) {
          err.message = buildAuthenticationTimeoutMessage(
            Number(connectConfig.readyTimeout) / 1000
          );
        }
        const serverBanner = normalizeServerBanner(bannerParts.join("\n"));
        if (serverBanner) {
          err.serverBanner = serverBanner;
        }
        logger.warn("SSH connect attempt failed", {
          attemptId,
          hopIndex: hopIndex + 1,
          hopCount,
          hopRole: hop.role,
          elapsedMs: Date.now() - startedAt,
          ...meta,
          handshakeCompleted,
          // Banner text can carry one-time login links, so only log presence.
          hasServerBanner: !!serverBanner,
          errorLevel: err.level,
          errorDescription: err.description
            ? sanitizeOutput(err.description)
            : undefined,
          error: sanitizeOutput(err.message || String(err)),
        });
        reject(hostKeyError ?? err);
      };

      conn.once("handshake", onHandshake);
      conn.on("banner", onBanner);
      conn.once("ready", onReady);
      conn.once("error", onError);
      conn.connect(connectConfig as Parameters<Client["connect"]>[0]);
    });
  }

  private openForwardStream(
    conn: Client,
    host: string,
    port: number
  ): Promise<ClientChannel> {
    const timeoutSeconds = this.defaultTimeout;
    return new Promise((resolve, reject) => {
      let settled = false;
      // The jump host's sshd answers the channel open only once its own TCP
      // connect to the target finishes. A firewall that drops packets keeps
      // that pending for minutes, so bound it like any other connect.
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const error: SSHConnectionError = new Error(
          `Jump host could not reach ${host}:${port} within ${timeoutSeconds}s. Check that the jump host can connect to this address.`
        );
        error.level = "client-timeout";
        reject(error);
      }, timeoutSeconds * 1000);
      conn.forwardOut("127.0.0.1", 0, host, port, (err, stream) => {
        if (settled) {
          // The attempt already timed out; close a late channel.
          stream?.close();
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (err || !stream) {
          reject(err ?? new Error("Failed to open ProxyJump forward stream"));
          return;
        }
        resolve(stream);
      });
    });
  }

  disconnect(conn: Client): void {
    const chain = this.chainedConnections.get(conn) ?? [conn];
    this.chainedConnections.delete(conn);
    for (const client of [...chain].reverse()) {
      try {
        client.end();
      } catch {}
    }
    this.releaseSemaphore();
  }

  async runCommand(
    conn: Client,
    command: string,
    timeout?: number,
    sudoPassword?: string,
    onData?: (chunk: string, stream: "stdout" | "stderr") => void,
    signal?: AbortSignal | null,
    options?: RunCommandOptions
  ): Promise<CommandResult> {
    const secretInput = activeSecretInput(options?.secretInput);
    return this.execCommand(
      conn,
      secretInput ? secretInput.preamble() + command : command,
      timeout,
      // Secrets first: the preamble consumes them before sudo -S reads the password.
      (secretInput?.stdinPrefix() ?? "") + (sudoPassword ? sudoPassword + "\n" : ""),
      onData,
      signal,
      secretInput,
      options?.keepRawOutput
    );
  }

  private execCommand(
    conn: Client,
    command: string,
    timeout: number | undefined,
    stdinData: string,
    onData: ((chunk: string, stream: "stdout" | "stderr") => void) | undefined,
    signal: AbortSignal | null | undefined,
    secretInput: SecretInput | null,
    keepRawOutput = false
  ): Promise<CommandResult> {
    const cmdTimeout = timeout || this.defaultCmdTimeout;
    const wrappedCommand = wrapRemoteCommand(command);
    const stdoutRedactor = secretInput?.createRedactor() ?? null;
    const stderrRedactor = secretInput?.createRedactor() ?? null;
    const stdoutDecoder = new Utf8StreamDecoder();
    const stderrDecoder = new Utf8StreamDecoder();

    return new Promise<CommandResult>((resolve) => {
      let settled = false;
      let stdout = "";
      let rawStdout = "";
      let stderr = "";
      let rawStderr = "";
      let stream: ClientChannel | null = null;
      let timer: ReturnType<typeof setTimeout>;

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        conn.removeListener("error", onConnectionError);
        conn.removeListener("close", onConnectionClose);
        conn.removeListener("end", onConnectionEnd);
      };

      const flushOutput = () => {
        const rawOut = stdoutDecoder.flush();
        const rawErr = stderrDecoder.flush();
        if (keepRawOutput) {
          rawStdout += rawOut;
          rawStderr += rawErr;
        }
        const restOut = stdoutRedactor ? stdoutRedactor.push(rawOut) + stdoutRedactor.flush() : rawOut;
        const restErr = stderrRedactor ? stderrRedactor.push(rawErr) + stderrRedactor.flush() : rawErr;
        stdout += restOut;
        stderr += restErr;
        return { restOut, restErr };
      };

      const settle = (result: CommandResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onConnectionError = (err: SSHConnectionError) => {
        flushOutput();
        settle({
          stdout,
          stderr: appendConnectionError(stderr, getSSHErrorMessage(err)),
          exitCode: -1,
        });
      };

      const onConnectionClose = () => {
        flushOutput();
        settle({
          stdout,
          stderr: appendConnectionError(stderr, "SSH connection closed"),
          exitCode: -1,
        });
      };

      const onConnectionEnd = () => {
        flushOutput();
        settle({
          stdout,
          stderr: appendConnectionError(stderr, "SSH connection ended"),
          exitCode: -1,
        });
      };

      const onAbort = () => {
        try {
          stream?.close();
        } catch {
          try {
            stream?.end();
          } catch {}
        }
        flushOutput();
        settle({
          stdout,
          stderr: appendConnectionError(stderr, "Operation cancelled"),
          exitCode: EXIT_CANCELLED,
        });
      };

      timer = setTimeout(() => {
        try {
          stream?.close();
        } catch {}
        settle({
          stdout: "",
          stderr: `Command timed out after ${cmdTimeout}s`,
          exitCode: -1,
        });
      }, cmdTimeout * 1000);

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      conn.on("error", onConnectionError);
      conn.once("close", onConnectionClose);
      conn.once("end", onConnectionEnd);

      conn.exec(wrappedCommand, (err, execStream) => {
        if (err) {
          settle({ stdout: "", stderr: String(err), exitCode: -1 });
          return;
        }

        stream = execStream;
        if (settled) {
          try {
            stream.close();
          } catch {}
          return;
        }
        stream.on("data", (data: Buffer) => {
          const raw = stdoutDecoder.push(data);
          if (keepRawOutput) rawStdout += raw;
          const text = stdoutRedactor ? stdoutRedactor.push(raw) : raw;
          stdout += text;
          if (text) onData?.(text, "stdout");
        });
        stream.stderr.on("data", (data: Buffer) => {
          const raw = stderrDecoder.push(data);
          if (keepRawOutput) rawStderr += raw;
          const text = stderrRedactor ? stderrRedactor.push(raw) : raw;
          stderr += text;
          if (text) onData?.(text, "stderr");
        });
        stream.on("close", (code: number | null) => {
          if (!settled) {
            const { restOut, restErr } = flushOutput();
            if (restOut) onData?.(restOut, "stdout");
            if (restErr) onData?.(restErr, "stderr");
          }
          settle({ stdout, stderr, exitCode: code ?? 0, ...(keepRawOutput ? { rawStdout, rawStderr } : {}) });
        });

        // Always close stdin so non-interactive commands cannot block on prompts.
        if (stdinData) {
          stream.end(stdinData);
        } else {
          stream.end();
        }
      });
    });
  }

  /**
   * Run a command via nohup so it survives SSH disconnection.
   * Output is streamed from a remote log file using a BusyBox-compatible
   * tail/kill loop, so it works on Alpine as well as GNU coreutils systems.
   * Fails fast if nohup setup cannot be started.
   */
  async runPersistentCommand(
    conn: Client,
    command: string,
    timeout?: number,
    sudoPassword?: string,
    onData?: (chunk: string, stream: "stdout" | "stderr") => void,
    options?: {
      signal?: AbortSignal | null;
      onPersistentInfo?: (info: PersistentCommandInfo) => void;
      secretInput?: SecretInput | null;
    }
  ): Promise<PersistentCommandResult> {
    const cmdTimeout = timeout || this.defaultCmdTimeout;
    const signal = options?.signal ?? null;
    if (signal?.aborted) {
      return { stdout: "", stderr: "Operation cancelled", exitCode: EXIT_CANCELLED };
    }
    const secretInput = activeSecretInput(options?.secretInput);
    const { setupCmd, useSudoStdin } = buildPersistentSetupCommand(
      command,
      !!sudoPassword,
      secretInput?.preamble() ?? ""
    );

    // Setup is short and is not cancelled midway: the command may already have
    // started by then, and only setup's output says which process to stop.
    // Collected separately because a timeout discards the result's output, and
    // that output is the only proof that the command started.
    let streamedSetupOutput = "";
    const onSetupData = (chunk: string, stream: "stdout" | "stderr") => {
      if (stream === "stdout") streamedSetupOutput += chunk;
    };

    // The setup command forwards its stdin into the script's FIFO, so the
    // secrets (and then the sudo password) reach the preamble in order.
    const setupResult = secretInput
      ? await this.execCommand(
          conn,
          setupCmd,
          30,
          secretInput.stdinPrefix() + (useSudoStdin && sudoPassword ? sudoPassword + "\n" : ""),
          onSetupData,
          null,
          secretInput
        )
      : await this.runCommand(
          conn,
          setupCmd,
          30,
          useSudoStdin ? sudoPassword : undefined,
          onSetupData
        );
    const setupStdout = setupResult.stdout || streamedSetupOutput;
    const info = this.parseNohupOutput(setupStdout);
    // A setup cut short only counts if the whole line arrived, because a
    // truncated path would make the monitor follow the wrong file.
    const launchLineComplete = setupResult.exitCode === 0 || /LUDASH_BG [^\n]*\n/.test(setupStdout);

    if (!info || !launchLineComplete) {
      logger.warn("SSH nohup setup failed", {
        error: sanitizeOutput(setupResult.stderr || setupStdout),
      });
      return {
        stdout: setupStdout,
        stderr:
          setupResult.stderr ||
          "Failed to start SSH-safe background command",
        exitCode: setupResult.exitCode || -1,
      };
    }

    info.route = this.routes.get(conn);
    options?.onPersistentInfo?.(info);

    if (setupResult.exitCode !== 0) {
      logger.warn("SSH nohup setup ended early after starting the command", {
        error: sanitizeOutput(setupResult.stderr),
      });
      return {
        stdout: "",
        stderr:
          "SSH connection lost right after starting the command. The process continues on the remote system under nohup.",
        exitCode: EXIT_MONITORING_LOST,
        persistentInfo: info,
      };
    }

    if (signal?.aborted) {
      return this.stopPersistentCommand(conn, info, "");
    }

    const tailResult = await this.runTailMonitor(
      conn,
      info.logFile,
      info.pid,
      cmdTimeout,
      onData,
      signal,
      0,
      secretInput
    );
    this.persistentOutput.set(info, {
      bytes: tailResult.bytesRead,
      text: tailResult.stdout,
      pending: tailResult.pending,
      cutOff: tailResult.cutOff,
    });

    if (tailResult.cancelled) {
      return this.stopPersistentCommand(conn, info, tailResult.stdout);
    }

    if (tailResult.monitoringLost) {
      return {
        stdout: tailResult.stdout,
        stderr:
          "SSH connection lost during monitoring. The upgrade process continues on the remote system under nohup.",
        exitCode: EXIT_MONITORING_LOST,
        persistentInfo: info,
      };
    }

    // Phase 3: Read exit code from the exit file
    const exitCode = await this.readFinalExitCode(conn, info);
    if (exitCode === null) {
      return {
        stdout: tailResult.stdout,
        stderr:
          "The command's result could not be read. It may still be running.",
        exitCode: EXIT_MONITORING_LOST,
        persistentInfo: info,
      };
    }

    // Phase 4: Cleanup temp files. Callers often disconnect right after this
    // returns, which would kill a cleanup still in flight and leave output behind.
    await this.runCommand(
      conn,
      `rm -f "${info.logFile}" "${info.exitFile}"`,
      10
    ).catch(() => {});

    return {
      stdout: tailResult.stdout + this.releaseHeldBack(tailResult, secretInput, onData),
      stderr: "",
      exitCode,
    };
  }

  /**
   * Shows what was held back, once the command has ended and its result was
   * read: it is the end of the output, not the start of a secret or character
   * that a later read could complete.
   */
  private releaseHeldBack(
    { pending, cutOff }: HeldBackOutput,
    secretInput: SecretInput | null,
    onData: ((chunk: string, stream: "stdout" | "stderr") => void) | undefined,
  ): string {
    const rest = secretInput ? secretInput.redact(pending + cutOff) : pending + cutOff;
    if (rest) onData?.(rest, "stdout");
    return rest;
  }

  /**
   * Returns null when the connection failed, which says nothing about the
   * command. An exit file that was read but holds no number gives -1.
   */
  private async readExitCode(conn: Client, info: PersistentCommandInfo): Promise<number | null> {
    const result = await this.runCommand(conn, `cat "${info.exitFile}" 2>/dev/null`, 10).catch(() => null);
    if (!result || result.exitCode === -1) return null;
    const exitCode = parseInt(result.stdout.trim(), 10);
    return isNaN(exitCode) ? -1 : exitCode;
  }

  /** Null when that cannot be told, such as after a failed connection. */
  private async getRemoteFileState(conn: Client, path: string): Promise<"exists" | "gone" | null> {
    const result = await this.runCommand(conn, `test -f "${path}" && echo "exists" || echo "gone"`, 10);
    const state = result.stdout.trim();
    return result.exitCode === 0 && (state === "exists" || state === "gone") ? state : null;
  }

  /** "survivors" are children that outlived the command itself. Null when the state cannot be told. */
  private async getPersistentState(
    conn: Client,
    info: PersistentCommandInfo,
  ): Promise<"alive" | "survivors" | "dead" | null> {
    const result = await this.runCommand(conn, buildPersistentStateCommand(info), 10).catch(() => null);
    const state = result?.stdout.trim();
    return result?.exitCode === 0 && (state === "alive" || state === "survivors" || state === "dead") ? state : null;
  }

  /**
   * The exit code of a command that is no longer running. One that was killed leaves
   * none, but its children may go on, so -1 is only returned once they have ended too.
   * Until then, and when the connection failed, this returns null.
   */
  private async readFinalExitCode(conn: Client, info: PersistentCommandInfo): Promise<number | null> {
    const exitCode = await this.readExitCode(conn, info);
    if (exitCode !== -1) return exitCode;
    return await this.getPersistentState(conn, info) === "dead" ? -1 : null;
  }

  private parseNohupOutput(stdout: string): PersistentCommandInfo | null {
    const match = stdout.match(
      /LUDASH_BG PID=(\d+) LOG=(\S+) EXIT=(\S+)(?: SCRIPT=(\S+))?/
    );
    if (!match) return null;
    return {
      pid: parseInt(match[1], 10),
      logFile: match[2],
      exitFile: match[3],
      scriptFile: match[4],
    };
  }

  /**
   * Only confirm cancellation once the remote process group is gone.
   * Keep the monitoring information when the stop cannot be verified.
   */
  private async stopPersistentCommand(
    conn: Client,
    info: PersistentCommandInfo,
    stdout: string,
  ): Promise<PersistentCommandResult> {
    if (await this.cancelPersistentCommand(conn, info)) {
      this.persistentOutput.delete(info);
      return { stdout, stderr: "Operation cancelled", exitCode: EXIT_CANCELLED };
    }
    return {
      stdout,
      stderr: "Could not confirm that the remote process group stopped. The operation may still be running.",
      exitCode: EXIT_MONITORING_LOST,
      persistentInfo: info,
    };
  }

  /** A failed signal or an inconclusive process listing must preserve the remote files. */
  private async cancelPersistentCommand(
    conn: Client,
    info: PersistentCommandInfo
  ): Promise<boolean> {
    const scriptCleanup = info.scriptFile
      ? ` ${shellQuote(info.scriptFile)}`
      : "";
    const cancelCommand = [
      `PID=${shellQuote(String(info.pid))}`,
      `EXITFILE=${shellQuote(info.exitFile)}`,
      `LOGFILE=${shellQuote(info.logFile)}`,
      'case "$PID" in ""|0|1|*[!0-9]*) exit 1 ;; esac',
      // Check the whole group even after its leader exits. Never acknowledge
      // cancellation while a surviving child can still write to the system.
      `alive() { state=$(${PROCESS_GROUP_STATE}) || exit 1; [ "$state" != dead ]; }`,
      'kill -TERM "-$PID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null || exit 1',
      'i=0',
      'while [ "$i" -lt 5 ] && alive; do i=$((i + 1)); sleep 1; done',
      'if alive; then kill -KILL "-$PID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null || exit 1; sleep 1; fi',
      'if alive; then exit 1; fi',
      'printf "%s" "130" > "$EXITFILE" 2>/dev/null || true',
      `rm -f "$LOGFILE" "$EXITFILE"${scriptCleanup}`,
    ].join("; ");
    const result = await this.runCommand(conn, cancelCommand, 10).catch(() => null);
    return result?.exitCode === 0;
  }

  private runTailMonitor(
    conn: Client,
    logFile: string,
    pid: number,
    timeout: number,
    onData?: (chunk: string, stream: "stdout" | "stderr") => void,
    signal?: AbortSignal | null,
    outputOffset = 0,
    secretInput: SecretInput | null = null,
    /** What the monitor before this one held back, when its command's result was not read. */
    carried: HeldBackOutput = NOTHING_HELD_BACK,
  ): Promise<{ stdout: string; bytesRead: number; monitoringLost: boolean; cancelled: boolean } & HeldBackOutput> {
    const redactor = secretInput?.createRedactor() ?? null;
    const stderrRedactor = secretInput?.createRedactor() ?? null;
    const stdoutDecoder = new Utf8StreamDecoder();
    const stderrDecoder = new Utf8StreamDecoder();
    return new Promise((resolve) => {
      let resolved = false;
      let stream: ClientChannel | null = null;
      let stdout = "";
      let bytesReceived = 0;
      // The start of a secret, so the redactor normally holds all of it back.
      if (carried.pending) {
        const lead = redactor ? redactor.push(carried.pending) : carried.pending;
        if (lead) {
          stdout += lead;
          onData?.(lead, "stdout");
        }
      }
      const finish = (lost: boolean, cancelled = false, discardOutput = false) => {
        if (resolved) return;
        // What the redactor holds back may be the start of a secret. It is not
        // shown here: only once the command's result has been read is the
        // output over. Until then a reconnect may read the rest of the secret,
        // and the monitor that continues needs this to mask it whole.
        const pending = redactor?.flush() ?? "";
        const resultStdout = discardOutput ? "" : stdout;
        const bytesRead = bytesReceived - stdoutDecoder.heldBytes;
        // Without new output, such as when the log is gone, the end is still
        // the one the monitor before this one saw.
        const cutOff = bytesReceived > 0 ? stdoutDecoder.flush() : carried.cutOff;
        resolved = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        conn.removeListener("error", onConnError);
        conn.removeListener("close", onConnClose);
        resolve({ stdout: resultStdout, bytesRead, monitoringLost: lost, cancelled, pending, cutOff });
      };

      const timer = setTimeout(() => {
        finish(true);
      }, timeout * 1000);

      // If the connection itself drops, the process still runs under nohup
      const onConnError = () => finish(true);
      const onConnClose = () => finish(true);
      const onAbort = () => {
        try {
          stream?.close();
        } catch {
          try {
            stream?.end();
          } catch {}
        }
        finish(false, true);
      };
      conn.once("error", onConnError);
      conn.once("close", onConnClose);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      const tailCommand = buildTailMonitorCommand(logFile, pid, outputOffset);
      const onTailOpened = (err: Error | undefined, tailStream: ClientChannel) => {
        if (err) {
          conn.removeListener("error", onConnError);
          conn.removeListener("close", onConnClose);
          finish(true, false, true);
          return;
        }

        stream = tailStream;
        if (resolved) {
          stream.close();
          return;
        }
        stream.on("data", (data: Buffer) => {
          if (resolved) return;
          bytesReceived += data.length;
          const raw = stdoutDecoder.push(data);
          const text = redactor ? redactor.push(raw) : raw;
          stdout += text;
          if (text) onData?.(text, "stdout");
        });
        stream.stderr.on("data", (data: Buffer) => {
          if (resolved) return;
          const raw = stderrDecoder.push(data);
          const text = stderrRedactor ? stderrRedactor.push(raw) : raw;
          if (text) onData?.(text, "stderr");
        });
        stream.on("close", () => {
          conn.removeListener("error", onConnError);
          conn.removeListener("close", onConnClose);
          finish(false);
        });
        stream.on("error", () => {
          conn.removeListener("error", onConnError);
          conn.removeListener("close", onConnClose);
          finish(true);
        });
      };

      // ssh2 throws here instead of calling back once the socket has gone.
      try {
        conn.exec(wrapRemoteCommand(tailCommand), onTailOpened);
      } catch {
        finish(true, false, true);
      }
    });
  }

  /**
   * Resume monitoring a previously-launched persistent command after reconnection.
   * Checks if the remote temp files still exist and either reads the result
   * or re-attaches the tail monitor if the process is still running.
   */
  async resumePersistentCommand(
    conn: Client,
    info: PersistentCommandInfo,
    timeout?: number,
    onData?: (chunk: string, stream: "stdout" | "stderr") => void,
    options?: RunCommandOptions & { signal?: AbortSignal | null }
  ): Promise<PersistentCommandResult> {
    const cmdTimeout = timeout || this.defaultCmdTimeout;
    const secretInput = activeSecretInput(options?.secretInput);
    const redact = (text: string) => secretInput ? secretInput.redact(text) : text;
    const previousOutput = this.persistentOutput.get(info) ?? { bytes: 0, text: "", ...NOTHING_HELD_BACK };
    // These checks report a dropped connection as an exit code, and an empty
    // answer must not be mistaken for a process that has already ended.
    const monitoringLost = (stderr = "SSH connection lost again during monitoring."): PersistentCommandResult => ({
      stdout: previousOutput.text,
      stderr,
      exitCode: EXIT_MONITORING_LOST,
      persistentInfo: info,
    });

    const logState = await this.getRemoteFileState(conn, info.logFile);
    if (!logState) return monitoringLost();
    let exitState = await this.getRemoteFileState(conn, info.exitFile);
    if (!exitState) return monitoringLost();

    // Files are only missing for a reason if this is the machine that had them. With one of
    // them there, it is, whatever its address is now.
    if (logState === "gone" && exitState === "gone" && info.route && this.routes.get(conn) !== info.route) {
      throw new ConnectionSettingsChangedError();
    }

    // A cancelled wrapper may have exited or written its result while a root
    // child is still working. Do not infer a reboot or discard its files. A
    // missing log proves nothing either: something else may have cleaned /tmp.
    let leaderAlive = false;
    if (options?.signal?.aborted || exitState === "gone") {
      const state = await this.getPersistentState(conn, info);
      if (state !== "alive" && state !== "dead") {
        return monitoringLost("Could not confirm that the remote process group stopped. The operation may still be running.");
      }
      leaderAlive = state === "alive";
      if (leaderAlive && exitState === "exists") return monitoringLost();
      if (!leaderAlive && exitState === "gone") {
        // It may have written its result and ended between the two checks.
        exitState = await this.getRemoteFileState(conn, info.exitFile);
        if (!exitState) return monitoringLost();
      }
    }

    if (logState === "gone" && exitState === "gone" && !leaderAlive) {
      return {
        stdout: "",
        stderr: "Remote temp files no longer exist (server likely rebooted).",
        exitCode: EXIT_FILES_GONE,
      };
    }

    if (exitState === "exists") {
      // Process finished — read exit code and remaining output
      const exitCode = await this.readFinalExitCode(conn, info);
      if (exitCode === null) return monitoringLost();

      if (logState === "gone") {
        // The result still counts. Of the output, only what was read before is left.
        this.persistentOutput.delete(info);
        this.runCommand(conn, `rm -f "${info.exitFile}"`, 10).catch(() => {});
        return {
          stdout: previousOutput.text + this.releaseHeldBack(previousOutput, secretInput, onData),
          stderr: "",
          exitCode,
        };
      }

      const logResult = await this.runCommand(
        conn,
        `cat "${info.logFile}" 2>/dev/null`,
        30
      ).catch(() => null);
      // The exit file alone does not mean we read the whole log. Keep the
      // pending prefix and the remote files for another reconnect.
      if (!logResult || logResult.exitCode !== 0 || Buffer.byteLength(logResult.stdout) < previousOutput.bytes) {
        return monitoringLost();
      }
      // The held-back start of a secret is read again with the rest of it.
      const remaining = redact(
        previousOutput.pending + Buffer.from(logResult.stdout).subarray(previousOutput.bytes).toString(),
      );
      if (remaining) onData?.(remaining, "stdout");
      this.persistentOutput.delete(info);

      // Cleanup temp files
      this.runCommand(
        conn,
        `rm -f "${info.logFile}" "${info.exitFile}"`,
        10
      ).catch(() => {});

      return {
        stdout: redact(logResult.stdout),
        stderr: "",
        exitCode,
      };
    }

    if (leaderAlive) {
      // Re-attach tail monitor. Without a log it only waits for the command to end.
      const tailResult = await this.runTailMonitor(
        conn,
        info.logFile,
        info.pid,
        cmdTimeout,
        onData,
        options?.signal,
        previousOutput.bytes,
        secretInput,
        previousOutput,
      );
      const combinedOutput = previousOutput.text + tailResult.stdout;
      this.persistentOutput.set(info, {
        bytes: previousOutput.bytes + tailResult.bytesRead,
        text: combinedOutput,
        pending: tailResult.pending,
        cutOff: tailResult.cutOff,
      });

      if (tailResult.cancelled) {
        return this.stopPersistentCommand(conn, info, combinedOutput);
      }

      if (tailResult.monitoringLost) {
        return {
          stdout: combinedOutput,
          stderr: "SSH connection lost again during monitoring.",
          exitCode: EXIT_MONITORING_LOST,
          persistentInfo: info,
        };
      }

      // Process finished — read exit code
      const exitCode = await this.readFinalExitCode(conn, info);
      if (exitCode === null) {
        return {
          stdout: combinedOutput,
          stderr: "SSH connection lost again during monitoring.",
          exitCode: EXIT_MONITORING_LOST,
          persistentInfo: info,
        };
      }

      // Cleanup
      this.runCommand(
        conn,
        `rm -f "${info.logFile}" "${info.exitFile}"`,
        10
      ).catch(() => {});

      return {
        stdout: combinedOutput + this.releaseHeldBack(tailResult, secretInput, onData),
        stderr: "",
        exitCode,
      };
    }

    // PID is dead but no exit file — the process was likely killed during
    // a system shutdown/reboot before it could write the exit code.
    // Treat the same as EXIT_FILES_GONE so the caller infers from update count.

    // Cleanup
    this.runCommand(
      conn,
      `rm -f "${info.logFile}" "${info.exitFile}"`,
      10
    ).catch(() => {});

    return {
      stdout: "",
      stderr: "Process was terminated without writing exit code (likely killed during reboot).",
      exitCode: EXIT_FILES_GONE,
    };
  }

  async testConnection(
    system: Record<string, unknown>,
    context: SSHConnectContext = {}
  ): Promise<TestConnectionResult> {
    let conn: Client | null = null;
    try {
      conn = await this.connect(system, context);
      const result = await this.runCommand(conn, "echo ok", 10);
      if (result.exitCode === 0 && result.stdout.includes("ok")) {
        return { success: true, message: "Connection successful" };
      }
      return {
        success: false,
        message: `Unexpected response: ${result.stderr || result.stdout}`,
      };
    } catch (e: unknown) {
      if (e instanceof HostKeyVerificationError) {
        return {
          success: false,
          message: e.challenges.some((challenge) => challenge.rawKey)
            ? "SSH host key approval required"
            : "SSH host key verification failed",
          hostKeyChallenges: e.challenges,
        };
      }
      const err = e as SSHConnectionError;
      if (isSSHAuthenticationError(err)) {
        return {
          success: false,
          message: "Permission denied (check credentials)",
          debugRef: err.debugRef,
          serverBanner: err.serverBanner,
        };
      }
      return {
        success: false,
        message: buildTestConnectionFailureMessage(system, err),
        debugRef: err.debugRef,
        serverBanner: err.serverBanner,
      };
    } finally {
      if (conn) this.disconnect(conn);
    }
  }
}

let _sshManager: SSHConnectionManager | null = null;

export function initSSHManager(
  maxConcurrent: number,
  defaultTimeout: number,
  defaultCmdTimeout: number,
  encryptor: CredentialEncryptor
): SSHConnectionManager {
  _sshManager = new SSHConnectionManager(
    maxConcurrent,
    defaultTimeout,
    defaultCmdTimeout,
    encryptor
  );
  return _sshManager;
}

export function hasSSHManager(): boolean {
  return _sshManager !== null;
}

export function reconfigureSSHManager(
  maxConcurrent: number,
  defaultTimeout: number,
  defaultCmdTimeout: number
): SSHConnectionManager {
  if (!_sshManager) throw new Error("SSH manager not initialized");
  _sshManager.updateRuntimeConfig(
    maxConcurrent,
    defaultTimeout,
    defaultCmdTimeout
  );
  return _sshManager;
}

export function getSSHManager(): SSHConnectionManager {
  if (!_sshManager) throw new Error("SSH manager not initialized");
  return _sshManager;
}
