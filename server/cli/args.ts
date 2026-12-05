import { parseArgs } from "util";
import { RESTORE_PARTS, isRestorePart, type RestorePart } from "../../shared/backup";

// Kept free of server imports so `help` and argument errors work without the server's environment.

export const CLI_USAGE = `Linux Update Dashboard command-line tools

Usage: node dist/server/cli.js <command> [options]

Commands:
  list-users                     List all accounts, their roles and sign-in methods.
  reset-password <username>      Set a temporary password that must be changed at
                                 the next sign-in, and end the account's sessions.
    --reset-mfa                  Also remove the account's TOTP and passkeys.
    --enable-password-login      Also turn password login back on if it was
                                 turned off in Settings.
  backup                         Write a backup of the whole dashboard: systems,
                                 groups, credentials, schedules, notifications,
                                 scripts, accounts and settings, encrypted with a
                                 password.
    --output <file>              Where to write it (default: a backups folder
                                 next to the database).
  restore <file>                 Restore a backup. Stop the dashboard first. The
                                 database is copied to a before-restore-* folder
                                 next to it before it changes.
    --only <parts>               Restore only these parts, separated by commas:
                                 ${RESTORE_PARTS.join(", ")}.
                                 Default: all of them.
    --force                      Restore even though the dashboard seems to be
                                 running.
  help                           Show this help.

backup and restore read the backup's password from the file given with
--password-file, from LUDASH_BACKUP_PASSWORD, or ask for it.

In Docker, run a command inside the container, for example:
  docker exec -it linux-update-dashboard node dist/server/cli.js reset-password admin
  docker exec -it linux-update-dashboard node dist/server/cli.js backup

The database is read from LUDASH_DB_PATH (default: ./data/dashboard.db).
The dashboard can keep running while a command runs, except restore.`;

export type CliCommand =
  | { command: "help" }
  | { command: "list-users" }
  | {
      command: "reset-password";
      username: string;
      resetMfa: boolean;
      enablePasswordLogin: boolean;
    }
  | { command: "backup"; output: string | null; passwordFile: string | null }
  | { command: "restore"; file: string; force: boolean; parts: RestorePart[]; passwordFile: string | null };

export function parseCliArgs(argv: string[]): CliCommand | { error: string } {
  let parsed: ReturnType<typeof parseCommandLine>;
  try {
    // `pnpm run cli -- <command>` passes the separator on; it would end option parsing.
    parsed = parseCommandLine(argv[0] === "--" ? argv.slice(1) : argv);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;

  if (values.help || !command || command === "help") return { command: "help" };

  const passwordFlags = values["reset-mfa"] || values["enable-password-login"];
  const hasOutput = values.output !== undefined;
  const hasForce = values.force === true;
  const hasOnly = values.only !== undefined;
  const hasPasswordFile = values["password-file"] !== undefined;
  if (command !== "reset-password" && passwordFlags) {
    return { error: "These options only apply to reset-password" };
  }
  if (command !== "backup" && hasOutput) return { error: "--output only applies to backup" };
  if (command !== "restore" && hasForce) return { error: "--force only applies to restore" };
  if (command !== "restore" && hasOnly) return { error: "--only only applies to restore" };
  if (command !== "backup" && command !== "restore" && hasPasswordFile) {
    return { error: "--password-file only applies to backup and restore" };
  }
  if (hasPasswordFile && !String(values["password-file"]).trim()) return { error: "--password-file needs a file name" };
  const passwordFile = hasPasswordFile ? String(values["password-file"]) : null;

  if (command === "list-users") {
    if (rest.length > 0) return { error: "list-users takes no arguments" };
    return { command: "list-users" };
  }
  if (command === "reset-password") {
    if (rest.length !== 1 || !rest[0].trim()) {
      return { error: "reset-password needs exactly one username" };
    }
    return {
      command: "reset-password",
      username: rest[0],
      resetMfa: values["reset-mfa"] === true,
      enablePasswordLogin: values["enable-password-login"] === true,
    };
  }
  if (command === "backup") {
    if (rest.length > 0) return { error: "backup takes no arguments; use --output <file> to choose where it goes" };
    if (hasOutput && !String(values.output).trim()) return { error: "--output needs a file name" };
    return { command: "backup", output: hasOutput ? String(values.output) : null, passwordFile };
  }
  if (command === "restore") {
    if (rest.length !== 1 || !rest[0].trim()) return { error: "restore needs exactly one backup file" };
    let parts: RestorePart[] = [...RESTORE_PARTS];
    if (hasOnly) {
      const names = String(values.only).split(",").map((name) => name.trim()).filter(Boolean);
      const unknown = names.filter((name) => !isRestorePart(name));
      if (names.length === 0 || unknown.length > 0) {
        return {
          error: `--only takes parts separated by commas, from: ${RESTORE_PARTS.join(", ")}${
            unknown.length ? ` (unknown: ${unknown.join(", ")})` : ""
          }`,
        };
      }
      parts = RESTORE_PARTS.filter((part) => names.includes(part));
    }
    return { command: "restore", file: rest[0], force: hasForce, parts, passwordFile };
  }
  return { error: `Unknown command "${command}"` };
}

function parseCommandLine(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: "boolean", short: "h" },
      "reset-mfa": { type: "boolean" },
      "enable-password-login": { type: "boolean" },
      output: { type: "string", short: "o" },
      force: { type: "boolean" },
      only: { type: "string" },
      "password-file": { type: "string" },
    },
  });
}
