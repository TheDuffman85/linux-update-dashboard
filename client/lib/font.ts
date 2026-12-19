import { useEffect } from "react";
import {
  AUTO_FONT_SETTING,
  SYSTEM_FONT_SETTING,
  type FontPresetId,
  type FontSetting,
} from "../../shared/fonts";
import type { SupportedLanguage } from "./i18n";

export interface FontPreset {
  id: FontPresetId;
  label: string;
  family: string;
  load: () => Promise<unknown>;
}

// Same stack as --font-sans in app.css. It stays behind the selected font so missing glyphs still render.
const SYSTEM_FONT_STACK = "system-ui, sans-serif";

// Every preset is bundled from an npm package and served by the app; never link to an external font host.
export const FONT_PRESETS: readonly FontPreset[] = [
  {
    id: "inter",
    label: "Inter",
    family: "Inter Variable",
    load: () => import("@fontsource-variable/inter/index.css"),
  },
  {
    id: "ibm-plex-sans",
    label: "IBM Plex Sans",
    family: "IBM Plex Sans",
    load: () =>
      Promise.all([
        import("@fontsource/ibm-plex-sans/400.css"),
        import("@fontsource/ibm-plex-sans/500.css"),
        import("@fontsource/ibm-plex-sans/600.css"),
        import("@fontsource/ibm-plex-sans/700.css"),
      ]),
  },
  {
    id: "ibm-plex-sans-jp",
    label: "IBM Plex Sans JP",
    family: "IBM Plex Sans JP",
    load: () =>
      Promise.all([
        import("@fontsource/ibm-plex-sans-jp/400.css"),
        import("@fontsource/ibm-plex-sans-jp/500.css"),
        import("@fontsource/ibm-plex-sans-jp/600.css"),
        import("@fontsource/ibm-plex-sans-jp/700.css"),
      ]),
  },
  {
    id: "ibm-plex-sans-arabic",
    label: "IBM Plex Sans Arabic",
    family: "IBM Plex Sans Arabic",
    load: () =>
      Promise.all([
        import("@fontsource/ibm-plex-sans-arabic/400.css"),
        import("@fontsource/ibm-plex-sans-arabic/500.css"),
        import("@fontsource/ibm-plex-sans-arabic/600.css"),
        import("@fontsource/ibm-plex-sans-arabic/700.css"),
      ]),
  },
  {
    id: "ibm-plex-sans-devanagari",
    label: "IBM Plex Sans Devanagari",
    family: "IBM Plex Sans Devanagari",
    load: () =>
      Promise.all([
        import("@fontsource/ibm-plex-sans-devanagari/400.css"),
        import("@fontsource/ibm-plex-sans-devanagari/500.css"),
        import("@fontsource/ibm-plex-sans-devanagari/600.css"),
        import("@fontsource/ibm-plex-sans-devanagari/700.css"),
      ]),
  },
  {
    id: "noto-sans-sc",
    label: "Noto Sans SC",
    family: "Noto Sans SC Variable",
    load: () => import("@fontsource-variable/noto-sans-sc/index.css"),
  },
];

const LANGUAGE_FONTS: Record<SupportedLanguage, FontPresetId> = {
  ar: "ibm-plex-sans-arabic",
  de: "ibm-plex-sans",
  en: "ibm-plex-sans",
  es: "ibm-plex-sans",
  fr: "ibm-plex-sans",
  hi: "ibm-plex-sans-devanagari",
  ja: "ibm-plex-sans-jp",
  pt: "ibm-plex-sans",
  ru: "ibm-plex-sans",
  zh: "noto-sans-sc",
};

const presetsById = new Map(FONT_PRESETS.map((preset) => [preset.id, preset]));
const loadPromises = new Map<FontPresetId, Promise<void>>();

/** The preset a setting stands for in the given language, or null for the system font. */
export function resolveFontPreset(
  setting: FontSetting,
  language: SupportedLanguage,
): FontPreset | null {
  if (setting === SYSTEM_FONT_SETTING) return null;
  const id = setting === AUTO_FONT_SETTING ? LANGUAGE_FONTS[language] : setting;
  return presetsById.get(id) ?? null;
}

export function getFontStack(preset: FontPreset | null): string {
  return preset ? `'${preset.family}', ${SYSTEM_FONT_STACK}` : SYSTEM_FONT_STACK;
}

/** Loads a preset's font faces once; a failed load is retried the next time. */
export function loadFontPreset(preset: FontPreset): Promise<void> {
  const existing = loadPromises.get(preset.id);
  if (existing) return existing;

  const promise = preset.load().then(() => undefined);
  promise.catch(() => loadPromises.delete(preset.id));
  loadPromises.set(preset.id, promise);
  return promise;
}

export function applyFontPreset(preset: FontPreset | null): void {
  const { style } = document.documentElement;
  if (preset) {
    style.setProperty("--font-sans", getFontStack(preset));
  } else {
    style.removeProperty("--font-sans");
  }
}

/** Applies the configured font to the whole document and loads its files when needed. */
export function useDocumentFont(setting: FontSetting, language: SupportedLanguage): void {
  const preset = resolveFontPreset(setting, language);

  useEffect(() => {
    applyFontPreset(preset);
    if (!preset) return;
    loadFontPreset(preset).catch((error) => {
      // The system font stays in place behind the preset.
      console.error(`Failed to load ${preset.label}`, error);
    });
  }, [preset]);
}
