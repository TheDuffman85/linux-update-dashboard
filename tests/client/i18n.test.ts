import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, test, vi } from "vitest";
import i18next from "i18next";
import {
  BROWSER_LANGUAGE_SETTING,
  getBrowserLanguage,
  i18nResources,
  normalizeLanguagePreference,
  resolveLanguagePreference,
  translateForLanguage,
} from "../../client/lib/i18n";

describe("i18n language resolution", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("uses browser preference when no explicit language is saved", () => {
    vi.stubGlobal("navigator", {
      languages: ["de-DE", "en-US"],
      language: "de-DE",
    });

    expect(normalizeLanguagePreference(undefined)).toBe(BROWSER_LANGUAGE_SETTING);
    expect(resolveLanguagePreference(BROWSER_LANGUAGE_SETTING)).toBe("de");
  });

  test("normalizes explicit language variants", () => {
    expect(normalizeLanguagePreference("en-US")).toBe("en");
    expect(normalizeLanguagePreference("EN_gb")).toBe("en");
    expect(normalizeLanguagePreference("ar-EG")).toBe("ar");
    expect(normalizeLanguagePreference("fr-FR")).toBe("fr");
    expect(normalizeLanguagePreference("hi-IN")).toBe("hi");
    expect(normalizeLanguagePreference("ja-JP")).toBe("ja");
    expect(normalizeLanguagePreference("pt-BR")).toBe("pt");
    expect(normalizeLanguagePreference("zh_CN")).toBe("zh");
  });

  test("falls back to English for unsupported browser languages", () => {
    vi.stubGlobal("navigator", {
      languages: ["nl-NL", "sv-SE"],
      language: "nl-NL",
    });

    expect(getBrowserLanguage()).toBe("en");
  });

  test("loads translations from the i18next JSON resources", () => {
    expect(i18nResources.ar.translation["pages.settings.settings"]).toBe("الإعدادات");
    expect(i18nResources.en.translation["pages.settings.settings"]).toBe("Settings");
    expect(i18nResources.de.translation["pages.settings.settings"]).toBe("Einstellungen");
    expect(i18nResources.fr.translation["pages.settings.settings"]).toBe("Paramètres");
    expect(i18nResources.hi.translation["pages.settings.settings"]).toBe("सेटिंग्स");
    expect(i18nResources.ja.translation["pages.settings.settings"]).toBe("設定");
    expect(i18nResources.ja.translation["pages.systemDetail.activity.checkedForUpdates"])
      .toBe("更新を確認しました");
    expect(i18nResources.ja.translation["pages.systemDetail.countUpdatesFound"])
      .toBe("{count} 件の更新が見つかりました");
    expect(i18nResources.ja.translation["pages.systemDetail.completedInDuration"])
      .toBe("{duration} で完了");
    expect(i18nResources.pt.translation["pages.settings.settings"]).toBe("Configurações");
    expect(i18nResources.es.translation["pages.settings.settings"]).toBe("Ajustes");
    expect(i18nResources.ru.translation["pages.settings.settings"]).toBe("Настройки");
    expect(i18nResources.zh.translation["pages.settings.settings"]).toBe("设置");
    expect(i18next.t("pages.settings.browserDefaultLanguage", { language: "English" }))
      .toBe("Browser default (English)");
  });

  test("translates for an explicit language without changing the active language", async () => {
    await i18next.changeLanguage("en");

    expect(translateForLanguage("de", "pages.settings.settingsSaved"))
      .toBe("Einstellungen gespeichert");
    expect(i18next.language).toBe("en");
  });

  test("keeps every locale aligned with English keys", () => {
    const englishKeys = Object.keys(i18nResources.en.translation).sort();

    for (const [language, resource] of Object.entries(i18nResources)) {
      expect(Object.keys(resource.translation).sort(), language).toEqual(englishKeys);
    }
  });

  test("keeps interpolation placeholders aligned with English", () => {
    const getPlaceholders = (value: unknown) =>
      Array.from(String(value ?? "").matchAll(/\{([^}]+)\}/g))
        .map((match) => match[1])
        .sort();

    for (const [language, resource] of Object.entries(i18nResources)) {
      for (const [key, englishValue] of Object.entries(i18nResources.en.translation)) {
        expect(getPlaceholders((resource.translation as Record<string, string>)[key]), `${language}:${key}`)
          .toEqual(getPlaceholders(englishValue));
      }
    }
  });

  test("translates the runtime panel for every script operation in every locale", () => {
    const fields = ["purpose", "stepBehavior", "outputConsumer", "parserBehavior", "exitCodeBehavior"];
    for (const file of readdirSync(join(process.cwd(), "client/locales"))) {
      const locale = JSON.parse(readFileSync(join(process.cwd(), "client/locales", file), "utf8")) as Record<string, string>;
      for (const operation of ["pre_upgrade", "post_upgrade", "custom_action"]) {
        for (const field of fields) {
          const key = `pages.scripts.runtime.${operation}.${field}`;
          expect(locale[key], `${file}: ${key}`).toBeTruthy();
          // A single brace starts interpolation here, so placeholders would be mangled.
          expect(locale[key], `${file}: ${key}`).not.toContain("{");
        }
      }
    }
  });
});
