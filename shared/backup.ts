/** Where the browser uploads a backup to restore. */
export const BACKUP_RESTORE_UPLOAD_PATH = "/api/settings/backup/restore";

/** The largest backup the browser may upload. */
export const MAX_BACKUP_UPLOAD_BYTES = 256 * 1024 * 1024;

/** The shortest password a backup may be encrypted with. */
export const MIN_BACKUP_PASSWORD_LENGTH = 8;

/** The extension of backup files. */
export const BACKUP_FILE_EXTENSION = ".ludashbackup";

/**
 * The parts of a backup that can be restored on their own. Each one replaces the
 * same part of the dashboard and leaves the others as they are.
 */
export const RESTORE_PARTS = ["systems", "schedules", "notifications", "scripts", "users", "settings"] as const;
export type RestorePart = (typeof RESTORE_PARTS)[number];

export function isRestorePart(value: unknown): value is RestorePart {
  return typeof value === "string" && (RESTORE_PARTS as readonly string[]).includes(value);
}

/** What a backup holds, read from its manifest and its database. */
export interface BackupSummary {
  /** When the backup was taken, as an ISO date. */
  createdAt: string;
  /** The dashboard version that took it, when known. */
  appVersion: string | null;
  counts: {
    systems: number;
    groups: number;
    credentials: number;
    schedules: number;
    notifications: number;
    homeAssistant: boolean;
    scripts: number;
    users: number;
  };
}

/** How the last restore since the dashboard started went. */
export type LastRestore =
  | { status: "restored"; finishedAt: string; parts: RestorePart[] }
  | { status: "failed"; finishedAt: string; error: string };

/** A backup uploaded to be restored at the next start of the dashboard. */
export interface PendingRestore {
  /** When the backup was uploaded, as an ISO date. */
  stagedAt: string;
  summary: BackupSummary;
  /** The parts to restore, or `null` while they are still to be chosen. */
  parts: RestorePart[] | null;
}
