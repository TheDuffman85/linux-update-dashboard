import { describe, expect, test } from "vitest";
import {
  isDashboardGroupColor,
  normalizeDashboardGroupColor,
} from "../../shared/dashboard-group-colors";
import { dashboardGroupColorDisplay, dashboardGroupColorLabel } from "../../client/lib/dashboard-group-colors";

describe("dashboard group colors", () => {
  test("accepts presets and #rrggbb colors only", () => {
    for (const valid of ["red", "slate", "#000000", "#A1b2C3"]) {
      expect(isDashboardGroupColor(valid)).toBe(true);
    }
    for (const invalid of [null, 1, "", "Red", "chartreuse", "#fff", "#1234567", "rgb(0,0,0)", "#12345g", "#123456;x"]) {
      expect(isDashboardGroupColor(invalid)).toBe(false);
    }
  });

  test("stores custom colors in lower case", () => {
    expect(normalizeDashboardGroupColor("#A1B2C3")).toBe("#a1b2c3");
    expect(normalizeDashboardGroupColor("teal")).toBe("teal");
  });

  test("draws presets with classes and custom colors with inline styles", () => {
    expect(dashboardGroupColorDisplay("teal")).toEqual({
      swatch: { className: "bg-teal-500" },
      accent: { className: "border-l-4 border-l-teal-500" },
    });
    expect(dashboardGroupColorDisplay("#a1b2c3")).toEqual({
      swatch: { className: "", style: { backgroundColor: "#a1b2c3" } },
      accent: { className: "border-l-4", style: { borderLeftColor: "#a1b2c3" } },
    });
    expect(dashboardGroupColorDisplay(null)).toBeNull();
    // A stored value that is not a known color draws nothing rather than raw CSS.
    expect(dashboardGroupColorDisplay("url(x)" as never)).toBeNull();
  });

  test("labels presets by name and custom colors by their hex value", () => {
    const t = (key: string, values?: Record<string, string>) =>
      values?.color ? `${key}:${values.color}` : key;
    expect(dashboardGroupColorLabel("sky", t)).toBe("pages.dashboard.groupColorSky");
    expect(dashboardGroupColorLabel("#a1b2c3", t)).toBe("pages.dashboard.groupColorCustomValue:#A1B2C3");
  });
});
