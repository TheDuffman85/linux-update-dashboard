import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import type { BackupSummary, RestorePart } from "../../shared/backup";
import {
  BackupError,
  applyPendingRestore,
  cancelPendingRestore,
  choosePendingRestoreParts,
  createBackupArchive,
  stagePendingRestore,
} from "../services/backup-service";
import type { CredentialEncryptor } from "../security";
import type { CliOutput } from "./commands";

function describeSummary(summary: BackupSummary): string[] {
  const { counts } = summary;
  return [
    `  Taken:         ${summary.createdAt}${summary.appVersion ? ` (version ${summary.appVersion})` : ""}`,
    `  Systems:       ${counts.systems} in ${counts.groups} group(s), ${counts.credentials} credential(s)`,
    `  Schedules:     ${counts.schedules}`,
    `  Notifications: ${counts.notifications}`,
    `  Scripts:       ${counts.scripts}`,
    `  Accounts:      ${counts.users}`,
  ];
}

/** Writes a backup of the open database, encrypted with `password`. */
export async function backupCommand(
  options: { dbPath: string; output: string | null; password: string },
  io: CliOutput,
): Promise<number> {
  let backup: { filename: string; data: Buffer };
  try {
    backup = await createBackupArchive(options.password);
  } catch (error) {
    if (error instanceof BackupError) {
      io.err(error.message);
      return 1;
    }
    throw error;
  }
  const target = resolve(options.output ?? join(dirname(options.dbPath), "backups", backup.filename));
  if (existsSync(target)) {
    io.err(`${target} already exists. Choose another file with --output.`);
    return 1;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, backup.data, { mode: 0o600 });
  io.out(`Backup written to ${target} (${Math.max(1, Math.round(backup.data.length / 1024))} KB).`);
  io.out("It is encrypted with your password: without it, it cannot be restored.");
  return 0;
}

/** Answers whether a dashboard is serving on `port` of this host. */
export async function isDashboardRunning(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Restores `parts` of a backup into the database at `dbPath`. The dashboard must be stopped. */
export async function restoreCommand(
  options: {
    dbPath: string;
    file: string;
    force: boolean;
    parts: RestorePart[];
    password: string;
    encryptor: CredentialEncryptor;
    port: number;
  },
  io: CliOutput,
  dashboardRunning: (port: number) => Promise<boolean> = isDashboardRunning,
): Promise<number> {
  const file = resolve(options.file);
  if (!existsSync(file)) {
    io.err(`No backup found at ${file}.`);
    return 1;
  }
  if (!options.force && (await dashboardRunning(options.port))) {
    io.err(
      `The dashboard is running on port ${options.port}. Stop it before restoring, or pass --force if that is another instance.`,
    );
    return 1;
  }
  try {
    const staged = stagePendingRestore(readFileSync(file), options.password, options.dbPath, options.encryptor);
    choosePendingRestoreParts(options.dbPath, options.parts);
    const outcome = applyPendingRestore(options.dbPath);
    if (outcome.status !== "restored") {
      io.err(`Cannot restore ${file}: ${outcome.status === "failed" ? outcome.error : "nothing to restore"}`);
      return 1;
    }
    io.out(`Restored ${options.parts.join(", ")} from ${file}:`);
    for (const line of describeSummary(staged.summary)) io.out(line);
    io.out(`The previous database was kept in ${outcome.keptDir}.`);
    io.out("Start the dashboard to use the restored data.");
    return 0;
  } catch (error) {
    cancelPendingRestore(options.dbPath);
    if (error instanceof BackupError) {
      io.err(`Cannot restore ${file}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}
