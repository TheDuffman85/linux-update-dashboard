import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { CopyableCodeBlock } from "./CopyableCodeBlock";
import { Modal } from "./Modal";
import { useToast } from "../context/ToastContext";
import { ApiError } from "../lib/client";
import { useI18n } from "../lib/i18n";
import { useDateTime } from "../lib/date-time";
import {
  BACKUP_FILE_EXTENSION,
  MAX_BACKUP_UPLOAD_BYTES,
  MIN_BACKUP_PASSWORD_LENGTH,
  RESTORE_PARTS,
  useCancelRestore,
  useChooseRestoreParts,
  useDownloadBackup,
  usePendingRestore,
  useRestartToRestore,
  useUploadRestore,
  type BackupSummary,
  type PendingRestore,
  type RestorePart,
} from "../lib/backup";

const BACKUP_COMMAND = "docker exec -it linux-update-dashboard node dist/server/cli.js backup";
const RESTORE_COMMAND = `node dist/server/cli.js restore /data/backups/ludash-backup-….ludashbackup --only systems,schedules`;

const codeBlockClass =
  "script-code overflow-x-auto rounded-lg bg-slate-900 px-3 py-2 text-xs text-slate-100 whitespace-pre-wrap break-all";
const primaryButtonClass =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm text-white transition-colors hover:bg-blue-700 disabled:opacity-50";
const dangerButtonClass =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm text-white transition-colors hover:bg-red-700 disabled:opacity-50";
const secondaryButtonClass =
  "inline-flex items-center justify-center gap-2 rounded-lg border border-border px-4 py-2 text-sm transition-colors hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50";
const inputClass =
  "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm disabled:cursor-not-allowed disabled:opacity-60";
const labelClass = "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";
const errorClass = "p-3 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 text-sm";

function Section({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <div className="bg-white dark:bg-slate-800 rounded-xl border border-border p-4 md:p-6 mb-4">
      <h2 className="text-sm font-semibold mb-1">{title}</h2>
      <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">{description}</p>
      {children}
    </div>
  );
}

function Icon({ path }: { path: string }) {
  return (
    <svg className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={path} />
    </svg>
  );
}

const DOWNLOAD_ICON = "M12 15V3m0 12-4-4m4 4 4-4M2 17l.621 2.485A2 2 0 0 0 4.561 21h14.878a2 2 0 0 0 1.94-1.515L22 17";
const UPLOAD_ICON = "M12 3v12m0-12 4 4m-4-4L8 7M2 17l.621 2.485A2 2 0 0 0 4.561 21h14.878a2 2 0 0 0 1.94-1.515L22 17";
const LOCK_ICON = "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM7 11V7a5 5 0 0 1 10 0v4";

function ModalButtons({ onCancel, busy, submitLabel }: { onCancel: () => void; busy: boolean; submitLabel: string }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
      <button
        type="button"
        onClick={onCancel}
        disabled={busy}
        className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
      >
        {t("common.cancel")}
      </button>
      <button
        type="submit"
        disabled={busy}
        className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
      >
        {busy ? <span className="spinner spinner-sm" /> : submitLabel}
      </button>
    </div>
  );
}

type Translate = ReturnType<typeof useI18n>["t"];

function partLabel(part: RestorePart, t: Translate): string {
  switch (part) {
    case "systems": return t("pages.settings.restorePartSystems");
    case "schedules": return t("pages.settings.restorePartSchedules");
    case "notifications": return t("pages.settings.restorePartNotifications");
    case "scripts": return t("pages.settings.restorePartScripts");
    case "users": return t("pages.settings.restorePartUsers");
    case "settings": return t("pages.settings.restorePartSettings");
  }
}

function partDetail(part: RestorePart, summary: BackupSummary, t: Translate): string {
  const { counts } = summary;
  switch (part) {
    case "systems":
      return t("pages.settings.restorePartSystemsDetail", {
        systems: String(counts.systems),
        groups: String(counts.groups),
        credentials: String(counts.credentials),
      });
    case "schedules": return t("pages.settings.restorePartCount", { count: String(counts.schedules) });
    case "notifications":
      return `${counts.homeAssistant ? "Home Assistant · " : ""}${
        t("components.mqtt.uses", { notifications: String(counts.notifications) })
      }`;
    case "scripts": return t("pages.settings.restorePartCount", { count: String(counts.scripts) });
    case "users": return t("pages.settings.restorePartUsersDetail", { count: String(counts.users) });
    case "settings": return t("pages.settings.restorePartSettingsDetail");
  }
}

function BackupTaken({ summary }: { summary: BackupSummary }) {
  const { t } = useI18n();
  const { formatDateTime } = useDateTime();
  return (
    <p className="mb-3 text-sm text-slate-600 dark:text-slate-300">
      {t("pages.settings.backupTakenAt", { date: formatDateTime(summary.createdAt) })}
      {summary.appVersion ? ` · ${t("pages.settings.backupVersion", { version: summary.appVersion })}` : ""}
    </p>
  );
}

/** Ticks the parts of an uploaded backup to restore. */
function ChooseParts({
  pending,
  onCancel,
  onRestartNow,
}: {
  pending: PendingRestore;
  onCancel: () => void;
  onRestartNow: (parts: RestorePart[]) => void;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const choose = useChooseRestoreParts();
  const [parts, setParts] = useState<RestorePart[]>([...RESTORE_PARTS]);
  const [confirming, setConfirming] = useState(false);
  const linksToCurrentSystems =
    !parts.includes("systems") && (parts.includes("schedules") || parts.includes("notifications"));

  const toggle = (part: RestorePart, checked: boolean) =>
    setParts((current) => RESTORE_PARTS.filter((p) => (p === part ? checked : current.includes(p))));

  return (
    <div data-backup-choose-parts className="rounded-lg border border-border p-4">
      <p className="mb-1 text-sm font-semibold">{t("pages.settings.restoreChooseTitle")}</p>
      <BackupTaken summary={pending.summary} />
      <p className="mb-3 text-sm text-slate-500 dark:text-slate-400">{t("pages.settings.restoreChooseHelp")}</p>
      <div className="mb-4 space-y-2">
        {RESTORE_PARTS.map((part) => (
          <label key={part} className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              data-restore-part={part}
              checked={parts.includes(part)}
              onChange={(event) => toggle(part, event.target.checked)}
              className="mt-0.5 rounded border-border"
            />
            <span className="text-sm">
              <span className="font-medium">{partLabel(part, t)}</span>
              <span className="block text-slate-500 dark:text-slate-400">{partDetail(part, pending.summary, t)}</span>
            </span>
          </label>
        ))}
      </div>
      {linksToCurrentSystems && (
        <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">{t("pages.settings.restoreLinksToCurrentSystems")}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setConfirming(true)}
          disabled={parts.length === 0 || choose.isPending}
          className={primaryButtonClass}
        >
          {t("pages.settings.restoreAtNextStart")}
        </button>
        <button
          type="button"
          data-backup-restore-now
          onClick={() => onRestartNow(parts)}
          disabled={parts.length === 0 || choose.isPending}
          className={dangerButtonClass}
        >
          {t("pages.settings.restoreNow")}
        </button>
        <button type="button" onClick={onCancel} className={secondaryButtonClass}>
          {t("pages.settings.restoreCancel")}
        </button>
      </div>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() =>
          choose.mutate(parts, {
            onSuccess: () => {
              setConfirming(false);
              addToast(t("pages.settings.restoreStaged"), "success");
            },
            onError: (error) => {
              setConfirming(false);
              addToast(error.message, "danger");
            },
          })
        }
        title={t("pages.settings.restoreConfirmTitle")}
        message={t("pages.settings.restoreConfirmMessage", {
          parts: parts.map((part) => partLabel(part, t)).join(", "),
        })}
        confirmLabel={t("pages.settings.restoreAtNextStart")}
        danger
        loading={choose.isPending}
      />
    </div>
  );
}

/** Settings > Backup: download a password-protected backup, or restore parts of one at the next start. */
export function BackupSettings() {
  const { t } = useI18n();
  const { addToast } = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const download = useDownloadBackup();
  const upload = useUploadRestore();
  const cancel = useCancelRestore();
  const pendingQuery = usePendingRestore(true);
  const pending = pendingQuery.data?.pending ?? null;

  const [downloadOpen, setDownloadOpen] = useState(false);
  const [newPassword, setNewPassword] = useState({ password: "", confirm: "" });
  const [downloadError, setDownloadError] = useState("");
  const [chosenFile, setChosenFile] = useState<File | null>(null);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockError, setUnlockError] = useState("");
  const [fileError, setFileError] = useState("");

  const errorMessage = (error: unknown): string => {
    const code = error instanceof ApiError ? error.details.code : undefined;
    if (code === "wrong_password") return t("pages.settings.backupErrorWrongPassword");
    if (code === "invalid_database") return t("pages.settings.backupErrorDamaged");
    if (code === "invalid_archive") return t("pages.settings.backupErrorNotABackup");
    if (code === "weak_password") return t("pages.settings.backupPasswordTooShort", { count: String(MIN_BACKUP_PASSWORD_LENGTH) });
    if (error instanceof ApiError && error.status === 413) return t("pages.settings.backupErrorTooLarge");
    return error instanceof Error ? error.message : String(error);
  };

  const openDownload = () => {
    setNewPassword({ password: "", confirm: "" });
    setDownloadError("");
    setDownloadOpen(true);
  };

  const submitDownload = (event: FormEvent) => {
    event.preventDefault();
    if (newPassword.password.length < MIN_BACKUP_PASSWORD_LENGTH) {
      setDownloadError(t("pages.settings.backupPasswordTooShort", { count: String(MIN_BACKUP_PASSWORD_LENGTH) }));
      return;
    }
    if (newPassword.password !== newPassword.confirm) {
      setDownloadError(t("pages.settings.backupPasswordMismatch"));
      return;
    }
    download.mutate(newPassword.password, {
      onSuccess: ({ filename }) => {
        setDownloadOpen(false);
        setNewPassword({ password: "", confirm: "" });
        addToast(t("pages.settings.backupDownloaded", { file: filename }), "success");
      },
      onError: (error) => setDownloadError(errorMessage(error)),
    });
  };

  const chooseFile = (file: File | null) => {
    setFileError("");
    if (fileInput.current) fileInput.current.value = "";
    if (!file) return;
    if (file.size > MAX_BACKUP_UPLOAD_BYTES) {
      setFileError(t("pages.settings.backupErrorTooLarge"));
      return;
    }
    setUnlockPassword("");
    setUnlockError("");
    setChosenFile(file);
  };

  const submitUnlock = (event: FormEvent) => {
    event.preventDefault();
    if (!chosenFile) return;
    upload.mutate({ file: chosenFile, password: unlockPassword }, {
      onSuccess: () => {
        setChosenFile(null);
        setUnlockPassword("");
      },
      onError: (error) => setUnlockError(errorMessage(error)),
    });
  };

  const cancelRestore = () =>
    cancel.mutate(undefined, {
      onSuccess: () => addToast(t("pages.settings.restoreCanceled"), "success"),
      onError: (error) => addToast(error.message, "danger"),
    });

  // The parts to restore right away, while the warning is open.
  const [restartParts, setRestartParts] = useState<RestorePart[] | null>(null);
  const [restarting, setRestarting] = useState(false);
  const choose = useChooseRestoreParts();
  const restart = useRestartToRestore();
  const lastRestore = pendingQuery.data?.lastRestore ?? null;
  const { formatDateTime } = useDateTime();

  const restartNow = async () => {
    if (!restartParts) return;
    setRestarting(true);
    try {
      if (!pending?.parts || pending.parts.join() !== restartParts.join()) await choose.mutateAsync(restartParts);
      setRestartParts(null);
      await restart.mutateAsync();
      // Accounts may have changed: start over from the server.
      window.location.reload();
    } catch (error) {
      setRestarting(false);
      setRestartParts(null);
      addToast(errorMessage(error), "danger");
    }
  };

  return (
    <>
      <Section title={t("pages.settings.backupTitle")} description={t("pages.settings.backupDescription")}>
        <button type="button" data-backup-download onClick={openDownload} className={primaryButtonClass}>
          <Icon path={DOWNLOAD_ICON} />
          {t("pages.settings.backupDownload")}
        </button>
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer text-slate-600 dark:text-slate-300">
            {t("pages.settings.backupFromCommandLine")}
          </summary>
          <p className="mt-2 mb-2 text-slate-500 dark:text-slate-400">{t("pages.settings.backupCommandLineHelp")}</p>
          <CopyableCodeBlock text={BACKUP_COMMAND} className={codeBlockClass}>{BACKUP_COMMAND}</CopyableCodeBlock>
        </details>
      </Section>

      <Section title={t("pages.settings.restoreTitle")} description={t("pages.settings.restoreDescription")}>
        {lastRestore && !pending && (
          <p
            data-backup-last-restore
            role={lastRestore.status === "failed" ? "alert" : "status"}
            className={`mb-4 rounded-lg p-3 text-sm ${
              lastRestore.status === "failed"
                ? "bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-400"
                : "bg-green-50 text-green-700 dark:bg-green-900/20 dark:text-green-300"
            }`}
          >
            {lastRestore.status === "restored"
              ? t("pages.settings.restoreDone", {
                  parts: lastRestore.parts.map((part) => partLabel(part, t)).join(", "),
                  date: formatDateTime(lastRestore.finishedAt),
                })
              : t("pages.settings.restoreFailed", { error: lastRestore.error })}
          </p>
        )}
        {pending?.parts ? (
          <div
            data-backup-pending-restore
            className="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-900/60 dark:bg-blue-950/30"
          >
            <p className="mb-1 text-sm font-semibold text-blue-900 dark:text-blue-100">
              {t("pages.settings.restorePendingTitle")}
            </p>
            <BackupTaken summary={pending.summary} />
            <p className="mb-1 text-sm text-blue-900/80 dark:text-blue-200/80">
              {t("pages.settings.restorePendingParts", {
                parts: pending.parts.map((part) => partLabel(part, t)).join(", "),
              })}
            </p>
            <p className="mb-4 text-sm text-blue-900/80 dark:text-blue-200/80">{t("pages.settings.restorePendingHelp")}</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-backup-restore-now
                onClick={() => setRestartParts(pending.parts)}
                className={dangerButtonClass}
              >
                {t("pages.settings.restoreNow")}
              </button>
              <button type="button" onClick={cancelRestore} disabled={cancel.isPending} className={secondaryButtonClass}>
                {t("pages.settings.restoreCancel")}
              </button>
            </div>
          </div>
        ) : pending ? (
          <ChooseParts pending={pending} onCancel={cancelRestore} onRestartNow={setRestartParts} />
        ) : (
          <>
            <input
              ref={fileInput}
              type="file"
              accept={BACKUP_FILE_EXTENSION}
              className="hidden"
              data-backup-file-input
              onChange={(event) => chooseFile(event.target.files?.[0] ?? null)}
            />
            <button type="button" onClick={() => fileInput.current?.click()} className={secondaryButtonClass}>
              <Icon path={UPLOAD_ICON} />
              {t("pages.settings.restoreChooseFile")}
            </button>
            {fileError && <p role="alert" className={`mt-3 ${errorClass}`}>{fileError}</p>}
          </>
        )}
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer text-slate-600 dark:text-slate-300">
            {t("pages.settings.backupFromCommandLine")}
          </summary>
          <p className="mt-2 mb-2 text-slate-500 dark:text-slate-400">{t("pages.settings.restoreCommandLineHelp")}</p>
          <CopyableCodeBlock text={RESTORE_COMMAND} className={codeBlockClass}>{RESTORE_COMMAND}</CopyableCodeBlock>
        </details>
      </Section>

      <Modal
        open={downloadOpen}
        onClose={() => !download.isPending && setDownloadOpen(false)}
        title={t("pages.settings.backupPasswordTitle")}
        dismissible={!download.isPending}
      >
        <form onSubmit={submitDownload} className="space-y-4" data-backup-password-form>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t("pages.settings.backupPasswordHelp")}</p>
          {downloadError && <div role="alert" className={errorClass}>{downloadError}</div>}
          <div>
            <label htmlFor="backup-password" className={labelClass}>{t("pages.settings.backupPassword")}</label>
            <input
              id="backup-password"
              type="password"
              value={newPassword.password}
              onChange={(e) => setNewPassword({ ...newPassword, password: e.target.value })}
              required
              minLength={MIN_BACKUP_PASSWORD_LENGTH}
              autoComplete="new-password"
              className={inputClass}
            />
            <p className="mt-1 text-xs text-slate-400">
              {t("pages.settings.backupPasswordTooShort", { count: String(MIN_BACKUP_PASSWORD_LENGTH) })}
            </p>
          </div>
          <div>
            <label htmlFor="backup-password-confirm" className={labelClass}>
              {t("pages.settings.backupPasswordConfirm")}
            </label>
            <input
              id="backup-password-confirm"
              type="password"
              value={newPassword.confirm}
              onChange={(e) => setNewPassword({ ...newPassword, confirm: e.target.value })}
              required
              autoComplete="new-password"
              className={inputClass}
            />
          </div>
          <ModalButtons
            onCancel={() => setDownloadOpen(false)}
            busy={download.isPending}
            submitLabel={t("pages.settings.backupDownload")}
          />
        </form>
      </Modal>

      <Modal
        open={chosenFile !== null}
        onClose={() => !upload.isPending && setChosenFile(null)}
        title={t("pages.settings.restoreUnlockTitle")}
        dismissible={!upload.isPending}
      >
        <form onSubmit={submitUnlock} className="space-y-4" data-backup-unlock-form>
          <p className="flex items-start gap-2 text-sm text-slate-500 dark:text-slate-400">
            <span className="mt-0.5"><Icon path={LOCK_ICON} /></span>
            {t("pages.settings.restoreUnlockHelp", { file: chosenFile?.name ?? "" })}
          </p>
          {unlockError && <div role="alert" className={errorClass}>{unlockError}</div>}
          <div>
            <label htmlFor="backup-unlock-password" className={labelClass}>{t("pages.settings.backupPassword")}</label>
            <input
              id="backup-unlock-password"
              type="password"
              value={unlockPassword}
              onChange={(e) => setUnlockPassword(e.target.value)}
              required
              autoComplete="off"
              className={inputClass}
            />
          </div>
          <ModalButtons
            onCancel={() => setChosenFile(null)}
            busy={upload.isPending}
            submitLabel={t("pages.settings.restoreUnlock")}
          />
        </form>
      </Modal>

      <ConfirmDialog
        open={restartParts !== null}
        onClose={() => !restarting && setRestartParts(null)}
        onConfirm={() => void restartNow()}
        title={t("pages.settings.restoreNowConfirmTitle")}
        message={t("pages.settings.restoreNowConfirmMessage", {
          parts: (restartParts ?? []).map((part) => partLabel(part, t)).join(", "),
        })}
        confirmLabel={t("pages.settings.restoreNow")}
        danger
        loading={restarting}
      />

      <Modal open={restarting && restartParts === null} onClose={() => {}} title={t("pages.settings.restoreRestartingTitle")} dismissible={false}>
        <div data-backup-restarting className="flex items-center gap-3 text-sm text-slate-600 dark:text-slate-300">
          <span className="spinner spinner-sm" />
          {t("pages.settings.restoreRestarting")}
        </div>
      </Modal>
    </>
  );
}
