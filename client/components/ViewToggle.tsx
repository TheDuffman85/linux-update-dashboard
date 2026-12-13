import { useI18n } from "../lib/i18n";

export function ViewToggle({
  gridView,
  onChange,
}: {
  gridView: boolean;
  onChange: (grid: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="inline-flex shrink-0 rounded-lg bg-surface border border-border p-0.5">
      {[false, true].map((grid) => {
        const label = t(grid ? "pages.dashboard.gridView" : "pages.dashboard.listView");
        return (
          <button
            key={String(grid)}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={gridView === grid}
            onClick={() => onChange(grid)}
            className="p-2 rounded text-slate-500 hover:bg-surface-hover dark:text-slate-400 aria-pressed:bg-slate-100 aria-pressed:text-slate-900 dark:aria-pressed:bg-slate-700 dark:aria-pressed:text-white"
          >
            <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinejoin="round" strokeLinecap="round" strokeWidth="2" aria-hidden="true">
              <path d={grid ? "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z" : "M8 5h13M8 12h13M8 19h13M3 5h.1M3 12h.1M3 19h.1"} />
            </svg>
          </button>
        );
      })}
    </div>
  );
}
