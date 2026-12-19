import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import type { NumericSettingRules } from "./settings-validation";
import type { BrandingTheme } from "../../shared/branding-theme";
import type { FontSetting } from "../../shared/fonts";
import type { UserPreferenceKey, UserPreferences } from "../../shared/user-preferences";

export type SettingsResponse = {
  settings: Record<string, string>;
  /** The signed-in user's own choices; missing ones fall back to the instance settings or system theme. */
  preferences?: UserPreferences;
  /** Settings pinned by an environment variable, mapped to the variable name. */
  managedSettings?: Record<string, string>;
  /** Password login was requested off but stays on because no other sign-in method exists. */
  passwordLoginFallback?: boolean;
  /** OIDC auto-login is enabled and SSO is the only sign-in method. */
  oidcAutoLoginActive?: boolean;
  /** The Watchtower image and tag that container checks and upgrades run. Only sent to administrators. */
  watchtowerImage?: string;
  numericSettingRules: NumericSettingRules;
  timeZone: string | null;
};

export type PublicBranding = {
  appName: string;
  logoUrl: string | null;
  logoDarkUrl: string | null;
  theme: BrandingTheme;
  font: FontSetting;
};

export type PublicSettingsResponse = {
  settings: {
    language: string;
  };
  branding: PublicBranding;
};

export function useSettingsResponse(enabled = true) {
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => apiFetch<SettingsResponse>("/settings"),
    enabled,
  });
}

export function usePublicSettingsResponse(enabled = true) {
  return useQuery({
    queryKey: ["settings", "public"],
    queryFn: () => apiFetch<PublicSettingsResponse>("/settings/public"),
    enabled,
  });
}

export function useSettings() {
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => apiFetch<SettingsResponse>("/settings"),
    select: (r) => r.settings,
  });
}

export function useUpdatePreferences() {
  const qc = useQueryClient();
  return useMutation({
    // A null value removes the account override.
    mutationFn: (data: Partial<Record<UserPreferenceKey, string | null>>) =>
      apiFetch<{ status: string; preferences: UserPreferences }>("/account/preferences", {
        method: "PUT",
        body: JSON.stringify(data),
      }),
    onSuccess: ({ preferences }) => {
      qc.setQueryData<SettingsResponse>(["settings"], (current) =>
        current && { ...current, preferences },
      );
      qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });
}

export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: Record<string, string>) =>
      apiFetch<{ status: string; oidcError?: string }>("/settings", { method: "PUT", body: JSON.stringify(data) }),
    onSuccess: (_result, data) => {
      qc.invalidateQueries({ queryKey: ["settings"] });
      // The server leaves out the systems' links while custom links are turned off.
      if ("custom_links_enabled" in data) {
        qc.invalidateQueries({ queryKey: ["dashboard", "systems"] });
        qc.invalidateQueries({ queryKey: ["system"] });
      }
    },
  });
}
