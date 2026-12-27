import { createContext, useContext, useState, type ReactNode } from "react";
import { useI18n } from "../lib/i18n";

export type BannerSeverity = "danger" | "warning" | "info";

export interface StackedBanner {
  key: string;
  severity: BannerSeverity;
  /** Grey instead of the severity's color, for a plain note. */
  neutral?: boolean;
  /** Drawn inside the stack's box. Needs a BannerContent, which shows a lone banner's dismiss button. */
  content: ReactNode;
  /** Omit when this user may not dismiss the banner. */
  dismiss?: () => void;
  dismissDisabled?: boolean;
}

export interface BannerSelection {
  key: string;
  index: number;
}

const TONES: Record<BannerSeverity | "neutral", string> = {
  danger: "border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300",
  warning: "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300",
  info: "border-blue-300 bg-blue-50 text-blue-800 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-200",
  neutral: "border-border bg-slate-50 text-slate-600 dark:bg-slate-800/60 dark:text-slate-300",
};

const ICON_PATHS = {
  warning: "M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z",
  info: "M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z",
  lock: "M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z",
};

const SEVERITY_ORDER: BannerSeverity[] = ["danger", "warning", "info"];

/** Most severe first; banners of the same severity keep their order. */
export function sortBannersBySeverity(banners: StackedBanner[]): StackedBanner[] {
  return [...banners].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
}

/**
 * The banner to show: the first one until the user moves, then the one they
 * chose. When that one is gone, the banner that took its place.
 */
export function getShownBannerIndex(keys: string[], selection: BannerSelection | null): number {
  if (!selection) return 0;
  const index = keys.indexOf(selection.key);
  return index >= 0 ? index : Math.max(0, Math.min(selection.index, keys.length - 1));
}

interface BannerLayout {
  /** The stack's controls are in the top row, so the banner puts its icon and title there too. */
  topRow: boolean;
  /** A lone banner's dismiss button, which BannerContent lines up with its own buttons. */
  dismissButton?: ReactNode;
}

const BannerLayoutContext = createContext<BannerLayout>({ topRow: false });

/** Icon, title, text and buttons of one banner. */
export function BannerContent({
  icon,
  title,
  actions,
  tall = false,
  children,
}: {
  icon: keyof typeof ICON_PATHS;
  title?: ReactNode;
  actions?: ReactNode;
  /** Keeps the dismiss button at the top, for content such as command output. */
  tall?: boolean;
  children?: ReactNode;
}) {
  const { topRow, dismissButton } = useContext(BannerLayoutContext);
  const iconElement = (
    <svg className="size-5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={ICON_PATHS[icon]} />
    </svg>
  );

  if (topRow) {
    // Without a title, the text itself takes the top row.
    const body = title ? children : null;
    const hasBody = !!body || !!actions;
    return (
      <div className="text-sm">
        {/* The end padding keeps the title clear of the stack's controls. */}
        <div className={`flex min-h-9 gap-3 py-2 ps-4 pe-44 ${hasBody ? "border-b border-current/15" : ""}`}>
          {iconElement}
          <div className={`min-w-0 flex-1 ${title ? "font-medium" : ""}`}>{title || children}</div>
        </div>
        {hasBody && (
          <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1 space-y-1">{body}</div>
            {actions && <div className="flex flex-wrap justify-end gap-2 sm:shrink-0">{actions}</div>}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex gap-3 px-4 py-3 text-sm">
      <div className="flex min-w-0 flex-1 flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 gap-3">
          {iconElement}
          <div className="min-w-0 flex-1 space-y-1">
            {title && <div className="font-medium">{title}</div>}
            {children}
          </div>
        </div>
        {actions && (
          // In their own row, the buttons end at the box's edge, below the dismiss button.
          <div className={`flex flex-wrap justify-end gap-2 ps-8 sm:shrink-0 sm:ps-0 ${dismissButton ? "max-sm:-me-8" : ""}`}>
            {actions}
          </div>
        )}
      </div>
      {dismissButton && (
        <div className={`-my-1 -me-2 shrink-0 self-start ${tall ? "" : "sm:self-center"}`}>{dismissButton}</div>
      )}
    </div>
  );
}

/** A box that shows one banner at a time, with its controls inside. */
export function BannerStack({ banners }: { banners: StackedBanner[] }) {
  const { t } = useI18n();
  const sorted = sortBannersBySeverity(banners);
  const keys = sorted.map((banner) => banner.key);
  const [selection, setSelection] = useState<BannerSelection | null>(null);
  const [knownKeys, setKnownKeys] = useState(keys);

  // Go back to the most severe banner when a new one appears, so a failure
  // does not stay hidden behind the banner the user had moved to.
  if (keys.join("\n") !== knownKeys.join("\n")) {
    setKnownKeys(keys);
    if (selection && keys.some((key) => !knownKeys.includes(key))) setSelection(null);
  }

  if (sorted.length === 0) return null;

  const shownIndex = getShownBannerIndex(keys, selection);
  const move = (offset: number) => {
    const index = (shownIndex + offset + keys.length) % keys.length;
    setSelection({ key: keys[index], index });
  };

  const shown = sorted[shownIndex];
  const multiple = sorted.length > 1;
  const dismissButton = shown.dismiss && (
    <StackButton
      label={t("pages.systemDetail.dismiss")}
      path="M6 18 18 6M6 6l12 12"
      onClick={shown.dismiss}
      disabled={shown.dismissDisabled}
    />
  );

  return (
    <div className={`relative mb-6 rounded-xl border ${TONES[shown.neutral ? "neutral" : shown.severity]}`}>
      {multiple && (
        // Laid over the shown banner's top row, so the arrows keep focus when the banner changes.
        <div className="absolute end-2 top-1 flex items-center gap-1 text-xs">
          <StackButton label={t("components.bannerStack.previous")} path="m15 6-6 6 6 6" onClick={() => move(-1)} />
          <span aria-live="polite" className="min-w-12 text-center tabular-nums">
            {t("components.bannerStack.position", { index: shownIndex + 1, count: sorted.length })}
          </span>
          <StackButton label={t("components.bannerStack.next")} path="m9 6 6 6-6 6" onClick={() => move(1)} />
          {/* Keeps the arrows in place, so a click on "next" never lands on a dismiss button that just appeared. */}
          {dismissButton ?? (sorted.some((banner) => banner.dismiss) && <span className="size-7" />)}
        </div>
      )}
      {/* Hidden banners stay mounted, so a selection made in one is kept. */}
      {sorted.map((banner, index) => (
        <div key={banner.key} hidden={index !== shownIndex}>
          <BannerLayoutContext value={{ topRow: multiple, dismissButton: multiple ? undefined : dismissButton }}>
            {banner.content}
          </BannerLayoutContext>
        </div>
      ))}
    </div>
  );
}

function StackButton({ label, path, onClick, disabled }: {
  label: string;
  path: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="grid size-7 place-items-center rounded-lg transition-colors enabled:hover:bg-current/10 disabled:opacity-50"
    >
      <svg className="size-4 rtl:-scale-x-100" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={path} />
      </svg>
    </button>
  );
}
