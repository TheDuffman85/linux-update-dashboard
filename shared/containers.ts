export type ContainerEngine = "docker" | "podman";

export interface ContainerDetectionWarning {
  engine: ContainerEngine;
  reason: "permission_denied" | "unavailable";
}

export interface ContainerConfig {
  watchtowerEnabled?: boolean;
  /** Also check and upgrade created and exited containers. They stay stopped. */
  watchtowerIncludeStopped?: boolean;
  /** Hours since an image was built before its update is offered. Unset for no minimum. */
  watchtowerMinImageAgeHours?: number;
  /** More Watchtower options, as typed on a command line. Unset to follow the default of the package manager. */
  watchtowerArgs?: string;
}

/** The config entry of Docker and Podman whose default is edited on the Scripts page. */
export const WATCHTOWER_ARGS_KEY = "watchtowerArgs";

// Options the dashboard sets itself, or that change what a run does or prints:
// - label-take-precedence lets a container label turn off --monitor-only, so that a check
//   installs updates, and shorten the minimum image age.
// - revive-stopped starts stopped containers, which are promised to stay stopped.
// - trace prints the registry logins.
// - Passwords and notification URLs would be readable in the settings and the activity.
const RESERVED_WATCHTOWER_OPTION = new RegExp(`^(${[
  "run-once", "porcelain", "monitor-only", "include-stopped", "cooldown-delay", "label-take-precedence",
  "revive-stopped",
  "schedule", "interval", "update-on-start", "host", "health-check", "help", "trace",
  "http-api-.*", "notifications?(-.*)?", "git-auth-token", "git-password",
].join("|")})$`);

// The options of Watchtower that work without a value. Any other one would take the next
// argument as its value, such as --monitor-only, so that a check installs updates. A switch
// that is missing here, for example of a newer version, can still be set with =true.
const WATCHTOWER_SWITCHES = new Set([
  "cleanup", "debug", "disable-memory-swappiness", "enable-changelog", "enable-lifecycle-hooks",
  "ephemeral-self-update", "git-compose-stash", "git-enable", "git-insecure-skip-tls", "include-restarting",
  "label-enable", "no-color", "no-pull", "no-restart", "no-startup-message", "registry-tls-skip",
  "remove-volumes", "rolling-restart", "tlsverify", "use-compose-depends-on",
]);

/**
 * Splits Watchtower options as a shell would, without expanding anything, and joins each
 * with its value. Watchtower takes a word on its own as the name of a container to
 * update, so `--cleanup web` must become an invalid value instead. Throws if it cannot run.
 */
export function parseWatchtowerArgs(value: string): string[] {
  const args: string[] = [];
  let takesValue = false;
  const words = value.trim().match(/(?:[^\s"']|"[^"]*"|'[^']*'|["'])+/g) ?? [];
  for (const raw of words) {
    const word = raw.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single);
    if (/["']/.test(raw.replace(/"[^"]*"|'[^']*'/g, ""))) throw new Error("has an unclosed quote");
    if (word.includes("{{")) throw new Error("cannot contain placeholders");
    if (!raw.startsWith("-")) {
      if (!takesValue) throw new Error(`has an unexpected value: ${word}`);
      args[args.length - 1] += `=${word}`;
      takesValue = false;
      continue;
    }
    const option = /^--([a-z0-9][a-z0-9-]*)(=[^]*)?$/.exec(word);
    if (!option) throw new Error(`needs the long form of options, such as --cleanup, instead of ${word}`);
    if (RESERVED_WATCHTOWER_OPTION.test(option[1])) throw new Error(`cannot contain --${option[1]}`);
    args.push(word);
    takesValue = option[2] === undefined;
  }
  const incomplete = args.find(arg => !arg.includes("=") && !WATCHTOWER_SWITCHES.has(arg.slice(2)));
  if (incomplete) throw new Error(`needs a value for ${incomplete}, such as ${incomplete}=value`);
  // Watchtower ignores spaces around the level.
  if (args.some(arg => /^--log-level=\W*trace\W*$/i.test(arg))) throw new Error("cannot contain --log-level trace");
  return args;
}

/** Why Watchtower options cannot be used, or null. */
export function watchtowerArgsError(value: string): string | null {
  try {
    parseWatchtowerArgs(value);
    return null;
  } catch (error) {
    return `${WATCHTOWER_ARGS_KEY} ${(error as Error).message}`;
  }
}

export const MAX_IMAGE_AGE_HOURS = 3650 * 24;

/** Whole hours. 0 means no minimum. */
export function isImageAgeHours(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_IMAGE_AGE_HOURS;
}

export function isContainerEngine(value: unknown): value is ContainerEngine {
  return value === "docker" || value === "podman";
}

// Custom secret keys cannot contain a colon. Keep registry assignments in
// the same credential reference map without colliding with those keys.
export const REGISTRY_PREFIX = "registry:";

export function isRegistryHost(host: string): boolean {
  const [name, port, ...extra] = host.split(":");
  return extra.length === 0 && name.length <= 253
    && name.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && (port === undefined || (/^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535));
}

export function isRegistryRef(manager: string, key: string): boolean {
  return isContainerEngine(manager) && key.startsWith(REGISTRY_PREFIX)
    && isRegistryHost(key.slice(REGISTRY_PREFIX.length));
}

/** Docker Hub checks the account name, so a token alone cannot sign in there. */
export function registryNeedsUsername(host: string): boolean {
  return /(^|\.)docker\.io(:|$)/.test(host);
}

export function containerConfig(value: unknown): ContainerConfig {
  const { watchtowerEnabled, watchtowerIncludeStopped, watchtowerArgs, watchtowerMinImageAgeHours, watchtowerMinImageAgeDays } =
    (value ?? {}) as ContainerConfig & { watchtowerMinImageAgeDays?: unknown };
  // The first dev builds with this setting stored whole days.
  const minAge = watchtowerMinImageAgeHours === undefined && Number.isInteger(watchtowerMinImageAgeDays)
    ? Number(watchtowerMinImageAgeDays) * 24
    : watchtowerMinImageAgeHours;
  return {
    ...(typeof watchtowerEnabled === "boolean" ? { watchtowerEnabled } : {}),
    ...(typeof watchtowerIncludeStopped === "boolean" ? { watchtowerIncludeStopped } : {}),
    ...(isImageAgeHours(minAge) && minAge > 0 ? { watchtowerMinImageAgeHours: minAge } : {}),
    // An empty string is kept: it turns off the default for one system.
    ...(typeof watchtowerArgs === "string" ? { watchtowerArgs } : {}),
  };
}
