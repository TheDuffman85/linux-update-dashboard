import { useLayoutEffect } from "react";
import { isThemePreference, type ThemePreference } from "../../shared/user-preferences";

const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

/**
 * Keep the old browser setting until the user saves a theme on their account.
 * Signed out there is no account to ask, so the pages follow the system.
 */
export function resolveThemePreference(saved?: string, signedOut = false): ThemePreference {
  if (signedOut) return "system";
  if (isThemePreference(saved)) return saved;
  try {
    const legacy = localStorage.getItem("theme");
    if (isThemePreference(legacy)) return legacy;
  } catch {
    // Storage may be unavailable in private browsing.
  }
  return "system";
}

export function useTheme(saved?: string, signedOut = false) {
  const preference = resolveThemePreference(saved, signedOut);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (preference !== "system") {
      root.dataset.theme = preference;
      return;
    }

    const media = window.matchMedia(DARK_SCHEME_QUERY);
    const apply = () => {
      root.dataset.theme = media.matches ? "dark" : "light";
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [preference]);
}
