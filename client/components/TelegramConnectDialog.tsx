import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { Modal } from "./Modal";
import { Notice } from "./Notice";
import { useI18n } from "../lib/i18n";
import {
  describeTelegramAccount,
  discardTelegramConnect,
  useTelegramConnectState,
  type TelegramConnectKind,
} from "../lib/telegram";
import type {
  TelegramAccount,
  TelegramBotStatus,
  TelegramConnectStart,
} from "../../shared/telegram";

const primaryButtonClass =
  "px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50";
const secondaryButtonClass =
  "px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50";

const BOT_ISSUES: Partial<Record<TelegramBotStatus, string>> = {
  disabled: "components.telegram.issue.turnedOff",
  "not-configured": "components.telegram.issue.missingToken",
  "invalid-token": "components.telegram.issue.invalidToken",
  conflict: "components.telegram.issue.conflict",
  unreachable: "components.telegram.issue.unreachable",
};

/** What keeps the bot from working, as a translation key. */
export function telegramBotIssue(status: TelegramBotStatus | null | undefined): string | null {
  return (status && BOT_ISSUES[status]) ?? null;
}

function ConnectSteps({
  kind,
  start,
  question,
  confirmLabel,
  busy,
  onConfirm,
  onClose,
}: Omit<Parameters<typeof TelegramConnectDialog>[0], "start" | "title"> & {
  start: TelegramConnectStart;
}) {
  const { t } = useI18n();
  const { data: state } = useTelegramConnectState(kind, start.id);
  const [qrCode, setQrCode] = useState("");

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(start.url, {
      width: 256,
      margin: 1,
      color: { dark: "#0f172a", light: "#ffffff" },
    })
      .then((url) => {
        if (active) setQrCode(url);
      })
      // The link below does the same.
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [start.url]);

  if (state?.status === "expired") {
    return (
      <div className="space-y-4">
        <p className="text-sm">{t("components.telegram.connect.expired")}</p>
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            {t("components.telegram.connect.close")}
          </button>
        </div>
      </div>
    );
  }

  if (state?.status === "found") {
    return (
      <div className="space-y-4">
        <p className="text-sm">{question}</p>
        <div className="rounded-lg border border-border p-3">
          <p className="text-sm font-medium break-words">{describeTelegramAccount(state.account)}</p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {t("components.telegram.connect.telegramId", { id: state.account.id })}
          </p>
        </div>
        <div className="flex justify-end gap-3">
          <button type="button" onClick={onClose} disabled={busy} className={secondaryButtonClass}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            onClick={() => onConfirm(state.account)}
            disabled={busy}
            className={primaryButtonClass}
          >
            {busy ? <span className="spinner spinner-sm" /> : confirmLabel}
          </button>
        </div>
      </div>
    );
  }

  const issue = state?.status === "waiting" ? telegramBotIssue(state.botStatus) : null;
  return (
    <div className="space-y-4">
      <p className="text-sm">{t("components.telegram.connect.instructions")}</p>
      <div className="flex justify-center">
        {qrCode ? (
          <img
            src={qrCode}
            alt={t("components.telegram.connect.qrCode")}
            className="h-52 w-52 rounded-lg border border-border bg-white p-2"
          />
        ) : (
          <div className="h-52 w-52" />
        )}
      </div>
      <div className="text-center">
        <a
          href={start.url}
          target="_blank"
          rel="noreferrer"
          className={`inline-block ${primaryButtonClass}`}
        >
          {t("components.telegram.connect.open")}
        </a>
      </div>
      {issue ? (
        <Notice variant="warning">{t(issue)}</Notice>
      ) : (
        <p
          role="status"
          className="flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400"
        >
          <span className="spinner spinner-sm" />
          {t("components.telegram.connect.waiting")}
        </p>
      )}
    </div>
  );
}

/**
 * Shows a connect link and waits until someone opened it in Telegram and pressed Start.
 * Whoever that was has to be confirmed, because the link could have been passed on.
 */
export function TelegramConnectDialog({
  kind,
  title,
  start,
  question,
  confirmLabel,
  busy = false,
  onConfirm,
  onClose,
}: {
  kind: TelegramConnectKind;
  title: string;
  /** The link to show; the dialog is closed while there is none. */
  start: TelegramConnectStart | null;
  question: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: (account: TelegramAccount) => void;
  onClose: () => void;
}) {
  const close = () => {
    if (start) discardTelegramConnect(kind, start.id);
    onClose();
  };
  return (
    <Modal open={!!start} onClose={close} title={title}>
      {start && (
        <ConnectSteps
          key={start.id}
          kind={kind}
          start={start}
          question={question}
          confirmLabel={confirmLabel}
          busy={busy}
          onConfirm={onConfirm}
          onClose={close}
        />
      )}
    </Modal>
  );
}
