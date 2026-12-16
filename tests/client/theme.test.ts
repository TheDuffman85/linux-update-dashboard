import { afterEach, describe, expect, test, vi } from "vitest";
import { resolveThemePreference } from "../../client/hooks/useTheme";

describe("theme preference", () => {
  afterEach(() => vi.unstubAllGlobals());

  test.each(["system", "dark", "light"])("the saved %s theme overrides the old browser setting", (theme) => {
    vi.stubGlobal("localStorage", { getItem: () => theme === "dark" ? "light" : "dark" });
    expect(resolveThemePreference(theme)).toBe(theme);
  });

  test.each(["light", "dark", "system"])("keeps a legacy %s setting until a theme is saved", (stored) => {
    vi.stubGlobal("localStorage", { getItem: () => stored });
    expect(resolveThemePreference()).toBe(stored);
  });

  test.each(["light", "dark"])("follows the system when signed out, even with a legacy %s setting", (stored) => {
    vi.stubGlobal("localStorage", { getItem: () => stored });
    expect(resolveThemePreference(undefined, true)).toBe("system");
  });

  test("follows the system when storage is empty, invalid or unavailable", () => {
    for (const stored of [null, "solarized"]) {
      vi.stubGlobal("localStorage", { getItem: () => stored });
      expect(resolveThemePreference()).toBe("system");
    }
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); } });
    expect(resolveThemePreference()).toBe("system");
  });
});
