import { type ReactNode, useEffect, useState } from "react";
import { Sidebar } from "./Sidebar";
import { Toast } from "./Toast";
import { useToast } from "../context/ToastContext";
import { useUpgrade } from "../context/UpgradeContext";
import { useI18n } from "../lib/i18n";

type LayoutWidth = "default" | "wide" | "full";

const COLLAPSED_KEY = "ludash.sidebar.collapsed";

function readCollapsedPreference() {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

const contentWidthClass: Record<LayoutWidth, string> = {
  default: "max-w-[1200px]",
  wide: "max-w-[1600px]",
  full: "max-w-none",
};

export function Layout({ children, title, titleActions, actions, onBack, contentWidth = "full" }: {
  children: ReactNode;
  title: ReactNode;
  /**
   * Controls right after the title, outside the heading so its truncation clips no menu.
   * On phones the title then gets a row of its own, and these share the next one with the
   * actions.
   */
  titleActions?: ReactNode;
  actions?: ReactNode;
  /** Shows a back arrow before the title on phones; wider screens have room for it in the actions. */
  onBack?: () => void;
  contentWidth?: LayoutWidth;
}) {
  const { toasts, removeToast } = useToast();
  const { upgradingCount } = useUpgrade();
  const { t } = useI18n();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsedPreference);

  function toggleCollapsed() {
    setCollapsed(!collapsed);
    try {
      window.localStorage.setItem(COLLAPSED_KEY, String(!collapsed));
    } catch {
      // The button still works when browser storage is blocked.
    }
  }

  useEffect(() => {
    if (!sidebarOpen) return;
    const desktop = window.matchMedia("(min-width: 48rem)");
    const close = () => setSidebarOpen(false);
    desktop.addEventListener("change", close);
    return () => desktop.removeEventListener("change", close);
  }, [sidebarOpen]);

  return (
    <div className={`flex min-h-screen ${collapsed ? "[--sidebar-width:4rem]" : "[--sidebar-width:15rem]"}`}>
      <Sidebar
        open={sidebarOpen}
        onToggle={() => setSidebarOpen(!sidebarOpen)}
        collapsed={collapsed}
        onToggleCollapsed={toggleCollapsed}
      />
      <main inert={sidebarOpen} className="flex-1 md:ms-(--sidebar-width) min-w-0 motion-safe:transition-[margin-inline-start] duration-300">
        {/* Desktop: single-row header */}
        <header className="sticky top-0 z-10 bg-surface border-b border-border px-4 md:px-7 py-3 md:py-4">
          {/* min-h matches the 34px header buttons, so a page without actions is just as tall. */}
          <div className="flex items-center flex-wrap gap-x-3 gap-y-2 min-h-[34px]">
            {/* The title's row on phones; otherwise its items sit directly in the header row. */}
            <div className={titleActions ? "flex items-center gap-3 w-full md:contents" : "contents"}>
              <button
                onClick={() => setSidebarOpen(!sidebarOpen)}
                aria-label={t("components.sidebar.navigation")}
                aria-expanded={sidebarOpen}
                aria-controls="app-navigation"
                className="md:hidden p-1.5 -ms-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors shrink-0"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  {sidebarOpen ? (
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  ) : (
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
                  )}
                </svg>
              </button>
              {onBack && (
                <button
                  type="button"
                  onClick={onBack}
                  aria-label={t("pages.systemDetail.back")}
                  title={t("pages.systemDetail.back")}
                  className="md:hidden p-1.5 -mx-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors shrink-0"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                  </svg>
                </button>
              )}
              <h1 className="text-xl md:text-2xl tracking-tight font-semibold truncate">{title}</h1>
              {upgradingCount > 0 && (
                <div className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 text-xs font-medium pulse-upgrade shrink-0 ${titleActions ? "max-md:ms-auto md:order-1" : ""}`}>
                  <span className="spinner spinner-sm !w-3 !h-3 !border-blue-600 dark:!border-blue-400 !border-t-transparent" />
                  <span className="hidden sm:inline">
                    {t("components.layout.upgradingCountSystemlabel", {
                      count: upgradingCount,
                      systemLabel: upgradingCount === 1 ? t("components.layout.system") : t("components.layout.systems"),
                    })}
                  </span>
                  <span className="sm:hidden">{t("components.layout.upgrading")}</span>
                </div>
              )}
            </div>
            {titleActions && <div className="flex items-center shrink-0">{titleActions}</div>}
            {/* max-w-full lets actions wider than a phone screen wrap instead of overflowing. */}
            {actions && (
              <div className={`flex items-center gap-2 flex-wrap ms-auto shrink-0 max-w-full ${titleActions ? "md:order-2" : ""}`}>
                {actions}
              </div>
            )}
          </div>
        </header>
        <div className={`w-full p-4 lg:p-7 ${contentWidthClass[contentWidth]}`}>{children}</div>
      </main>

      {/* Toast container */}
      <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm">
        {toasts.map((t) => (
          <Toast
            key={t.id}
            message={t.message}
            type={t.type}
            actions={t.actions}
            onClose={() => removeToast(t.id)}
          />
        ))}
      </div>
    </div>
  );
}
