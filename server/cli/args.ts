import { parseArgs } from "util";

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
  help                           Show this help.

In Docker, run a command inside the container, for example:
  docker exec -it linux-update-dashboard node dist/server/cli.js reset-password admin

The database is read from LUDASH_DB_PATH (default: ./data/dashboard.db).
The dashboard can keep running while a command runs.`;

export type CliCommand =
  | { command: "help" }
  | { command: "list-users" }
  | {
      command: "reset-password";
      username: string;
      resetMfa: boolean;
      enablePasswordLogin: boolean;
    };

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
  if (command === "list-users") {
    if (rest.length > 0) return { error: "list-users takes no arguments" };
    if (passwordFlags) return { error: "These options only apply to reset-password" };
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
    },
  });
}
