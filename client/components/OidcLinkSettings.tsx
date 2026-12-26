import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { AccountHolderForm } from "./AccountHolderForm";
import { Badge } from "./Badge";
import { Modal } from "./Modal";
import { Notice } from "./Notice";
import { useToast } from "../context/ToastContext";
import { useDateTime } from "../lib/date-time";
import { useI18n } from "../lib/i18n";
import {
  useConfirmOidcLink,
  useOidcLinkStatus,
  useStartOidcLink,
  useUnlinkOidc,
} from "../lib/oidc-link";

const OUTCOME_PARAM = "oidcLink";
const ERROR_OUTCOMES: Record<string, string> = {
  denied: "pages.settings.oidcLink.errorDenied",
  taken: "pages.settings.oidcLink.errorTaken",
  disabled: "pages.settings.oidcLink.errorDisabled",
  session: "pages.settings.oidcLink.errorSession",
  failed: "pages.settings.oidcLink.errorFailed",
};

const PROVIDER_STATUS = {
  current: { badge: "success", label: "pages.settings.oidcLink.statusLinked" },
  changed: { badge: "warning", label: "pages.settings.oidcLink.statusStale" },
  unavailable: { badge: "muted", label: "pages.settings.oidcLink.statusUnavailable" },
} as const;

const primaryButtonClass =
  "px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50";
const secondaryButtonClass =
  "px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50";

function issuerHost(issuer: string): string {
  try {
    return new URL(issuer).host;
  } catch {
    return issuer;
  }
}

export function OidcLinkSettings() {
  const { t } = useI18n();
  const { formatDate } = useDateTime();
  const { addToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const { data: status } = useOidcLinkStatus();
  const startLink = useStartOidcLink();
  const confirmLink = useConfirmOidcLink();
  const unlink = useUnlinkOidc();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [unlinkOpen, setUnlinkOpen] = useState(false);

  const outcome = searchParams.get(OUTCOME_PARAM);
  const pending = status?.pending ?? null;

  // The identity provider returns here with the outcome of the link in the URL.
  useEffect(() => {
    if (!outcome || !status) return;
    if (outcome === "confirm" && pending) {
      setConfirmOpen(true);
    } else {
      addToast(
        t(ERROR_OUTCOMES[outcome] ?? "pages.settings.oidcLink.errorSession"),
        "danger",
      );
    }
    setSearchParams(
      (params) => {
        params.delete(OUTCOME_PARAM);
        return params;
      },
      { replace: true },
    );
  }, [addToast, outcome, pending, setSearchParams, status, t]);

  if (!status || (!status.available && !status.link)) return null;

  const { link } = status;
  const roleLabel = (role: "admin" | "read-only") =>
    role === "admin"
      ? t("pages.settings.users.roleAdmin")
      : t("pages.settings.users.roleReadOnly");

  const handleStart = () => {
    startLink.mutate(undefined, {
      onSuccess: ({ redirectUrl }) => window.location.assign(redirectUrl),
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const loginUrl = `${window.location?.origin ?? ""}/login?local=1`;

  return (
    <div className="bg-white dark:bg-slate-800 rounded-xl border border-border p-4 md:p-6 mb-4">
      <h2 className="text-sm font-semibold mb-1">{t("pages.settings.oidcLink.title")}</h2>
      <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">
        {t(link ? "pages.settings.oidcLink.descriptionLinked" : "pages.settings.oidcLink.description")}
      </p>

      {link ? (
        <div className="flex flex-col gap-3 p-3 rounded-lg border border-border sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium truncate">{link.username}</span>
              <Badge variant={PROVIDER_STATUS[link.provider].badge} small>
                {t(PROVIDER_STATUS[link.provider].label)}
              </Badge>
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {[
                issuerHost(link.issuer),
                t("pages.settings.oidcLink.ssoAccess", { role: roleLabel(link.role) }),
                t("pages.settings.oidcLink.linkedOn", {
                  date: formatDate(new Date(link.linkedAt + "Z")),
                }),
              ].join(" · ")}
            </p>
          </div>
          {status.canManage && (
            <button
              type="button"
              onClick={() => setUnlinkOpen(true)}
              className={`shrink-0 self-start sm:self-auto ${secondaryButtonClass}`}
            >
              {t("pages.settings.oidcLink.unlink")}
            </button>
          )}
        </div>
      ) : (
        status.canManage && (
          <button
            type="button"
            onClick={handleStart}
            disabled={startLink.isPending}
            className={primaryButtonClass}
          >
            {t("pages.settings.oidcLink.link")}
          </button>
        )
      )}

      <div className="mt-4 space-y-3 empty:hidden">
        {link?.provider === "changed" && (
          <Notice variant="warning" title={t("pages.settings.oidcLink.staleTitle")}>
            {t("pages.settings.oidcLink.stale")}
          </Notice>
        )}
        {link?.provider === "unavailable" && (
          <Notice variant="info" title={t("pages.settings.oidcLink.unavailableTitle")}>
            {t("pages.settings.oidcLink.unavailable")}
          </Notice>
        )}
        {link?.method === "username" && (
          <Notice variant="warning" title={t("pages.settings.oidcLink.unverifiedTitle")}>
            {t("pages.settings.oidcLink.unverified")}
          </Notice>
        )}
        {status.canManage && !status.totpEnabled && (
          <Notice variant="warning" title={t("pages.settings.oidcLink.totpWarningTitle")}>
            {t("pages.settings.oidcLink.totpWarning")}
          </Notice>
        )}
        {status.canManage && status.passwordLoginDisabled && (
          <Notice variant="warning" title={t("pages.settings.oidcLink.passwordLoginWarningTitle")}>
            {t("pages.settings.oidcLink.passwordLoginWarning")}
          </Notice>
        )}
        {link && (
          <Notice variant="info" title={t("pages.settings.oidcLink.recoveryTitle")}>
            <p>{t("pages.settings.oidcLink.recovery")}</p>
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt className="opacity-75">{t("pages.setup.username")}</dt>
              <dd className="font-medium break-all">{status.username}</dd>
              <dt className="opacity-75">{t("pages.settings.oidcLink.recoveryPage")}</dt>
              <dd className="break-all">
                <a href={loginUrl} className="underline underline-offset-2 hover:opacity-80">
                  {loginUrl}
                </a>
              </dd>
            </dl>
          </Notice>
        )}
        {!status.canManage && (
          <Notice variant="info" title={t("pages.settings.oidcLink.ssoSessionHintTitle")}>
            {t("pages.settings.oidcLink.ssoSessionHint")}
          </Notice>
        )}
      </div>

      <Modal
        open={confirmOpen && !!pending}
        onClose={() => setConfirmOpen(false)}
        title={t("pages.settings.oidcLink.confirmTitle")}
      >
        {pending && (
          <div className="space-y-4">
            <p className="text-sm">
              {t("pages.settings.oidcLink.confirmMessage", {
                identity: pending.username,
                issuer: issuerHost(pending.issuer),
                username: status.username,
              })}
            </p>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {t("pages.settings.oidcLink.confirmRole", { role: roleLabel(pending.role) })}
            </p>
            {pending.merge && (
              <Notice variant="warning">
                {t("pages.settings.oidcLink.mergeWarning", {
                  username: pending.merge.username,
                })}
                {pending.merge.apiTokenCount > 0 &&
                  ` ${t("pages.settings.oidcLink.mergeTokensWarning", {
                    count: pending.merge.apiTokenCount,
                  })}`}
              </Notice>
            )}
            <AccountHolderForm
              idPrefix="oidc-link"
              totpEnabled={status.totpEnabled}
              submitLabel={t("pages.settings.oidcLink.confirm")}
              busy={confirmLink.isPending}
              onCancel={() => setConfirmOpen(false)}
              onSubmit={(proof, onError) =>
                confirmLink.mutate(proof, {
                  onSuccess: () => {
                    addToast(t("pages.settings.oidcLink.linked"), "success");
                    setConfirmOpen(false);
                  },
                  onError: (err) => onError(err.message),
                })
              }
            />
          </div>
        )}
      </Modal>

      <Modal
        open={unlinkOpen}
        onClose={() => setUnlinkOpen(false)}
        title={t("pages.settings.oidcLink.unlinkTitle")}
      >
        <div className="space-y-4">
          <p className="text-sm">{t("pages.settings.oidcLink.unlinkMessage")}</p>
          {status.ssoTokenCount > 0 && (
            <Notice variant="warning">
              {t("pages.settings.oidcLink.unlinkTokensWarning", {
                count: status.ssoTokenCount,
              })}
            </Notice>
          )}
          <AccountHolderForm
            idPrefix="oidc-link"
            totpEnabled={status.totpEnabled}
            danger
            submitLabel={t("pages.settings.oidcLink.unlink")}
            busy={unlink.isPending}
            onCancel={() => setUnlinkOpen(false)}
            onSubmit={(proof, onError) =>
              unlink.mutate(proof, {
                onSuccess: () => {
                  addToast(t("pages.settings.oidcLink.unlinked"), "success");
                  setUnlinkOpen(false);
                },
                onError: (err) => onError(err.message),
              })
            }
          />
        </div>
      </Modal>
    </div>
  );
}
