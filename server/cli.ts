import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { CLI_USAGE, parseCliArgs } from "./cli/args";

const io = {
  out: (line: string) => process.stdout.write(`${line}\n`),
  err: (line: string) => process.stderr.write(`${line}\n`),
};

/** Reads a line from the terminal without showing it. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolvePassword, reject) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const done = (error?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      if (error) reject(error);
      else resolvePassword(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return done();
        if (char === "\u0003") return done(new Error("Canceled"));
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on("data", onData);
  });
}

/** The backup's password: from --password-file, LUDASH_BACKUP_PASSWORD, or the terminal. */
async function backupPassword(passwordFile: string | null, confirm: boolean): Promise<string | null> {
  if (passwordFile) return readFileSync(passwordFile, "utf8").replace(/\r?\n$/, "");
  if (process.env.LUDASH_BACKUP_PASSWORD) return process.env.LUDASH_BACKUP_PASSWORD;
  if (!process.stdin.isTTY) {
    io.err("No backup password: pass --password-file, set LUDASH_BACKUP_PASSWORD, or run in a terminal (docker exec -it).");
    return null;
  }
  const password = await promptHidden("Backup password: ");
  if (confirm && (await promptHidden("Repeat the password: ")) !== password) {
    io.err("The passwords do not match.");
    return null;
  }
  return password;
}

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

  // A restore changes the database while the dashboard is stopped, and works on a new instance too.
  if (parsed.command === "restore") {
    process.env.LUDASH_LOG_LEVEL = "error";
    const password = await backupPassword(parsed.passwordFile, false);
    if (password === null) return 1;
    const { config, getEncryptionSalt } = await import("./config");
    const { CredentialEncryptor } = await import("./security");
    const { restoreCommand } = await import("./cli/backup-commands");
    return restoreCommand(
      {
        dbPath,
        file: parsed.file,
        force: parsed.force,
        parts: parsed.parts,
        password,
        encryptor: new CredentialEncryptor(config.encryptionKey, getEncryptionSalt(dbPath, config.encryptionKey)),
        port: config.port,
      },
      io,
    );
  }

  if (!existsSync(dbPath)) {
    io.err(
      `No database found at ${resolve(dbPath)}. Run this inside the dashboard's container, or set LUDASH_DB_PATH to the database file.`,
    );
    return 1;
  }

  // The commands print their own messages; server log lines would only repeat them.
  process.env.LUDASH_LOG_LEVEL = "error";
  if (parsed.command === "backup") {
    const password = await backupPassword(parsed.passwordFile, true);
    if (password === null) return 1;
    return runWithDatabase(dbPath, async () => {
      // The backup carries the key that opens its secrets, so another instance can restore them.
      const { config, getEncryptionSalt } = await import("./config");
      const { initEncryptor } = await import("./security");
      const { backupCommand } = await import("./cli/backup-commands");
      initEncryptor(config.encryptionKey, getEncryptionSalt(dbPath, config.encryptionKey));
      return backupCommand({ dbPath, output: parsed.output, password }, io);
    });
  }

  const { listUsersCommand, resetPasswordCommand } = await import("./cli/commands");
  return runWithDatabase(dbPath, async () =>
    parsed.command === "list-users" ? listUsersCommand(io) : resetPasswordCommand(parsed, io),
  );
}

async function runWithDatabase(dbPath: string, run: () => Promise<number> | number): Promise<number> {
  // Loaded only now, because loading the server modules reads the server's configuration.
  const { openExistingDatabase, closeDatabase } = await import("./db");
  openExistingDatabase(dbPath);
  try {
    return await run();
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
