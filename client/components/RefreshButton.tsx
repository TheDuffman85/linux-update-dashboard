/** Checks a system, a group or the whole dashboard for updates. Phones show only the icon. */
export function RefreshButton({
  label,
  title = label,
  refreshing,
  refreshingLabel,
  disabled,
  onClick,
}: {
  label: string;
  /** Names what is refreshed when the label alone does not. */
  title?: string;
  refreshing: boolean;
  refreshingLabel: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={refreshing ? refreshingLabel : title}
      aria-label={refreshing || title === label ? undefined : title}
      className="inline-flex items-center gap-2 px-2 sm:px-3 h-[34px] text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 whitespace-nowrap"
    >
      {refreshing ? (
        <span className="flex items-center gap-1.5">
          <span className="spinner spinner-sm" />
          <span className="max-sm:sr-only">{refreshingLabel}</span>
        </span>
      ) : (
        <>
          <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" aria-hidden="true">
            <path d="M3 11a9 9 0 0 1 16-5l2 3M21 3v6h-6M21 13a9 9 0 0 1-16 5l-2-3M3 21v-6h6" />
          </svg>
          <span className="max-sm:sr-only">{label}</span>
        </>
      )}
    </button>
  );
}
