import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ApiError,
  AUTH_STATUS_PATH,
  apiFetch,
  onSessionHint,
  type SessionHint,
} from "../lib/client";
import {
  setOidcAutoLoginRetried,
  setOidcAutoLoginSuppressed,
} from "../lib/oidc-auto-login";

export type UserRole = "admin" | "read-only";

interface User {
  userId: number;
  username: string;
  role?: UserRole;
  authMethod?: "password" | "passkey" | "oidc";
  /** Set until the user replaces a password an administrator chose. */
  passwordChangeRequired?: boolean;
}

export interface AuthState {
  user: User | null;
  loading: boolean;
  setupRequired: boolean;
  oidcEnabled: boolean;
  oidcAutoLogin: boolean;
  passwordLoginDisabled: boolean;
  passkeysEnabled: boolean;
  passkeysAvailable: boolean;
  hasPassword: boolean;
  totpEnabled: boolean;
  backendUnavailable: boolean;
}

interface AuthContextType extends AuthState {
  isReadOnly: boolean;
  login: (
    username: string,
    password: string,
    totpCode?: string,
  ) => Promise<void>;
  logout: () => Promise<void>;
  setup: (username: string, password: string) => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function isHardAuthRefreshFailure(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === 401 || error.status === 403)
  );
}

/** Whether a response suggests the session ended or its role differs from the loaded one. */
export function isSessionOutdated(hint: SessionHint, role: UserRole | undefined): boolean {
  return hint.unauthorized || (hint.role !== null && hint.role !== role);
}

export function getRecoverableAuthRefreshState(state: AuthState): AuthState {
  return {
    ...state,
    loading: !state.user,
    backendUnavailable: true,
  };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    user: null,
    loading: true,
    setupRequired: false,
    oidcEnabled: false,
    oidcAutoLogin: false,
    passwordLoginDisabled: false,
    passkeysEnabled: false,
    passkeysAvailable: false,
    hasPassword: false,
    totpEnabled: false,
    backendUnavailable: false,
  });
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const refresh = useCallback(async () => {
    clearTimeout(retryTimer.current);
    try {
      const data = await apiFetch<{
        setupRequired: boolean;
        authenticated: boolean;
        user: User | null;
        oidcEnabled: boolean;
        oidcAutoLogin?: boolean;
        passwordLoginDisabled: boolean;
        passkeysEnabled: boolean;
        passkeysAvailable: boolean;
        hasPassword: boolean;
        totpEnabled: boolean;
      }>(AUTH_STATUS_PATH);

      setState({
        user: data.authenticated ? data.user : null,
        loading: false,
        setupRequired: data.setupRequired,
        oidcEnabled: data.oidcEnabled,
        oidcAutoLogin: data.oidcAutoLogin === true,
        passwordLoginDisabled: data.passwordLoginDisabled,
        passkeysEnabled: data.passkeysEnabled,
        passkeysAvailable: data.passkeysAvailable,
        hasPassword: data.hasPassword,
        totpEnabled: data.totpEnabled,
        backendUnavailable: false,
      });
    } catch (error) {
      if (isHardAuthRefreshFailure(error)) {
        setState((s) => ({
          ...s,
          user: null,
          loading: false,
          backendUnavailable: false,
        }));
        return;
      }

      setState(getRecoverableAuthRefreshState);
      retryTimer.current = setTimeout(() => {
        void refresh();
      }, 3000);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => clearTimeout(retryTimer.current);
  }, [refresh]);

  const signedIn = !!state.user;
  useEffect(() => {
    if (signedIn) {
      setOidcAutoLoginSuppressed(false);
      setOidcAutoLoginRetried(false);
    }
  }, [signedIn]);

  // A session can end or change its role while the page is open, for example by a
  // password change or an SSO sign-in on another device. Without this check, pages
  // would keep loading data in vain or show controls that no longer match the role.
  const role = state.user?.role;
  useEffect(() => {
    if (!signedIn) return;
    let checking = false;
    return onSessionHint((hint) => {
      if (checking || !isSessionOutdated(hint, role)) return;
      checking = true;
      void refresh().finally(() => {
        checking = false;
      });
    });
  }, [refresh, role, signedIn]);

  // Cached responses hold per-user data such as preferences and passkeys, so
  // they must not carry over to the next account. They also depend on the role.
  const queryClient = useQueryClient();
  const userId = state.user?.userId ?? null;
  const cachedFor = useRef({ userId, role });
  useEffect(() => {
    const previous = cachedFor.current;
    cachedFor.current = { userId, role };
    // Signing out already cleared the cache, so signing in needs no reset.
    if (previous.userId === null) return;
    if (previous.userId !== userId) {
      void queryClient.resetQueries();
    } else if (previous.role !== role) {
      // The same account keeps its page: what is shown reloads in place.
      queryClient.removeQueries({ type: "inactive" });
      void queryClient.invalidateQueries();
    }
  }, [queryClient, role, userId]);

  const login = async (
    username: string,
    password: string,
    totpCode?: string,
  ) => {
    await apiFetch("/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password, totpCode }),
    });
    await refresh();
  };

  const logout = async () => {
    const res = await apiFetch<{ redirectUrl?: string }>("/auth/logout", {
      method: "POST",
    });
    setOidcAutoLoginSuppressed(true);
    // SSO sessions are also ended at the identity provider, which then
    // redirects back to the login page.
    if (res?.redirectUrl && /^https?:\/\//i.test(res.redirectUrl)) {
      window.location.assign(res.redirectUrl);
      return;
    }
    setState((s) => ({ ...s, user: null }));
  };

  const setup = async (username: string, password: string) => {
    await apiFetch("/auth/setup", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    });
    await refresh();
  };

  return (
    <AuthContext.Provider
      value={{
        ...state,
        isReadOnly: state.user?.role === "read-only",
        login,
        logout,
        setup,
        refresh,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
