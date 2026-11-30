import { existsSync } from "fs";
import { resolve } from "path";
import { CLI_USAGE, parseCliArgs } from "./cli/args";

const io = {
  out: (line: string) => process.stdout.write(`${line}\n`),
  err: (line: string) => process.stderr.write(`${line}\n`),
};

async function main(argv: string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  if ("error" in parsed) {
    io.err(`${parsed.error}\n\n${CLI_USAGE}`);
    return 2;
  }
  if (parsed.command === "help") {
    io.out(CLI_USAGE);
    return 0;
  }

  const dbPath = process.env.LUDASH_DB_PATH || "./data/dashboard.db";
  if (!existsSync(dbPath)) {
    io.err(
      `No database found at ${resolve(dbPath)}. Run this inside the dashboard's container, or set LUDASH_DB_PATH to the database file.`,
    );
    return 1;
  }

  // The commands print their own messages; server log lines would only repeat them.
  process.env.LUDASH_LOG_LEVEL = "error";
  // Loaded only now, because loading the server modules reads the server's configuration.
  const { openExistingDatabase, closeDatabase } = await import("./db");
  const { listUsersCommand, resetPasswordCommand } = await import("./cli/commands");

  openExistingDatabase(dbPath);
  try {
    return parsed.command === "list-users"
      ? listUsersCommand(io)
      : await resetPasswordCommand(parsed, io);
  } finally {
    closeDatabase();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    io.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
