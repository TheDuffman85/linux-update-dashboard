import { useState } from "react";
import { Link } from "react-router";
import { TelegramConnectDialog } from "./TelegramConnectDialog";
import { useToast } from "../context/ToastContext";
import { useI18n } from "../lib/i18n";
import { useStartTelegramConnect, useTelegramSettings } from "../lib/telegram";
import type { TelegramConnectStart } from "../../shared/telegram";

const buttonClass =
  "px-3 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50";
const mutedTextClass = "text-xs text-slate-500 dark:text-slate-400";

export interface TelegramChat {
  chatId: string;
  chatDisplayName: string;
  /** The channel still sends with a bot of its own, from before the bot moved to Settings. */
  ownBot: boolean;
}

/** Picks the Telegram chat a notification goes to. */
export function TelegramChatField({
  value,
  onChange,
}: {
  value: TelegramChat;
  onChange: (value: TelegramChat) => void;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { data: settings } = useTelegramSettings();
  const startConnect = useStartTelegramConnect("chat");
  const [connect, setConnect] = useState<TelegramConnectStart | null>(null);

  return (
    <div className="rounded-lg border border-border p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">{t("components.telegram.chat.title")}</div>
          <div className={`${mutedTextClass} break-words`}>
            {value.chatId
              ? value.chatDisplayName || value.chatId
              : t("components.telegram.chat.none")}
          </div>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={!settings?.tokenStored || !settings.enabled || startConnect.isPending}
            onClick={() =>
              startConnect.mutate(undefined, {
                onSuccess: setConnect,
                onError: (err) => addToast(err.message, "danger"),
              })
            }
            className={buttonClass}
          >
            {startConnect.isPending ? (
              <span className="spinner spinner-sm" />
            ) : (
              t(value.chatId ? "components.telegram.chat.change" : "components.telegram.chat.connect")
            )}
          </button>
          {value.chatId && (
            <button
              type="button"
              // Another chat can only be connected through the bot in Settings.
              onClick={() => onChange({ chatId: "", chatDisplayName: "", ownBot: false })}
              className={buttonClass}
            >
              {t("components.telegram.chat.remove")}
            </button>
          )}
        </div>
      </div>
      {settings && !(settings.tokenStored && settings.enabled) && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          {t(settings.tokenStored ? "components.telegram.chat.turnedOff" : "components.telegram.chat.botMissing")}{" "}
          <Link to="/settings?tab=integrations" className="underline underline-offset-2 hover:opacity-80">
            {t("components.telegram.chat.openSettings")}
          </Link>
        </p>
      )}
      {value.ownBot && <p className={mutedTextClass}>{t("components.telegram.chat.ownBot")}</p>}

      <TelegramConnectDialog
        kind="chat"
        title={t("components.telegram.chat.connect")}
        start={connect}
        question={t("components.telegram.chat.confirmQuestion")}
        confirmLabel={t("components.telegram.chat.confirm")}
        onClose={() => setConnect(null)}
        onConfirm={(account) => {
          onChange({ chatId: account.id, chatDisplayName: account.name, ownBot: false });
          setConnect(null);
        }}
      />
    </div>
  );
}
