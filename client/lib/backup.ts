import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiRequest } from "./client";
import type { LastRestore, PendingRestore, RestorePart } from "../../shared/backup";

export type { BackupSummary, LastRestore, PendingRestore, RestorePart } from "../../shared/backup";
export {
  BACKUP_FILE_EXTENSION,
  MAX_BACKUP_UPLOAD_BYTES,
  MIN_BACKUP_PASSWORD_LENGTH,
  RESTORE_PARTS,
} from "../../shared/backup";

const PENDING_RESTORE_KEY = ["settings", "backup", "pending-restore"] as const;

interface RestoreState {
  pending: PendingRestore | null;
  lastRestore?: LastRestore | null;
}

/** Reads the file name the server gave a download, or falls back to `fallback`. */
export function fileNameFromDisposition(header: string | null, fallback: string): string {
  const match = header?.match(/filename="([^"]+)"/);
  return match?.[1] ?? fallback;
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Downloads a backup of the whole dashboard, encrypted with `password`, and returns its file name. */
export function useDownloadBackup() {
  return useMutation({
    mutationFn: async (password: string) => {
      const response = await apiRequest("/settings/backup", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      const filename = fileNameFromDisposition(
        response.headers.get("Content-Disposition"),
        "ludash-backup.ludashbackup",
      );
      saveBlob(await response.blob(), filename);
      return { filename };
    },
  });
}

export function usePendingRestore(enabled: boolean) {
  return useQuery({
    queryKey: PENDING_RESTORE_KEY,
    queryFn: () => apiFetch<RestoreState>("/settings/backup/restore"),
    enabled,
  });
}

function useSetPending() {
  const qc = useQueryClient();
  return (data: { pending: PendingRestore | null }) =>
    qc.setQueryData<RestoreState>(PENDING_RESTORE_KEY, (old) => ({ ...old, pending: data.pending }));
}

/** Uploads a backup with its password. The server decrypts and checks it. */
export function useUploadRestore() {
  const setPending = useSetPending();
  return useMutation({
    mutationFn: ({ file, password }: { file: File; password: string }) => {
      const form = new FormData();
      form.append("file", file);
      form.append("password", password);
      return apiFetch<{ pending: PendingRestore }>("/settings/backup/restore", { method: "POST", body: form });
    },
    onSuccess: setPending,
  });
}

/** Chooses the parts of the uploaded backup to restore. */
export function useChooseRestoreParts() {
  const setPending = useSetPending();
  return useMutation({
    mutationFn: (parts: RestorePart[]) =>
      apiFetch<{ pending: PendingRestore }>("/settings/backup/restore", {
        method: "PUT",
        body: JSON.stringify({ parts }),
      }),
    onSuccess: setPending,
  });
}

/** Waits until the dashboard answers again after restarting to restore a backup. */
async function waitUntilBack(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  for (let attempt = 0; attempt < 300; attempt++) {
    try {
      const response = await fetch("/api/health", { credentials: "include", cache: "no-store" });
      if (response.status !== 503) return;
    } catch {
      // The server is busy restoring; try again.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** Restarts the dashboard now to restore the waiting backup, and waits until it is back. */
export function useRestartToRestore() {
  return useMutation({
    mutationFn: async () => {
      await apiFetch<{ restarting: boolean }>("/settings/backup/restore/apply", { method: "POST" });
      await waitUntilBack();
    },
  });
}

export function useCancelRestore() {
  const setPending = useSetPending();
  return useMutation({
    mutationFn: () =>
      apiFetch<{ pending: null }>("/settings/backup/restore", { method: "DELETE" }),
    onSuccess: setPending,
  });
}
