import type { useScripts } from "../../lib/scripts";
import { useI18n } from "../../lib/i18n";

/**
 * Shown while the scripts and package manager definitions failed to load. A dialog
 * that needs them cannot be saved until they do: it would save without them. Where only
 * a part needs them, `message` says so.
 */
export function ScriptDefinitionsLoadError({ scripts, message }: {
  scripts: ReturnType<typeof useScripts>;
  message?: string;
}) {
  const { t } = useI18n();
  if (scripts.data || !scripts.isError) return null;
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600 dark:border-red-900/60 dark:bg-red-900/20 dark:text-red-400">
      <span className="min-w-0">{message ?? t("components.systemForm.scriptsLoadFailed")}</span>
      <button
        type="button"
        onClick={() => void scripts.refetch()}
        disabled={scripts.isFetching}
        className="shrink-0 rounded-lg border border-border px-3 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-white disabled:opacity-50 dark:text-slate-300 dark:hover:bg-slate-700"
      >
        {scripts.isFetching ? <span className="spinner spinner-sm" /> : t("common.tryAgain")}
      </button>
    </div>
  );
}
