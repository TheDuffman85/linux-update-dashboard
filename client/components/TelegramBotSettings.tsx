import { useState } from "react";
import { Link } from "react-router";
import { Badge } from "./Badge";
import { ConfirmDialog } from "./ConfirmDialog";
import { FeatureToggle } from "./FeatureToggle";
import { IntegrationCard } from "./IntegrationCard";
import { Notice } from "./Notice";
import { telegramBotIssue } from "./TelegramConnectDialog";
import { useToast } from "../context/ToastContext";
import { useI18n } from "../lib/i18n";
import {
  telegramUrl,
  useTelegramSettings,
  useUpdateTelegramSettings,
  type TelegramSettingsChanges,
} from "../lib/telegram";
import { TELEGRAM_ACCESS_DAYS_OPTIONS } from "../../shared/telegram";

const inputClass =
  "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm disabled:opacity-60";
const labelClass =
  "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";
const hintClass = "mt-1 text-xs text-slate-500 dark:text-slate-400";
const NO_LIMIT = "none";

/** The Telegram bot of this instance: its token, and what users can do through it. */
export function TelegramBotSettings() {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { data: settings } = useTelegramSettings();
  const update = useUpdateTelegramSettings();
  const [botToken, setBotToken] = useState("");
  const [removeOpen, setRemoveOpen] = useState(false);

  const save = (changes: TelegramSettingsChanges, onDone?: () => void) => {
    update.mutate(changes, {
      onSuccess: () => {
        addToast(t("components.telegram.bot.saved"), "success");
        onDone?.();
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const issue = settings?.tokenStored && settings.enabled ? telegramBotIssue(settings.botStatus) : null;
  const accessDays = settings?.accessDays ?? null;
  // An interval set through the API is shown too.
  const accessOptions = [...new Set([...TELEGRAM_ACCESS_DAYS_OPTIONS, ...(accessDays ? [accessDays] : [])])]
    .sort((a, b) => a - b);

  return (
    <IntegrationCard
      title="Telegram"
      description={t("components.telegram.bot.description")}
      badge={settings?.tokenStored && settings.enabled && (
        <Badge
          variant={issue ? (settings.botStatus === "invalid-token" ? "danger" : "warning") : "success"}
          small
        >
          {t(issue ? "components.telegram.bot.statusProblem" : "components.telegram.bot.statusConfigured")}
        </Badge>
      )}
      // The switch is also for notifications with their own bot, which work without the one set up here.
      state={settings && {
        configured: settings.tokenStored || settings.ownBotChannels.length > 0,
        enabled: settings.enabled,
      }}
      busy={update.isPending}
      onToggle={(enabled) => save({ enabled })}
      notice={settings && settings.ownBotChannels.length > 0 && (
        <Notice variant="info" title={t("components.telegram.bot.ownBotsTitle")}>
          <p>{t("components.telegram.bot.ownBots")}</p>
          <ul className="mt-1 list-disc pl-5">
            {settings.ownBotChannels.map((channel) => (
              <li key={channel.id} className="break-words">{channel.name}</li>
            ))}
          </ul>
          <Link to="/notifications" className="mt-1 inline-block underline underline-offset-2 hover:opacity-80">
            {t("components.telegram.bot.openNotifications")}
          </Link>
        </Notice>
      )}
    >
      {settings && (
        <div className="space-y-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (botToken.trim()) save({ botToken: botToken.trim() }, () => setBotToken(""));
            }}
          >
            <label htmlFor="telegram-bot-token" className={labelClass}>
              {t("components.telegram.bot.token")}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="telegram-bot-token"
                type="password"
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                autoComplete="off"
                placeholder={settings.tokenStored ? t("common.unchanged") : "123456789:AA..."}
                className={inputClass}
              />
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={!botToken.trim() || update.isPending}
                  className="shrink-0 whitespace-nowrap px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
                >
                  {update.isPending && update.variables?.botToken ? (
                    <span className="spinner spinner-sm" />
                  ) : (
                    t("common.save")
                  )}
                </button>
                {settings.tokenStored && (
                  <button
                    type="button"
                    disabled={update.isPending}
                    onClick={() => setRemoveOpen(true)}
                    className="shrink-0 whitespace-nowrap px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
                  >
                    {t("components.telegram.bot.remove")}
                  </button>
                )}
              </div>
            </div>
            <p className={hintClass}>
              {t(settings.tokenStored ? "components.telegram.bot.tokenChangeHelp" : "components.telegram.bot.tokenHelp")}
            </p>
            {settings.tokenStored && settings.botUsername && (
              <p className="mt-2 text-sm">
                <a
                  href={telegramUrl(settings.botUsername)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-blue-600 dark:text-blue-400 hover:underline"
                >
                  @{settings.botUsername}
                </a>
              </p>
            )}
          </form>

          {issue && <Notice variant="warning">{t(issue)}</Notice>}

          <div className="space-y-4 border-t border-border pt-4">
            <FeatureToggle
              checked={settings.commandsEnabled}
              disabled={update.isPending || (!settings.tokenStored && !settings.commandsEnabled)}
              onChange={(commandsEnabled) => save({ commandsEnabled })}
              label={t("components.telegram.bot.commands")}
              description={t("components.telegram.bot.commandsHelp")}
            />
            {settings.commandsEnabled && (
              <>
                <FeatureToggle
                  checked={settings.upgradesEnabled}
                  disabled={update.isPending}
                  onChange={(upgradesEnabled) => save({ upgradesEnabled })}
                  label={t("components.telegram.bot.upgrades")}
                  description={t("components.telegram.bot.upgradesHelp")}
                />
                <div className="sm:max-w-sm">
                  <label htmlFor="telegram-access-days" className={labelClass}>
                    {t("components.telegram.bot.accessDays")}
                  </label>
                  <select
                    id="telegram-access-days"
                    value={accessDays ?? NO_LIMIT}
                    disabled={update.isPending}
                    onChange={(e) =>
                      save({ accessDays: e.target.value === NO_LIMIT ? null : Number(e.target.value) })
                    }
                    className={inputClass}
                  >
                    {accessOptions.map((days) => (
                      <option key={days} value={days}>
                        {t("components.telegram.bot.accessAfterDays", { count: days })}
                      </option>
                    ))}
                    <option value={NO_LIMIT}>{t("components.telegram.bot.accessNoLimit")}</option>
                  </select>
                  <p className={hintClass}>{t("components.telegram.bot.accessDaysHelp")}</p>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {t("components.telegram.bot.connectionCount", { count: settings.connectionCount })}
                  {" · "}
                  <Link to="/settings" className="text-blue-600 dark:text-blue-400 hover:underline">
                    {t("components.telegram.bot.connectOwn")}
                  </Link>
                </p>
                <Notice variant="warning">{t("components.telegram.bot.risk")}</Notice>
              </>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={removeOpen}
        onClose={() => setRemoveOpen(false)}
        onConfirm={() => save({ botToken: "" }, () => setRemoveOpen(false))}
        title={t("components.telegram.bot.removeTitle")}
        message={t("components.telegram.bot.removeMessage")}
        confirmLabel={t("components.telegram.bot.remove")}
        danger
        loading={update.isPending}
      />
    </IntegrationCard>
  );
}
