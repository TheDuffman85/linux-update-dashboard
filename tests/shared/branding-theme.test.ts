import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_BRANDING_THEME,
  MIN_ACCENT_CONTRAST,
  THEME_SHADES,
  buildBrandingThemeCss,
  generateAccentScale,
  getAccentContrast,
  getContrastRatio,
  getResolvedThemeModeVariables,
  isDefaultBrandingTheme,
  isSameBrandingTheme,
  normalizeBrandingTheme,
  normalizeHexColor,
  parseBrandingThemeInput,
  resolveThemeMode,
} from "../../shared/branding-theme";

describe("branding theme", () => {
  test("normalizes hex colors and rejects anything else", () => {
    expect(normalizeHexColor("#ABC")).toBe("#aabbcc");
    expect(normalizeHexColor(" e11d48 ")).toBe("#e11d48");
    expect(normalizeHexColor("red")).toBeNull();
    expect(normalizeHexColor("#e11d48;}body{")).toBeNull();
    expect(normalizeHexColor(42)).toBeNull();
  });

  test("falls back to the defaults for invalid stored values", () => {
    expect(normalizeBrandingTheme(null)).toEqual(DEFAULT_BRANDING_THEME);
    expect(
      normalizeBrandingTheme({ light: { accent: "nope", neutral: "zinc" }, dark: "x" }),
    ).toEqual({
      light: { accent: null, neutral: "zinc", sidebar: null },
      dark: { accent: null, neutral: null, sidebar: null },
    });
  });

  test("rejects invalid admin input", () => {
    expect(() => parseBrandingThemeInput([])).toThrow();
    expect(() => parseBrandingThemeInput({ light: { accent: "blue" } })).toThrow();
    expect(() => parseBrandingThemeInput({ dark: { neutral: "pink" } })).toThrow();
    expect(parseBrandingThemeInput({ light: { accent: "", neutral: "" } })).toEqual(
      DEFAULT_BRANDING_THEME,
    );
  });

  test("dark mode inherits the light mode colors unless overridden", () => {
    const theme = {
      light: { accent: "#e11d48", neutral: "stone" as const, sidebar: null },
      dark: { accent: null, neutral: "zinc" as const, sidebar: null },
    };
    expect(resolveThemeMode(theme, "dark")).toEqual({ accent: "#e11d48", neutral: "zinc" });
    expect(resolveThemeMode(DEFAULT_BRANDING_THEME, "light")).toEqual({
      accent: null,
      neutral: "slate",
    });
  });

  test("generates a full accent scale that keeps the chosen color", () => {
    const scale = generateAccentScale("#e11d48");
    expect(Object.keys(scale).map(Number)).toEqual([...THEME_SHADES]);
    expect(Object.values(scale)).toContain("#e11d48");
    for (const value of Object.values(scale)) expect(value).toMatch(/^#[0-9a-f]{6}$/);
    // Lighter shades come first.
    expect(getContrastRatio(scale[50], "#000000")).toBeGreaterThan(
      getContrastRatio(scale[950], "#000000"),
    );
  });

  test("darkens a generated button shade until white text is readable", () => {
    const scale = generateAccentScale("#7dd3fc");
    expect(getContrastRatio("#ffffff", scale[600])).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
  });

  test("builds CSS only for explicit settings", () => {
    expect(buildBrandingThemeCss(DEFAULT_BRANDING_THEME)).toBe("");

    const css = buildBrandingThemeCss({
      light: { accent: "#e11d48", neutral: null, sidebar: null },
      dark: { accent: null, neutral: "zinc", sidebar: null },
    });
    expect(css).toMatch(/^:root\{--color-blue-50:#[0-9a-f]{6};/);
    expect(css).toContain("--color-blue-600:");
    expect(css).not.toMatch(/:root\{[^}]*--color-slate-/);
    expect(css).toContain(':root[data-theme="dark"]{--color-slate-50:oklch(98.5% 0 0);');
    expect(css).not.toMatch(/data-theme="dark"\]\{[^}]*--color-blue-/);
  });

  test("previews resolve every color, including the defaults", () => {
    const variables = getResolvedThemeModeVariables(DEFAULT_BRANDING_THEME, "dark");
    expect(variables["--color-blue-600"]).toBe("oklch(54.6% 0.245 262.881)");
    expect(variables["--color-slate-900"]).toBe("oklch(20.8% 0.042 265.755)");
    expect(DEFAULT_ACCENT_COLOR).toMatch(/^#[0-9a-f]{6}$/);
  });

  test("validates sidebar colors and keeps them separate per mode", () => {
    expect(
      parseBrandingThemeInput({ light: { sidebar: "light" }, dark: { sidebar: "#ABC" } }),
    ).toEqual({
      light: { accent: null, neutral: null, sidebar: "light" },
      dark: { accent: null, neutral: null, sidebar: "#aabbcc" },
    });
    expect(parseBrandingThemeInput({ light: { sidebar: "" } })).toEqual(DEFAULT_BRANDING_THEME);
    expect(() => parseBrandingThemeInput({ light: { sidebar: "red;}" } })).toThrow(
      "light sidebar must be",
    );
    expect(normalizeBrandingTheme({ light: { sidebar: "red;}" } })).toEqual(DEFAULT_BRANDING_THEME);

    const none = DEFAULT_BRANDING_THEME.light;
    const light = { light: { ...none, sidebar: "light" }, dark: none };
    expect(isDefaultBrandingTheme(light)).toBe(false);
    expect(isSameBrandingTheme(light, DEFAULT_BRANDING_THEME)).toBe(false);
    expect(buildBrandingThemeCss(light)).toMatch(
      /^:root:not\(\[data-theme="dark"\]\)\{--color-sidebar:#ffffff;[^}]*\}$/,
    );
    expect(
      buildBrandingThemeCss({ light: none, dark: { ...none, sidebar: "#0f766e" } }),
    ).toMatch(/^:root\[data-theme="dark"\]\{--color-sidebar:#0f766e;[^}]*\}$/);
  });

  test("previews the built-in sidebar unless the mode has its own", () => {
    const none = DEFAULT_BRANDING_THEME.light;
    const theme = { light: { ...none, sidebar: "light" }, dark: none };
    expect(getResolvedThemeModeVariables(theme, "light")["--color-sidebar"]).toBe("#ffffff");
    expect(getResolvedThemeModeVariables(theme, "dark")["--color-sidebar"]).toBe(
      "var(--color-slate-950)",
    );
  });

  test("keeps the built-in sidebar of previews in sync with app.css", () => {
    const css = readFileSync(new URL("../../client/styles/app.css", import.meta.url), "utf8");
    const variables = Object.entries(getResolvedThemeModeVariables(DEFAULT_BRANDING_THEME, "light"));
    const sidebar = variables.filter(([name]) => name.startsWith("--color-sidebar"));
    expect(sidebar.length).toBeGreaterThan(0);
    for (const [name, value] of sidebar) expect(css).toContain(`  ${name}: ${value};`);
  });

  test("keeps sidebar text readable on any custom color", () => {
    const none = DEFAULT_BRANDING_THEME.light;
    const colors = ["#000000", "#1e293b", "#e11d48", "#777777", "#2b7fff", "#facc15", "#ffffff"];
    for (const sidebar of colors) {
      const variables = getResolvedThemeModeVariables(
        { light: { ...none, sidebar }, dark: none },
        "light",
      );
      for (const name of ["foreground", "muted", "subtle", "accent", "warning"]) {
        // Mid grays peak just below 4.5:1 even with the better of both text colors.
        expect(
          getContrastRatio(variables[`--color-sidebar-${name}`], sidebar),
          `${name} on ${sidebar}`,
        ).toBeGreaterThanOrEqual(4.45);
      }
    }
  });

  test("reports the contrast of custom accents only", () => {
    expect(getAccentContrast(DEFAULT_BRANDING_THEME, "light")).toBeNull();
    const contrast = getAccentContrast(
      // Kept as shade 600, so it is not darkened for the button text.
      { light: { accent: "#8b5cf6", neutral: null, sidebar: null }, dark: { accent: null, neutral: null, sidebar: null } },
      "light",
    );
    expect(contrast!.accentText).toBeLessThan(MIN_ACCENT_CONTRAST);
  });
});
