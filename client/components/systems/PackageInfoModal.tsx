import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Modal } from "../Modal";
import { TerminalText } from "../TerminalText";
import { useI18n } from "../../lib/i18n";
import {
  fetchPackageInfo,
  packageInfoQueryKey,
  packageSummaryKey,
  usePackageInfo,
  type PackageInfo,
  type PackageInfoTarget,
} from "../../lib/systems";

/** Only http(s) links are rendered; the server already filters, this keeps the client safe on its own. */
export function getSafeHomepage(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export interface PackageRefreshError {
  /** packageSummaryKey() of the package whose refresh failed. */
  key: string;
  message: string;
}

/** A failed refresh only shows for the package it was for. */
export function getVisibleRefreshError(error: PackageRefreshError | null, targetKey: string | null): string | null {
  return error && targetKey !== null && error.key === targetKey ? error.message : null;
}

export function PackageInfoContent({
  info,
  summaryFallback,
}: {
  info: PackageInfo;
  summaryFallback?: string | null;
}) {
  const { t } = useI18n();
  const { details } = info;
  const summary = details.summary ?? summaryFallback ?? null;
  const homepage = getSafeHomepage(details.homepage);
  const fields: Array<{ label: string; value: string | null }> = [
    { label: t("pages.systemDetail.packageInfo.version"), value: details.version },
    { label: t("pages.systemDetail.architecture"), value: details.architecture },
    { label: t("pages.systemDetail.packageInfo.license"), value: details.license },
    { label: t("pages.systemDetail.packageInfo.maintainer"), value: details.maintainer },
    { label: t("pages.systemDetail.packageInfo.installedSize"), value: details.installedSize },
    { label: t("pages.systemDetail.packageInfo.downloadSize"), value: details.downloadSize },
    { label: t("pages.systemDetail.packageInfo.source"), value: details.repository },
  ].filter((field) => field.value);
  // Custom package managers have no parser, so their output is the content.
  const rawOnly = !details.summary && !details.description && !homepage && fields.length === 0 && !!info.raw.trim();

  return (
    <div className="space-y-4 text-sm">
      {summary ? <p className="font-medium">{summary}</p> : null}
      {details.description ? (
        // Plain text only: package metadata is never rendered as HTML.
        <p className="whitespace-pre-wrap break-words text-slate-600 dark:text-slate-300">{details.description}</p>
      ) : !summary && !rawOnly ? (
        <p className="text-slate-500 dark:text-slate-400">{t("pages.systemDetail.packageInfo.noDescription")}</p>
      ) : null}

      {(homepage || fields.length > 0) && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5">
          {homepage && (
            <>
              <dt className="text-slate-500 dark:text-slate-400">{t("pages.systemDetail.packageInfo.homepage")}</dt>
              <dd className="min-w-0 break-all">
                <a href={homepage} target="_blank" rel="noopener noreferrer" className="text-blue-600 dark:text-blue-400 hover:underline">
                  {homepage}
                </a>
              </dd>
            </>
          )}
          {fields.map((field) => (
            <div key={field.label} className="contents">
              <dt className="text-slate-500 dark:text-slate-400">{field.label}</dt>
              <dd className="min-w-0 break-words">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {info.raw.trim() ? (
        <details className="rounded-lg border border-border" open={rawOnly}>
          <summary className="px-3 py-2 cursor-pointer select-none text-slate-500 dark:text-slate-400">
            {t("pages.systemDetail.packageInfo.rawOutput")}
          </summary>
          <pre className="max-h-80 overflow-auto border-t border-border bg-slate-950 text-slate-100 p-3 text-xs whitespace-pre-wrap break-words">
            <TerminalText text={info.raw} />
          </pre>
        </details>
      ) : null}
    </div>
  );
}

export function PackageInfoModal({
  systemId,
  target,
  summary,
  detailsVersion = null,
  onClose,
}: {
  systemId: number;
  target: PackageInfoTarget | null;
  /** Inventory summary shown while the live lookup runs, and when it has none. */
  summary?: string | null;
  /** The system's packageInfoVersion, so details expire with the server's cache. */
  detailsVersion?: string | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const query = usePackageInfo(systemId, target, detailsVersion);
  // Refresh state belongs to one package: closing the window or opening another
  // package must not show this package's refresh error or spinner.
  const targetKey = target ? packageSummaryKey(target.pkgManager, target.packageName) : null;
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<PackageRefreshError | null>(null);

  async function handleRefresh() {
    if (!target || !targetKey) return;
    setRefreshingKey(targetKey);
    setRefreshError(null);
    try {
      const info = await fetchPackageInfo(systemId, target, { refresh: true });
      queryClient.setQueryData(packageInfoQueryKey(systemId, target, detailsVersion), info);
    } catch (error) {
      setRefreshError({ key: targetKey, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setRefreshingKey((current) => (current === targetKey ? null : current));
    }
  }

  function handleClose() {
    setRefreshError(null);
    onClose();
  }

  const refreshing = targetKey !== null && refreshingKey === targetKey;
  const busy = query.isFetching || refreshing;
  const errorMessage = getVisibleRefreshError(refreshError, targetKey) ?? (query.error instanceof Error ? query.error.message : null);

  return (
    <Modal open={target !== null} onClose={handleClose} title={target?.packageName ?? ""}>
      {target && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>
              {t("pages.systemDetail.manager")}: <span className="font-mono">{target.pkgManager}</span>
              {" · "}
              {t("pages.systemDetail.packageInfo.readLive")}
            </span>
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={busy}
              className="px-2 py-1 rounded border border-border hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50"
            >
              {t("pages.systemDetail.packageInfo.refresh")}
            </button>
          </div>

          {errorMessage && !busy ? (
            <div role="alert" className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 p-3 text-sm space-y-2">
              <p className="font-medium text-red-700 dark:text-red-300">{t("pages.systemDetail.packageInfo.error")}</p>
              <pre className="whitespace-pre-wrap break-words text-xs text-red-700 dark:text-red-300">{errorMessage}</pre>
              {summary ? <p className="text-slate-600 dark:text-slate-300">{summary}</p> : null}
            </div>
          ) : query.data && !refreshing ? (
            <PackageInfoContent info={query.data} summaryFallback={summary} />
          ) : (
            <div className="space-y-2 text-sm" role="status">
              {summary ? <p className="font-medium">{summary}</p> : null}
              <p className="text-slate-500 dark:text-slate-400">{t("pages.systemDetail.packageInfo.loading")}</p>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
