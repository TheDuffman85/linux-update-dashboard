import type { ReactNode } from "react";

const NOTICE_STYLES = {
  info: {
    box: "border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800/60 dark:bg-blue-950/30 dark:text-blue-100",
    icon: "text-blue-600 dark:text-blue-400",
    // Lucide's Info.
    path: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM12 16v-4M12 8h.01",
  },
  warning: {
    box: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100",
    icon: "text-amber-600 dark:text-amber-400",
    // Lucide's TriangleAlert.
    path: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3ZM12 9v4M12 17h.01",
  },
};

/** A short explanation or warning inside a settings card. */
export function Notice({
  variant,
  title,
  children,
}: {
  variant: keyof typeof NOTICE_STYLES;
  title?: string;
  children: ReactNode;
}) {
  const style = NOTICE_STYLES[variant];
  return (
    <div className={`flex gap-3 rounded-lg border p-3 text-sm ${style.box}`}>
      <svg
        className={`mt-0.5 h-4 w-4 shrink-0 ${style.icon}`}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <path d={style.path} />
      </svg>
      <div className="min-w-0">
        {title && <p className="font-medium mb-0.5">{title}</p>}
        <div className="opacity-90">{children}</div>
      </div>
    </div>
  );
}
