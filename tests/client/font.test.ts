import { readFileSync } from "fs";
import path from "path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  FONT_PRESETS,
  applyFontPreset,
  getFontStack,
  loadFontPreset,
  resolveFontPreset,
  type FontPreset,
} from "../../client/lib/font";
import { FONT_PRESET_IDS, normalizeFontSetting } from "../../shared/fonts";

describe("font presets", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("normalizes stored settings", () => {
    expect(normalizeFontSetting("ibm-plex-sans-jp")).toBe("ibm-plex-sans-jp");
    expect(normalizeFontSetting("auto")).toBe("auto");
    expect(normalizeFontSetting("Comic Sans")).toBe("system");
    expect(normalizeFontSetting(undefined)).toBe("system");
  });

  test("provides font files for every setting the server accepts", () => {
    expect(FONT_PRESETS.map((preset) => preset.id)).toEqual([...FONT_PRESET_IDS]);
  });

  test("matches each language to its preset when set to auto", () => {
    expect(resolveFontPreset("auto", "ja")?.family).toBe("IBM Plex Sans JP");
    expect(resolveFontPreset("auto", "ar")?.family).toBe("IBM Plex Sans Arabic");
    expect(resolveFontPreset("auto", "hi")?.family).toBe("IBM Plex Sans Devanagari");
    expect(resolveFontPreset("auto", "zh")?.family).toBe("Noto Sans SC Variable");
    expect(resolveFontPreset("auto", "ru")?.family).toBe("IBM Plex Sans");
    expect(resolveFontPreset("inter", "ja")?.family).toBe("Inter Variable");
    expect(resolveFontPreset("system", "ja")).toBeNull();
  });

  test("keeps the stylesheet's system stack behind the selected family", () => {
    const css = readFileSync(
      path.resolve(import.meta.dirname, "../../client/styles/app.css"),
      "utf8",
    );
    const systemStack = getFontStack(null);

    expect(css).toContain(`--font-sans: ${systemStack};`);
    expect(getFontStack(resolveFontPreset("inter", "en"))).toBe(
      `'Inter Variable', ${systemStack}`,
    );
  });

  test("overrides the font on the document and restores the system font", () => {
    const style = { setProperty: vi.fn(), removeProperty: vi.fn() };
    vi.stubGlobal("document", { documentElement: { style } });

    applyFontPreset(resolveFontPreset("inter", "en"));
    expect(style.setProperty).toHaveBeenCalledWith(
      "--font-sans",
      "'Inter Variable', system-ui, sans-serif",
    );
    applyFontPreset(null);
    expect(style.removeProperty).toHaveBeenCalledWith("--font-sans");
  });

  test("reuses a pending load and retries after a failure", async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("chunk missing"))
      .mockResolvedValue([]);
    const preset = {
      id: "retry-test",
      label: "Retry",
      family: "Retry",
      load,
    } as unknown as FontPreset;

    await expect(loadFontPreset(preset)).rejects.toThrow("chunk missing");
    const first = loadFontPreset(preset);
    expect(loadFontPreset(preset)).toBe(first);
    await first;
    expect(load).toHaveBeenCalledTimes(2);
  });
});
