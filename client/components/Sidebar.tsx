import { NavLink, useLocation } from "react-router";
import { useAuth } from "../context/AuthContext";
import { AppLogo } from "./AppLogo";
import { ThemeToggle } from "./ThemeToggle";
import { useI18n } from "../lib/i18n";
import { useBranding } from "../lib/branding";
import { useCustomLinksEnabled } from "../lib/custom-links";

// System pages are opened from the dashboard, so they keep the Dashboard entry highlighted.
const navItems: Array<{ path: string; label: string; icon: string; adminOnly?: boolean; activePrefix?: string; customLinks?: boolean }> = [
  { path: "/dashboard", label: "components.sidebar.nav.dashboard", activePrefix: "/systems/", icon: "M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" },
  { path: "/credentials", label: "components.sidebar.nav.credentials", adminOnly: true, icon: "M15 7a2 2 0 11-2.001-2A2 2 0 0115 7zm-3 4h7l2 2-6 6-2-2m-1-6H7a2 2 0 00-2 2v2a2 2 0 002 2h2" },
  { path: "/schedules", label: "components.sidebar.nav.schedules", adminOnly: true, icon: "M8 7V3m8 4V3M4 11h16M5 5h14a2 2 0 012 2v12a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2zm4 10h.01M12 15h.01M15 15h.01" },
  { path: "/notifications", label: "components.sidebar.nav.notifications", adminOnly: true, icon: "M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" },
  { path: "/scripts", label: "components.sidebar.nav.scripts", adminOnly: true, icon: "M8 9h8M8 13h5m-9 8h16a2 2 0 002-2V5a2 2 0 00-2-2H8l-4 4v12a2 2 0 002 2z" },
  { path: "/custom-links", label: "components.sidebar.nav.customLinks", adminOnly: true, customLinks: true, icon: "M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" },
  { path: "/settings", label: "components.sidebar.nav.settings", icon: "M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z M15 12a3 3 0 11-6 0 3 3 0 016 0z" },
];

export function Sidebar({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { user, logout, isReadOnly } = useAuth();
  const { pathname } = useLocation();
  const { t } = useI18n();
  const { appName } = useBranding();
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
        className={`fixed top-0 left-0 z-40 h-full w-60 bg-sidebar text-slate-900 dark:text-white border-r border-border flex flex-col transition-transform md:translate-x-0 ${
          open ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="p-4">
          <div className="flex items-center gap-2 min-w-0">
            <AppLogo size={28} />
            <span className="font-semibold text-sm truncate" title={appName}>
              {appName}
            </span>
          </div>
        </div>

        <nav className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
          {shownNavItems.map((item) => (
            <NavLink
              key={item.path}
              to={item.path}
              onClick={() => open && onToggle()}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-colors ${
                  isActive || (item.activePrefix && pathname.startsWith(item.activePrefix))
                    ? "bg-blue-500 text-white"
                    : "text-slate-500 dark:text-slate-300 hover:bg-sidebar-hover hover:text-slate-900 dark:hover:text-white"
                }`
              }
            >
              <svg className="w-5 h-5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d={item.icon} />
              </svg>
              {t(item.label)}
            </NavLink>
          ))}
        </nav>

        <div className="p-3 space-y-2 border-t border-border">
          <ThemeToggle />
          <div className="flex items-center justify-between gap-2 rounded-lg bg-sidebar-panel px-3 py-2.5">
            <span className="flex min-w-0 flex-col">
              <span className="text-sm font-semibold text-slate-900 dark:text-white truncate" title={user?.username}>
                {user?.username}
              </span>
              {isReadOnly ? (
                <span className="text-xs text-amber-600 dark:text-amber-400 truncate">
                  {t("components.sidebar.readOnlyAccess")}
                </span>
              ) : (
                <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {t("pages.settings.users.roleAdmin")}
                </span>
              )}
            </span>
            <button
              onClick={logout}
              className="shrink-0 p-1.5 rounded hover:bg-sidebar-hover text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors"
              aria-label={t("components.sidebar.logout")}
              title={t("components.sidebar.logout")}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
              </svg>
            </button>
          </div>
        </div>

        <div className="px-3 pb-3 text-[11px] text-slate-400 dark:text-slate-500 text-center">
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
                  className="hover:text-blue-500 transition-colors"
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
                    className="hover:text-blue-500 transition-colors"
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
