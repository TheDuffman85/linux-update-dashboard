import { useEffect, useRef } from "react";
import { NavLink, useLocation } from "react-router";
import { useAuth } from "../context/AuthContext";
import { AppLogo } from "./AppLogo";
import { useI18n } from "../lib/i18n";
import { useBranding } from "../lib/branding";
import { useCustomLinksEnabled } from "../lib/custom-links";

// System pages are opened from the dashboard, so they keep the Dashboard entry highlighted.
const navItems: Array<{ path: string; label: string; icon: string; adminOnly?: boolean; activePrefix?: string; customLinks?: boolean }> = [
  { path: "/dashboard", label: "components.sidebar.nav.dashboard", activePrefix: "/systems/", icon: "M3 3h7v10H3zM14 3h7v6h-7zM14 13h7v8h-7zM3 17h7v4H3z" },
  { path: "/credentials", label: "components.sidebar.nav.credentials", adminOnly: true, icon: "M10 10a6 6 0 1 1 4 4l-3 3H8v3H3v-3zM16 8h.01" },
  { path: "/schedules", label: "components.sidebar.nav.schedules", adminOnly: true, icon: "M8 7V3m8 4V3M4 11h16M5 5h14a2 2 0 012 2v12a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2zm4 10h.01M12 15h.01M15 15h.01" },
  { path: "/notifications", label: "components.sidebar.nav.notifications", adminOnly: true, icon: "M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" },
  { path: "/scripts", label: "components.sidebar.nav.scripts", adminOnly: true, icon: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2zM7 9l3 3-3 3m6 0h4" },
  { path: "/custom-links", label: "components.sidebar.nav.customLinks", adminOnly: true, customLinks: true, icon: "M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" },
  { path: "/settings", label: "components.sidebar.nav.settings", icon: "M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z M15 12a3 3 0 11-6 0 3 3 0 016 0z" },
];

export function Sidebar({ open, onToggle, collapsed, onToggleCollapsed }: {
  open: boolean;
  onToggle: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
}) {
  const { user, logout, isReadOnly } = useAuth();
  const { pathname } = useLocation();
  const { t } = useI18n();
  const { appName } = useBranding();
  const toggleLabel = t(collapsed ? "components.sidebar.expand" : "components.sidebar.collapse");
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement;
    closeButton.current?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [open]);

  const hasRepoUrl = Boolean(__APP_REPO_URL__);
  const customLinksEnabled = useCustomLinksEnabled();
  const shownNavItems = navItems.filter((item) =>
    (!isReadOnly || !item.adminOnly) && (customLinksEnabled || !item.customLinks));

  return (
    <>
      {/* Overlay for mobile */}
      {open && (
        <div className="fixed inset-0 z-30 bg-black/50 md:hidden" onClick={onToggle} />
      )}

      {/* Sidebar */}
      <aside
        id="app-navigation"
        onKeyDown={(event) => { if (open && event.key === "Escape") onToggle(); }}
        className={`fixed top-0 start-0 z-40 h-full w-60 md:w-(--sidebar-width) bg-sidebar text-white flex flex-col motion-safe:transition-[width,translate] duration-300 md:translate-x-0 md:visible ${
          open ? "translate-x-0" : "max-md:-translate-x-full rtl:max-md:translate-x-full invisible"
        }`}
      >
        <div className="relative flex items-center px-4 min-h-[67px] border-b border-white/10">
          <div className="flex items-center gap-2 min-w-0 overflow-hidden" title={appName}>
            <span className="shrink-0 p-0.5 [&>img]:rounded-md [&>img]:bg-surface [&>img]:ring-2 [&>img]:ring-surface">
              <AppLogo size={28} />
            </span>
            <span className={`font-semibold text-[15px] leading-tight tracking-tight line-clamp-2 break-words ${collapsed ? "md:hidden" : ""}`}>
              {appName}
            </span>
          </div>
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-controls="app-navigation"
            aria-expanded={!collapsed}
            aria-label={toggleLabel}
            title={toggleLabel}
            className="group absolute -end-5 top-1/2 -translate-y-1/2 hidden md:grid size-10 place-items-center rounded-full"
          >
            <span className="grid size-7 place-items-center rounded-full border border-slate-300 bg-surface text-slate-600 shadow-sm group-hover:border-blue-400 group-hover:text-blue-600 dark:border-slate-600 dark:text-slate-200 dark:group-hover:text-blue-300">
              <svg className="size-4 rtl:rotate-180" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
                <path d={collapsed ? "m9 6 6 6-6 6" : "m15 6-6 6 6 6"} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
          </button>
          <button
            ref={closeButton}
            type="button"
            onClick={onToggle}
            aria-label={t("components.sidebar.closeNavigation")}
            className="ms-auto p-2 -me-2 rounded-md hover:bg-sidebar-hover md:hidden"
          >
            <svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeWidth="2" d="M6 6l12 12M6 18 18 6" />
            </svg>
          </button>
        </div>

        <nav className={`flex-1 min-h-0 overflow-y-auto p-3 pt-5 space-y-1 ${collapsed ? "md:px-2" : ""}`}>
          {shownNavItems.map((item) => (
            <NavLink
              key={item.path}
              to={item.path}
              title={collapsed && !open ? t(item.label) : undefined}
              onClick={() => open && onToggle()}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${collapsed ? "md:justify-center" : ""} ${
                  isActive || (item.activePrefix && pathname.startsWith(item.activePrefix))
                    ? "bg-blue-400/15 text-white [&>svg]:text-blue-300"
                    : "text-slate-300 hover:bg-sidebar-hover hover:text-white"
                }`
              }
            >
              <svg className="w-5 h-5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d={item.icon} />
              </svg>
              <span className={collapsed ? "md:sr-only" : undefined}>{t(item.label)}</span>
            </NavLink>
          ))}
        </nav>

        <div className="p-4">
          <div className="flex items-center gap-2.5 border-t border-white/10 pt-4">
            <span aria-hidden="true" className={`grid size-8 shrink-0 place-items-center rounded-full bg-slate-700 text-sm font-medium uppercase ${collapsed ? "md:hidden" : ""}`}>
              {user?.username.slice(0, 1)}
            </span>
            <span className={`flex min-w-0 flex-1 flex-col ${collapsed ? "md:hidden" : ""}`}>
              <span className="text-sm font-semibold text-white truncate" title={user?.username}>
                {user?.username}
              </span>
              {isReadOnly ? (
                <span className="text-xs text-amber-400 truncate">
                  {t("components.sidebar.readOnlyAccess")}
                </span>
              ) : (
                <span className="text-xs text-slate-400 truncate">
                  {t("pages.settings.users.roleAdmin")}
                </span>
              )}
            </span>
            <button
              onClick={logout}
              className="shrink-0 p-1.5 rounded hover:bg-sidebar-hover text-slate-400 hover:text-white transition-colors"
              aria-label={t("components.sidebar.logout")}
              title={t("components.sidebar.logout")}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
              </svg>
            </button>
          </div>
        </div>

        <div className={`flex flex-wrap justify-between items-center gap-1 px-4 pb-4 text-[11px] text-slate-400 ${collapsed ? "md:hidden" : ""}`}>
          {__APP_VERSION__ ? (
            <>
              {hasRepoUrl ? (
                <a
                  href={
                    __APP_BRANCH__ === "dev"
                      ? `${__APP_REPO_URL__}/commit/${__APP_COMMIT_HASH__}`
                      : `${__APP_REPO_URL__}/releases/tag/${__APP_VERSION__.replace(/^dev-/, "")}`
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-blue-300 transition-colors"
                >
                  {__APP_BRANCH__ === "dev" ? __APP_VERSION__ : `v${__APP_VERSION__}`}
                </a>
              ) : (
                <span>{__APP_BRANCH__ === "dev" ? __APP_VERSION__ : `v${__APP_VERSION__}`}</span>
              )}
              <div>{__APP_BUILD_DATE__}</div>
            </>
          ) : (
            <>
              <span>{t("components.sidebar.development")}</span>
              {__APP_COMMIT_HASH__ && hasRepoUrl ? (
                <div className="font-mono text-[10px]">
                  <a
                    href={`${__APP_REPO_URL__}/commit/${__APP_COMMIT_HASH__}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:text-blue-300 transition-colors"
                  >
                    {__APP_COMMIT_HASH__}
                  </a>
                </div>
              ) : __APP_COMMIT_HASH__ ? (
                <div className="font-mono text-[10px]">{__APP_COMMIT_HASH__}</div>
              ) : null}
            </>
          )}
        </div>
      </aside>
    </>
  );
}
