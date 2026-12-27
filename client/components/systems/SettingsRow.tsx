import { useId, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

/** The list the rows of a system form tab are in. */
export function SettingsList({ children }: { children: ReactNode }) {
  return <ul className="divide-y divide-border rounded-lg border border-border">{children}</ul>;
}

/** Red button in a row, for dropping what the system holds for it. */
export function RemoveRowButton({ label, ...button }: {
  label: string;
  title: string;
  "aria-label": string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      {...button}
      className="px-2 py-1 text-xs rounded-lg border border-border text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 transition-colors"
    >
      {label}
    </button>
  );
}

/** One row of a system form tab: a name with its controls, and more settings folded in below. */
export function SettingsRow({
  name,
  badges,
  muted = false,
  foldLabel,
  foldAriaLabel,
  summary,
  before,
  after,
  children,
}: {
  name: string;
  badges?: ReactNode;
  /** For a row that has no effect at the moment. */
  muted?: boolean;
  foldLabel: string;
  /** Names the row, as many of the buttons are on the page. */
  foldAriaLabel: string;
  /** Shown while the row is folded. */
  summary?: ReactNode;
  /** Controls before and after the button that unfolds the row. */
  before?: ReactNode;
  after?: ReactNode;
  /** What is folded in; without it there is nothing to unfold. */
  children?: ReactNode;
}) {
  const contentId = useId();
  const [expanded, setExpanded] = useState(false);

  return (
    <li className="px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className={`flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium ${
          muted ? "text-slate-400" : "text-slate-700 dark:text-slate-200"
        }`}>
          {name}
          {badges}
        </div>
        <div className="ms-auto flex shrink-0 items-center gap-3">
          {before}
          {children && (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
              aria-controls={contentId}
              aria-label={foldAriaLabel}
              className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-border text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-700 transition-colors"
            >
              {foldLabel}
              <svg
                className={`w-3.5 h-3.5 transition-transform ${expanded ? "rotate-180" : ""}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>
          )}
          {after}
        </div>
      </div>

      {!expanded && summary}

      {children && (
        <div
          id={contentId}
          hidden={!expanded}
          // The browser cannot point at a field that is folded away, and saving would
          // seem to do nothing: unfold it before the browser looks for it.
          onInvalidCapture={() => {
            if (!expanded) flushSync(() => setExpanded(true));
          }}
          className="mt-3 border-t border-border pt-3"
        >
          {children}
        </div>
      )}
    </li>
  );
}
