import { useState } from "react";
import { AccountHolderForm } from "./AccountHolderForm";
import { Badge } from "./Badge";
import { ConfirmDialog } from "./ConfirmDialog";
import { FeatureToggle } from "./FeatureToggle";
import { Modal } from "./Modal";
import { Notice } from "./Notice";
import { TelegramConnectDialog } from "./TelegramConnectDialog";
import { useAuth } from "../context/AuthContext";
import { useToast } from "../context/ToastContext";
import { ApiError } from "../lib/client";
import { useDateTime } from "../lib/date-time";
import { useI18n } from "../lib/i18n";
import { useVisibleSystems } from "../lib/systems";
import {
  describeTelegramAccount,
  useAccountTelegram,
  useConfirmTelegramAccount,
  useDisconnectTelegram,
  useStartTelegramConnect,
  useUpdateTelegramLink,
} from "../lib/telegram";
import type { TelegramConnectStart, TelegramLinkSummary } from "../../shared/telegram";

const primaryButtonClass =
  "px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50";
const secondaryButtonClass =
  "px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50";

function SystemScopeForm({
  link,
  busy,
  onSave,
  onCancel,
}: {
  link: TelegramLinkSummary;
  busy: boolean;
  onSave: (systemIds: number[] | null) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const { data: systems } = useVisibleSystems();
  const [all, setAll] = useState(link.systemIds === null);
  const [selected, setSelected] = useState(link.systemIds ?? []);

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(all ? null : selected);
      }}
    >
      <p className="text-sm text-slate-500 dark:text-slate-400">
        {t("components.telegram.account.systemsHelp")}
      </p>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
        <span className="text-sm font-medium">{t("pages.notifications.allSystems")}</span>
      </label>
      {!all && (
        <div className="max-h-60 overflow-y-auto rounded-lg border border-border p-2 space-y-1">
          {(systems ?? []).map((system) => (
            <label
              key={system.id}
              className="flex items-center gap-2 px-2 py-1 rounded hover:bg-slate-50 dark:hover:bg-slate-700/50"
            >
              <input
                type="checkbox"
                checked={selected.includes(system.id)}
                onChange={(e) =>
                  setSelected((prev) =>
                    e.target.checked ? [...prev, system.id] : prev.filter((id) => id !== system.id),
                  )
                }
              />
              <span className="text-sm">{system.name}</span>
              <span className="text-xs text-slate-400">{system.hostname}</span>
            </label>
          ))}
        </div>
      )}
      <div className="flex justify-end gap-3">
        <button type="button" onClick={onCancel} disabled={busy} className={`!px-4 !py-2 ${secondaryButtonClass}`}>
          {t("common.cancel")}
        </button>
        <button type="submit" disabled={busy} className={primaryButtonClass}>
          {busy ? <span className="spinner spinner-sm" /> : t("common.save")}
        </button>
      </div>
    </form>
  );
}

/** The signed-in user's Telegram accounts that can send commands to the bot. */
export function AccountTelegramSettings() {
  const { t } = useI18n();
  const { formatDate } = useDateTime();
  const { addToast } = useToast();
  const { user, totpEnabled } = useAuth();
  const { data: state } = useAccountTelegram();
  const startConnect = useStartTelegramConnect("account");
  const confirmAccount = useConfirmTelegramAccount();
  const updateLink = useUpdateTelegramLink();
  const disconnect = useDisconnectTelegram();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [connect, setConnect] = useState<TelegramConnectStart | null>(null);
  const [scopeTarget, setScopeTarget] = useState<TelegramLinkSummary | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<TelegramLinkSummary | null>(null);

  if (!state || (!state.available && state.links.length === 0)) return null;

  const showError = (err: Error) => addToast(err.message, "danger");

  const handleConnect = () => {
    if (user?.authMethod !== "oidc") {
      setPasswordOpen(true);
      return;
    }
    startConnect.mutate(undefined, {
      onSuccess: setConnect,
      onError: (err) =>
        addToast(
          err instanceof ApiError && err.details.code === "RECENT_SIGN_IN_REQUIRED"
            ? t("components.telegram.account.signInAgain")
            : err.message,
          "danger",
        ),
    });
  };

  const changeLink = (
    changes: Parameters<typeof updateLink.mutate>[0],
    onDone?: () => void,
  ) =>
    updateLink.mutate(changes, {
      onSuccess: () => {
        addToast(t("components.telegram.account.updated"), "success");
        onDone?.();
      },
      onError: showError,
    });

  return (
    <div className="bg-white dark:bg-slate-800 rounded-xl border border-border p-4 md:p-6 mb-4">
      <h2 className="text-sm font-semibold mb-1">Telegram</h2>
      <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">
        {t("components.telegram.account.description")}
      </p>

      <div className="space-y-3">
        {!state.available && (
          <Notice variant="info">{t("components.telegram.account.commandsOff")}</Notice>
        )}

        {state.links.map((link) => {
          const busy = updateLink.isPending && updateLink.variables?.id === link.id;
          return (
            <div key={link.id} className="p-3 rounded-lg border border-border space-y-3">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium break-words">
                      {describeTelegramAccount(link.account)}
                    </span>
                    {link.paused && (
                      <Badge variant="warning" small>
                        {t("components.telegram.account.paused")}
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {[
                      t("components.telegram.account.connectedOn", {
                        date: formatDate(new Date(`${link.linkedAt.replace(" ", "T")}Z`)),
                      }),
                      link.systemIds === null
                        ? t("pages.notifications.allSystems")
                        : t("components.telegram.account.systemCount", { count: link.systemIds.length }),
                      link.pausesAt && !link.paused
                        ? t("components.telegram.account.pausesOn", {
                            date: formatDate(new Date(link.pausesAt)),
                          })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  {link.editable && (
                    <button type="button" disabled={busy} onClick={() => setScopeTarget(link)} className={secondaryButtonClass}>
                      {t("pages.notifications.systems")}
                    </button>
                  )}
                  <button type="button" onClick={() => setDisconnectTarget(link)} className={secondaryButtonClass}>
                    {t("components.telegram.account.disconnect")}
                  </button>
                </div>
              </div>
              {state.upgradesAvailable && link.editable && (
                <FeatureToggle
                  checked={link.allowUpgrades}
                  disabled={busy}
                  onChange={(allowUpgrades) => changeLink({ id: link.id, allowUpgrades })}
                  label={t("components.telegram.account.allowUpgrades")}
                  description={t("components.telegram.account.allowUpgradesHelp")}
                />
              )}
              {link.migrated && (
                <Notice variant="info" title={t("components.telegram.account.migratedTitle")}>
                  <p>{t("components.telegram.account.migrated")}</p>
                  {link.editable && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => changeLink({ id: link.id })}
                      className="mt-1 underline underline-offset-2 hover:opacity-80"
                    >
                      {t("components.telegram.account.migratedConfirm")}
                    </button>
                  )}
                </Notice>
              )}
            </div>
          );
        })}

        {state.available && (
          <button
            type="button"
            onClick={handleConnect}
            disabled={startConnect.isPending}
            className={primaryButtonClass}
          >
            {t(state.links.length > 0 ? "components.telegram.account.connectAnother" : "components.telegram.account.connect")}
          </button>
        )}
        {state.links.length > 0 && user?.authMethod !== "oidc" && (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t("components.telegram.account.passwordHint")}
          </p>
        )}
      </div>

      <Modal
        open={passwordOpen}
        onClose={() => setPasswordOpen(false)}
        title={t("components.telegram.account.connect")}
      >
        <div className="space-y-4">
          <p className="text-sm">{t("components.telegram.account.passwordMessage")}</p>
          <AccountHolderForm
            idPrefix="telegram-connect"
            totpEnabled={totpEnabled}
            submitLabel={t("components.telegram.account.continue")}
            busy={startConnect.isPending}
            onCancel={() => setPasswordOpen(false)}
            onSubmit={(proof, onError) =>
              startConnect.mutate(proof, {
                onSuccess: (start) => {
                  setPasswordOpen(false);
                  setConnect(start);
                },
                onError: (err) => onError(err.message),
              })
            }
          />
        </div>
      </Modal>

      <TelegramConnectDialog
        kind="account"
        title={t("components.telegram.account.connect")}
        start={connect}
        question={t("components.telegram.account.confirmQuestion")}
        confirmLabel={t("components.telegram.account.confirm")}
        busy={confirmAccount.isPending}
        onClose={() => setConnect(null)}
        onConfirm={(account) => {
          if (!connect) return;
          confirmAccount.mutate(
            { id: connect.id, telegramUserId: account.id },
            {
              onSuccess: () => {
                addToast(t("components.telegram.account.connected"), "success");
                setConnect(null);
              },
              onError: (err) => {
                showError(err);
                setConnect(null);
              },
            },
          );
        }}
      />

      <Modal
        open={!!scopeTarget}
        onClose={() => setScopeTarget(null)}
        title={t("pages.notifications.systems")}
      >
        {scopeTarget && (
          <SystemScopeForm
            link={scopeTarget}
            busy={updateLink.isPending}
            onCancel={() => setScopeTarget(null)}
            onSave={(systemIds) => changeLink({ id: scopeTarget.id, systemIds }, () => setScopeTarget(null))}
          />
        )}
      </Modal>

      <ConfirmDialog
        open={!!disconnectTarget}
        onClose={() => setDisconnectTarget(null)}
        onConfirm={() => {
          if (!disconnectTarget) return;
          disconnect.mutate(disconnectTarget.id, {
            onSuccess: () => addToast(t("components.telegram.account.disconnected"), "success"),
            onError: showError,
            onSettled: () => setDisconnectTarget(null),
          });
        }}
        title={t("components.telegram.account.disconnectTitle")}
        message={t("components.telegram.account.disconnectMessage", {
          account: disconnectTarget ? describeTelegramAccount(disconnectTarget.account) : "",
        })}
        confirmLabel={t("components.telegram.account.disconnect")}
        danger
        loading={disconnect.isPending}
      />
    </div>
  );
}
