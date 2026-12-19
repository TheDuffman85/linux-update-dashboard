import { useState, type CSSProperties } from "react";
import {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_BRANDING_THEME,
  DEFAULT_CUSTOM_SIDEBAR_COLOR,
  DEFAULT_NEUTRAL_TONE,
  LIGHT_SIDEBAR,
  MIN_ACCENT_CONTRAST,
  NEUTRAL_TONES,
  THEME_MODES,
  THEME_SHADES,
  getAccentContrast,
  getResolvedThemeModeVariables,
  isDefaultBrandingTheme,
  normalizeHexColor,
  resolveThemeMode,
  type BrandingTheme,
  type NeutralTone,
  type ThemeModeColors,
  type ThemeModeName,
} from "../../shared/branding-theme";
import { useI18n } from "../lib/i18n";

const secondaryButtonClass =
  "px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50";

// Dashboard and Credentials, as in the sidebar.
const PREVIEW_NAV_ICONS = {
  dashboard: "M3 3h7v10H3zM14 3h7v6h-7zM14 13h7v8h-7zM3 17h7v4H3z",
  credentials: "M10 10a6 6 0 1 1 4 4l-3 3H8v3H3v-3zM16 8h.01",
};

function PreviewNavIcon({ path, className = "" }: { path: string; className?: string }) {
  return (
    <svg
      className={`size-3.5 shrink-0 ${className}`}
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d={path} />
    </svg>
  );
}

/** Color picker with a hex field that keeps incomplete input until it is a valid color or loses focus. */
function HexColorInput({
  id,
  value,
  pickerValue,
  pickerLabel,
  inputLabel,
  placeholder,
  onChange,
  onClear,
  disabled,
  inputClass,
}: {
  id: string;
  value: string | null;
  pickerValue: string;
  pickerLabel: string;
  inputLabel?: string;
  placeholder?: string;
  onChange: (color: string) => void;
  /** Called when the field is emptied; without it, the last valid color is kept. */
  onClear?: () => void;
  disabled: boolean;
  inputClass: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  return (
    <>
      <input
        type="color"
        value={pickerValue}
        onChange={(e) => {
          setDraft(null);
          onChange(e.target.value.toLowerCase());
        }}
        disabled={disabled}
        aria-label={pickerLabel}
        className="h-[38px] w-12 shrink-0 cursor-pointer rounded-lg border border-border bg-white p-1 disabled:cursor-not-allowed dark:bg-slate-900"
      />
      <input
        id={id}
        type="text"
        value={draft ?? value ?? ""}
        placeholder={placeholder}
        aria-label={inputLabel}
        maxLength={7}
        spellCheck={false}
        onChange={(e) => {
          setDraft(e.target.value);
          const color = normalizeHexColor(e.target.value);
          if (color) onChange(color);
          else if (!e.target.value.trim()) onClear?.();
        }}
        onBlur={() => setDraft(null)}
        disabled={disabled}
        className={`${inputClass} font-mono`}
      />
    </>
  );
}

/**
 * Previews a mode with explicit (non-`dark:`) classes and every color variable
 * set inline, so it shows the draft regardless of the theme currently active.
 */
function ThemePreview({ theme, mode }: { theme: BrandingTheme; mode: ThemeModeName }) {
  const { t } = useI18n();
  const style = getResolvedThemeModeVariables(theme, mode) as CSSProperties;
  const dark = mode === "dark";

  return (
    <div
      style={style}
      data-testid={`settings-theme-preview-${mode}`}
      className={`space-y-3 rounded-lg border p-3 ${dark ? "border-slate-700 bg-slate-900" : "border-slate-200 bg-slate-50"}`}
    >
      <div className="flex gap-3">
        <div
          aria-hidden="true"
          data-testid={`settings-sidebar-preview-${mode}`}
          className="w-32 shrink-0 space-y-1 rounded-md border border-sidebar-edge bg-sidebar p-2 text-xs font-medium"
        >
          <div className="flex items-center gap-1.5 rounded bg-sidebar-highlight/15 px-1.5 py-1.5 text-sidebar-foreground">
            <PreviewNavIcon path={PREVIEW_NAV_ICONS.dashboard} className="text-sidebar-accent" />
            <span className="truncate">{t("components.sidebar.nav.dashboard")}</span>
          </div>
          <div className="flex items-center gap-1.5 px-1.5 py-1.5 text-sidebar-muted">
            <PreviewNavIcon path={PREVIEW_NAV_ICONS.credentials} />
            <span className="truncate">{t("components.sidebar.nav.credentials")}</span>
          </div>
        </div>
        <div
          className={`min-w-0 flex-1 rounded-md border p-3 ${dark ? "border-slate-700 bg-slate-800" : "border-slate-200 bg-white"}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className={`text-sm font-semibold ${dark ? "text-slate-100" : "text-slate-900"}`}
            >
              {t("pages.settings.themePreviewTitle")}
            </span>
            <span
              className={`rounded-full px-2 py-0.5 text-xs font-medium ${dark ? "bg-blue-900/40 text-blue-300" : "bg-blue-50 text-blue-700"}`}
            >
              {t("pages.settings.themePreviewBadge")}
            </span>
          </div>
          <p className={`mt-1 text-xs ${dark ? "text-slate-400" : "text-slate-500"}`}>
            {t("pages.settings.themePreviewText")}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <span className="inline-flex h-8 items-center rounded-lg bg-blue-600 px-3 text-xs font-medium text-white">
              {t("pages.settings.themePreviewButton")}
            </span>
            <span className={`text-xs font-medium ${dark ? "text-blue-400" : "text-blue-600"}`}>
              {t("pages.settings.themePreviewLink")}
            </span>
          </div>
        </div>
      </div>
      <div className="flex overflow-hidden rounded-md" aria-hidden="true">
        {THEME_SHADES.map((shade) => (
          <span
            key={shade}
            className="h-4 flex-1"
            style={{ backgroundColor: `var(--color-blue-${shade})` }}
          />
        ))}
      </div>
    </div>
  );
}

// Edits the theme draft; the Settings page saves it together with the other branding settings.
export function BrandingColorsSettings({
  theme,
  onChange,
  disabled,
  inputClass,
  labelClass,
}: {
  theme: BrandingTheme;
  onChange: (theme: BrandingTheme) => void;
  disabled: boolean;
  inputClass: string;
  labelClass: string;
}) {
  const { t } = useI18n();

  const modeLabel = (mode: ThemeModeName) =>
    t(mode === "light" ? "pages.settings.lightMode" : "pages.settings.darkMode");

  const updateMode = (mode: ThemeModeName, colors: Partial<ThemeModeColors>) => {
    onChange({ ...theme, [mode]: { ...theme[mode], ...colors } });
  };

  const handleRestoreDefaults = () => {
    onChange(DEFAULT_BRANDING_THEME);
  };

  return (
    <div className="mt-6 border-t border-border pt-6">
      <h3 className="text-sm font-semibold">{t("pages.settings.colors")}</h3>
      <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
        {t("pages.settings.colorsDescription")}
      </p>

      <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-2">
        {THEME_MODES.map((mode) => {
          const colors = theme[mode];
          const resolved = resolveThemeMode(theme, mode);
          const pickerValue = colors.accent ?? resolved.accent ?? DEFAULT_ACCENT_COLOR;
          const inheritsLight = mode === "dark";
          const contrast = getAccentContrast(theme, mode);
          const minContrast = contrast
            ? Math.min(contrast.buttonText, contrast.accentText)
            : null;
          const accentId = `settings-theme-${mode}-accent`;
          const neutralId = `settings-theme-${mode}-neutral`;
          const sidebarId = `settings-theme-${mode}-sidebar`;
          const customSidebar = colors.sidebar === LIGHT_SIDEBAR ? null : colors.sidebar;
          const resetAccentLabel = t(
            inheritsLight
              ? "pages.settings.useLightModeAccent"
              : "pages.settings.useDefaultAccent",
          );

          return (
            <div key={mode} className="space-y-4" data-testid={`settings-theme-${mode}`}>
              <h4 className="text-sm font-medium text-slate-700 dark:text-slate-300">
                {modeLabel(mode)}
              </h4>

              <div>
                <label htmlFor={accentId} className={labelClass}>
                  {t("pages.settings.accentColor")}
                </label>
                <div className="flex gap-2">
                  <HexColorInput
                    id={accentId}
                    value={colors.accent}
                    pickerValue={pickerValue}
                    pickerLabel={t("pages.settings.accentColorPicker", {
                      mode: modeLabel(mode),
                    })}
                    placeholder={
                      inheritsLight && theme.light.accent
                        ? t("pages.settings.sameAsLightMode")
                        : t("pages.settings.defaultColor", { color: DEFAULT_ACCENT_COLOR })
                    }
                    onChange={(accent) => updateMode(mode, { accent })}
                    onClear={() => updateMode(mode, { accent: null })}
                    disabled={disabled}
                    inputClass={inputClass}
                  />
                  {colors.accent && (
                    <button
                      type="button"
                      onClick={() => updateMode(mode, { accent: null })}
                      disabled={disabled}
                      aria-label={resetAccentLabel}
                      title={resetAccentLabel}
                      className={`${secondaryButtonClass} shrink-0`}
                    >
                      {t("pages.settings.resetAccent")}
                    </button>
                  )}
                </div>
                <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                  {t(
                    inheritsLight
                      ? "pages.settings.darkAccentHelp"
                      : "pages.settings.accentHelp",
                  )}
                </p>
              </div>

              <div>
                <label htmlFor={neutralId} className={labelClass}>
                  {t("pages.settings.neutralTone")}
                </label>
                <select
                  id={neutralId}
                  value={colors.neutral ?? ""}
                  onChange={(e) =>
                    updateMode(mode, {
                      neutral: (e.target.value || null) as NeutralTone | null,
                    })
                  }
                  disabled={disabled}
                  className={inputClass}
                >
                  <option value="">
                    {inheritsLight
                      ? t("pages.settings.sameAsLightMode")
                      : t("pages.settings.defaultNeutralTone", {
                          tone: t(`pages.settings.neutralTones.${DEFAULT_NEUTRAL_TONE}`),
                        })}
                  </option>
                  {NEUTRAL_TONES.map((tone) => (
                    <option key={tone} value={tone}>
                      {t(`pages.settings.neutralTones.${tone}`)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor={sidebarId} className={labelClass}>
                  {t("pages.settings.sidebarColor")}
                </label>
                <select
                  id={sidebarId}
                  value={customSidebar ? "custom" : (colors.sidebar ?? "")}
                  onChange={(e) =>
                    updateMode(mode, {
                      sidebar:
                        e.target.value === "custom"
                          ? DEFAULT_CUSTOM_SIDEBAR_COLOR
                          : e.target.value || null,
                    })
                  }
                  disabled={disabled}
                  className={inputClass}
                >
                  <option value="">{t("pages.settings.sidebarColors.default")}</option>
                  <option value={LIGHT_SIDEBAR}>{t("pages.settings.sidebarColors.light")}</option>
                  <option value="custom">{t("pages.settings.sidebarColors.custom")}</option>
                </select>
                {customSidebar && (
                  <>
                    <div className="mt-2 flex gap-2">
                      <HexColorInput
                        id={`${sidebarId}-custom`}
                        value={customSidebar}
                        pickerValue={customSidebar}
                        pickerLabel={t("pages.settings.sidebarColorPicker", {
                          mode: modeLabel(mode),
                        })}
                        inputLabel={t("pages.settings.sidebarColors.custom")}
                        onChange={(sidebar) => updateMode(mode, { sidebar })}
                        disabled={disabled}
                        inputClass={inputClass}
                      />
                    </div>
                    <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                      {t("pages.settings.sidebarColorHelp")}
                    </p>
                  </>
                )}
              </div>

              <ThemePreview theme={theme} mode={mode} />

              {minContrast !== null && minContrast < MIN_ACCENT_CONTRAST && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100">
                  {t("pages.settings.lowAccentContrast", { ratio: minContrast.toFixed(1) })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-6 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={handleRestoreDefaults}
          disabled={disabled || isDefaultBrandingTheme(theme)}
          className={secondaryButtonClass}
        >
          {t("pages.settings.restoreDefaultColors")}
        </button>
      </div>
    </div>
  );
}
