import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { mockUseAuth, mockUseI18n, mockUseBranding } = vi.hoisted(() => ({
  mockUseAuth: vi.fn(),
  mockUseI18n: vi.fn(),
  mockUseBranding: vi.fn<() => { appName: string; logoUrl: string | null }>(() => ({
    appName: "Linux Update Dashboard",
    logoUrl: null,
  })),
}));

vi.mock("../../client/context/AuthContext", () => ({
  useAuth: mockUseAuth,
}));

vi.mock("../../client/lib/i18n", () => ({
  useI18n: mockUseI18n,
}));

vi.mock("../../client/lib/branding", () => ({
  useBranding: mockUseBranding,
}));

import Login from "../../client/pages/Login";

function stubBuildInfo(version = "", buildDate = "") {
  vi.stubGlobal("__APP_VERSION__", version);
  vi.stubGlobal("__APP_BUILD_DATE__", buildDate);
  vi.stubGlobal("__APP_COMMIT_HASH__", "");
  vi.stubGlobal("__APP_BRANCH__", "main");
  vi.stubGlobal("__APP_REPO_URL__", "");
}

describe("Login page", () => {
  beforeEach(() => {
    stubBuildInfo();
  });

  test("disables native validation bubbles on the password login form", () => {
    mockUseAuth.mockReturnValue({
      login: vi.fn(),
      refresh: vi.fn(),
      oidcEnabled: false,
      passwordLoginDisabled: false,
      passkeysEnabled: false,
    });
    mockUseI18n.mockReturnValue({ t: (key: string) => key });

    const html = renderToStaticMarkup(<Login />);

    expect(html).toContain("<form");
    expect(html).toContain("noValidate");
    expect(html).toContain("required");
  });

  test("offers passkey sign-in only when the server reports passkeys", () => {
    mockUseI18n.mockReturnValue({ t: (key: string) => key });
    const auth = {
      login: vi.fn(),
      refresh: vi.fn(),
      oidcEnabled: true,
      passwordLoginDisabled: false,
    };

    mockUseAuth.mockReturnValue({ ...auth, passkeysEnabled: false });
    const withoutPasskeys = renderToStaticMarkup(<Login />);
    expect(withoutPasskeys).not.toContain("pages.login.signInWithPasskey");
    expect(withoutPasskeys).toContain("pages.login.continueWithSso");

    mockUseAuth.mockReturnValue({ ...auth, passkeysEnabled: true });
    expect(renderToStaticMarkup(<Login />)).toContain("pages.login.signInWithPasskey");
  });

  test("shows the configured application name and logo", () => {
    mockUseAuth.mockReturnValue({
      login: vi.fn(),
      refresh: vi.fn(),
      oidcEnabled: false,
      passwordLoginDisabled: false,
      passkeysEnabled: false,
    });
    mockUseI18n.mockReturnValue({ t: (key: string) => key });
    mockUseBranding.mockReturnValue({
      appName: "Acme Patch Center",
      logoUrl: "/api/settings/public/logo?v=abc",
    });

    const html = renderToStaticMarkup(<Login />);

    expect(html).toContain("Acme Patch Center");
    expect(html).toContain('src="/api/settings/public/logo?v=abc"');
  });

  test("shows the version below the form with the build date as tooltip", () => {
    stubBuildInfo("1.2.3", "2026-12-14");
    mockUseAuth.mockReturnValue({
      login: vi.fn(),
      refresh: vi.fn(),
      oidcEnabled: false,
      passwordLoginDisabled: false,
      passkeysEnabled: false,
    });
    mockUseI18n.mockReturnValue({ t: (key: string) => key });

    const html = renderToStaticMarkup(<Login />);

    expect(html).toContain('<span title="2026-12-14">v1.2.3</span>');
  });

  describe("OIDC auto-login", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function renderWith(
      search: string,
      options: { suppressed?: boolean; retried?: boolean; oidcAutoLogin?: boolean } = {},
    ) {
      vi.stubGlobal("window", { location: { search } });
      vi.stubGlobal("sessionStorage", {
        getItem: (key: string) => {
          if (key.endsWith("suppressed")) return options.suppressed ? "true" : null;
          if (key.endsWith("retried")) return options.retried ? "true" : null;
          return null;
        },
        setItem: vi.fn(),
        removeItem: vi.fn(),
      });
      mockUseAuth.mockReturnValue({
        login: vi.fn(),
        refresh: vi.fn(),
        oidcEnabled: true,
        oidcAutoLogin: options.oidcAutoLogin ?? true,
        passwordLoginDisabled: true,
        passkeysEnabled: false,
      });
      mockUseI18n.mockReturnValue({ t: (key: string) => key });
      return renderToStaticMarkup(<Login />);
    }

    test("announces the redirect to the identity provider", () => {
      expect(renderWith("")).toContain("pages.login.redirectingToSso");
    });

    test("stays on the login page when the server reports auto-login as inactive", () => {
      expect(renderWith("", { oidcAutoLogin: false })).not.toContain("pages.login.redirectingToSso");
    });

    test("?local=1 keeps the login page reachable", () => {
      expect(renderWith("?local=1")).not.toContain("pages.login.redirectingToSso");
    });

    test("does not redirect right after a logout", () => {
      expect(renderWith("", { suppressed: true })).not.toContain("pages.login.redirectingToSso");
    });

    test("shows a failed SSO sign-in instead of redirecting again", () => {
      const html = renderWith("?error=oidc_unauthorized");
      expect(html).not.toContain("pages.login.redirectingToSso");
      expect(html).toContain("pages.login.oidcUnauthorized");
    });

    test("starts an expired SSO sign-in again once on its own", () => {
      const html = renderWith("?error=oidc_expired");
      expect(html).toContain("pages.login.redirectingToSso");
      expect(html).not.toContain("pages.login.oidcError.expired");
    });

    test("shows an expired SSO sign-in as a notice once the retry is used", () => {
      const html = renderWith("?error=oidc_expired", { retried: true });
      expect(html).not.toContain("pages.login.redirectingToSso");
      expect(html).toContain('role="status"');
      expect(html).toContain("pages.login.oidcError.expired");
      expect(html).not.toContain('role="alert"');
    });

    test("an expired SSO sign-in does not start again after a logout", () => {
      const html = renderWith("?error=oidc_expired", { suppressed: true });
      expect(html).not.toContain("pages.login.redirectingToSso");
      expect(html).toContain("pages.login.oidcError.expired");
    });

    test("shows a failed SSO sign-in as an error without retrying", () => {
      const html = renderWith("?error=oidc_failed");
      expect(html).not.toContain("pages.login.redirectingToSso");
      expect(html).toContain('role="alert"');
      expect(html).toContain("pages.login.oidcError.failed");
    });

    test("an unknown error stays on the login page without a message", () => {
      const html = renderWith("?error=toString");
      expect(html).not.toContain("pages.login.redirectingToSso");
      expect(html).not.toContain('role="alert"');
    });

    test("shows SSO errors even when auto-login is off", () => {
      expect(renderWith("?error=oidc_unavailable", { oidcAutoLogin: false })).toContain(
        "pages.login.oidcError.unavailable",
      );
    });
  });
});
