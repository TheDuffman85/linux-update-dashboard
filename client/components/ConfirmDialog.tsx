import { Modal } from "./Modal";
import type { ReactNode } from "react";
import { useI18n } from "../lib/i18n";

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  children,
  confirmLabel = "Confirm",
  cancelLabel,
  confirmDisabled = false,
  danger = false,
  loading = false,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmDisabled?: boolean;
  danger?: boolean;
  loading?: boolean;
}) {
  const { t } = useI18n();

  return (
    <Modal open={open} onClose={onClose} title={title}>
      <p className="text-sm text-slate-600 dark:text-slate-300 mb-6">
        {message}
      </p>
      {children ? <div className="mb-6">{children}</div> : null}
      <div className="flex justify-end gap-3">
        <button
          onClick={onClose}
          className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
        >
          {cancelLabel ?? t("components.confirmDialog.cancel")}
        </button>
        <button
          onClick={onConfirm}
          disabled={loading || confirmDisabled}
          className={`px-4 py-2 text-sm rounded-lg text-white transition-colors disabled:opacity-50 ${
            danger
              ? "bg-red-600 hover:bg-red-700"
              : "bg-blue-600 hover:bg-blue-700"
          }`}
        >
          {loading ? <span className="spinner spinner-sm" /> : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
