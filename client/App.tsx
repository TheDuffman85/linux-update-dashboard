import { Suspense, lazy, useEffect, useRef } from "react";
import { Routes, Route, Navigate, useLocation } from "react-router";
import { BackToTop } from "./components/BackToTop";
import { useAuth } from "./context/AuthContext";
import { useToast } from "./context/ToastContext";
import {
  BROWSER_LANGUAGE_SETTING,
  LANGUAGE_SETTING_KEY,
  getLanguageLabel,
  useI18n,
} from "./lib/i18n";
import { useTheme } from "./hooks/useTheme";
import { useSettingsResponse, useUpdatePreferences, useUpdateSettings } from "./lib/settings";
import { useDocumentBranding } from "./lib/branding";
import { useCustomLinksEnabled } from "./lib/custom-links";
import { quoteDashboardSearchText } from "./lib/dashboard-search";

const Login = lazy(() => import("./pages/Login"));
const Setup = lazy(() => import("./pages/Setup"));
const PasswordChange = lazy(() => import("./pages/PasswordChange"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const SystemDetail = lazy(() => import("./pages/SystemDetail"));
const Settings = lazy(() => import("./pages/Settings"));
const Notifications = lazy(() => import("./pages/Notifications"));
const Schedules = lazy(() => import("./pages/Schedules"));
const Credentials = lazy(() => import("./pages/Credentials"));
const Scripts = lazy(() => import("./pages/Scripts"));
const CustomLinks = lazy(() => import("./pages/CustomLinks"));

// The Systems page was merged into the dashboard, which takes the same
// host=, search= and redirect=1 parameters, so old links keep working. The
// Systems page searched for `search=` as plain text: terms the dashboard would
// read as filters (`is:updates`, `host:prod`) are quoted to keep that meaning.
export function SystemsRedirect() {
  const { search, hash } = useLocation();
  const params = new URLSearchParams(search);
  const legacySearch = params.get("search");
  if (legacySearch === null) {
    return <Navigate to={{ pathname: "/dashboard", search, hash }} replace />;
  }
  params.set("search", quoteDashboardSearchText(legacySearch));
  return <Navigate to={{ pathname: "/dashboard", search: `?${params}`, hash }} replace />;
}

function PageLoader({ message }: { message?: string }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3">
      <span className="spinner !w-8 !h-8 text-blue-500" />
      {message && (
        <p className="text-sm text-slate-500 dark:text-slate-400">{message}</p>
      )}
    </div>
  );
}

function AuthGuard({ children }: { children: React.ReactNode }) {
  const { user, loading, setupRequired, backendUnavailable } = useAuth();
  const { t } = useI18n();

  if (loading) {
    return <PageLoader message={backendUnavailable ? t("app.reconnectingToBackend") : undefined} />;
  }

  if (setupRequired) return <Navigate to="/setup" replace />;
  if (!user) return <Navigate to="/login" replace />;

  return <>{children}</>;
}

function AdminGuard({ children }: { children: React.ReactNode }) {
  const { isReadOnly } = useAuth();
  if (isReadOnly) return <Navigate to="/dashboard" replace />;
  return <AuthGuard>{children}</AuthGuard>;
}

/** With custom links turned off in the settings, their page leads back to the dashboard. */
function CustomLinksGuard({ children }: { children: React.ReactNode }) {
  if (!useCustomLinksEnabled()) return <Navigate to="/dashboard" replace />;
  return <>{children}</>;
}

const LANGUAGE_PROMPT_STORAGE_KEY = "ludash.languagePermanentPromptDismissed";

function hasDismissedLanguagePrompt(): boolean {
  try {
    return localStorage.getItem(LANGUAGE_PROMPT_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function dismissLanguagePrompt(): void {
  try {
    localStorage.setItem(LANGUAGE_PROMPT_STORAGE_KEY, "true");
  } catch {
    // Ignore storage failures; the prompt is best-effort.
  }
}

function PermanentLanguagePrompt() {
  const { user, loading, setupRequired, isReadOnly } = useAuth();
  const { preference, browserLanguage, t } = useI18n();
  const { addToast } = useToast();
  const updateSettings = useUpdateSettings();
  const updatePreferences = useUpdatePreferences();

  useEffect(() => {
    if (
      loading ||
      setupRequired ||
      !user ||
      user.passwordChangeRequired ||
      preference !== BROWSER_LANGUAGE_SETTING ||
      browserLanguage === "en" ||
      hasDismissedLanguagePrompt()
    ) {
      return;
    }

    dismissLanguagePrompt();
    const languageLabel = getLanguageLabel(browserLanguage);
    // Administrators set the instance language, which notifications use too;
    // read-only users only choose it for their own account.
    const save = isReadOnly ? updatePreferences : updateSettings;
    addToast(
      t(
        isReadOnly ? "app.languagePrompt.messageAccount" : "app.languagePrompt.message",
        { language: languageLabel },
      ),
      "info",
      {
        durationMs: null,
        actions: [
          {
            label: t("app.languagePrompt.useLanguage", { language: languageLabel }),
            variant: "primary",
            onClick: () => {
              save.mutate(
                { [LANGUAGE_SETTING_KEY]: browserLanguage },
                {
                  onSuccess: () => addToast(t("app.languagePrompt.saved"), "success"),
                  onError: (err) => addToast(err.message, "danger"),
                },
              );
            },
          },
          {
            label: t("app.languagePrompt.noThanks"),
            onClick: dismissLanguagePrompt,
          },
        ],
        onClose: dismissLanguagePrompt,
      },
    );
  }, [
    addToast,
    browserLanguage,
    isReadOnly,
    loading,
    preference,
    setupRequired,
    t,
    updatePreferences,
    updateSettings,
    user,
  ]);

  return null;
}

export default function App() {
  const { loading, setupRequired, user, backendUnavailable } = useAuth();
  const { t } = useI18n();
  const pageTopRef = useRef<HTMLDivElement | null>(null);
  const { data: settings } = useSettingsResponse(Boolean(user));
  useTheme(user ? settings?.preferences?.theme : undefined, !user && !loading);
  useDocumentBranding();

  if (loading) {
    return <PageLoader message={backendUnavailable ? t("app.reconnectingToBackend") : undefined} />;
  }

  // Nothing else is reachable until the password an administrator chose is replaced.
  if (user?.passwordChangeRequired) {
    return (
      <Suspense fallback={<PageLoader />}>
        <PasswordChange />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<PageLoader />}>
      <div
        ref={pageTopRef}
        className="pointer-events-none absolute left-0 top-80 h-px w-px"
        aria-hidden="true"
      />
      <PermanentLanguagePrompt />
      <Routes>
        <Route
          path="/login"
          element={
            user ? <Navigate to="/dashboard" replace /> : <Login />
          }
        />
        <Route
          path="/setup"
          element={
            setupRequired ? <Setup /> : <Navigate to="/dashboard" replace />
          }
        />
        <Route
          path="/dashboard"
          element={
            <AuthGuard>
              <Dashboard />
            </AuthGuard>
          }
        />
        <Route path="/systems" element={<SystemsRedirect />} />
        <Route
          path="/systems/:id"
          element={
            <AuthGuard>
              <SystemDetail />
            </AuthGuard>
          }
        />
        <Route
          path="/notifications"
          element={
            <AdminGuard>
              <Notifications />
            </AdminGuard>
          }
        />
        <Route
          path="/schedules"
          element={
            <AdminGuard>
              <Schedules />
            </AdminGuard>
          }
        />
        <Route
          path="/credentials"
          element={
            <AdminGuard>
              <Credentials />
            </AdminGuard>
          }
        />
        <Route
          path="/scripts"
          element={
            <AdminGuard>
              <Scripts />
            </AdminGuard>
          }
        />
        <Route
          path="/custom-links"
          element={
            <AdminGuard>
              <CustomLinksGuard>
                <CustomLinks />
              </CustomLinksGuard>
            </AdminGuard>
          }
        />
        <Route
          path="/settings"
          element={
            <AuthGuard>
              <Settings />
            </AuthGuard>
          }
        />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
      <BackToTop visibilityTargetRef={pageTopRef} />
    </Suspense>
  );
}
