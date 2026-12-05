import type { CSSProperties } from "react";
import {
  type DashboardGroupColor,
  type DashboardGroupPresetColor,
  isDashboardGroupCustomColor,
  isDashboardGroupPresetColor,
} from "../../shared/dashboard-group-colors";

export {
  DASHBOARD_GROUP_COLORS,
  isDashboardGroupColor,
  isDashboardGroupCustomColor,
} from "../../shared/dashboard-group-colors";
export type { DashboardGroupColor, DashboardGroupPresetColor } from "../../shared/dashboard-group-colors";

/** How to draw a group color: classes for a preset, inline styles for a custom hex color. */
export interface DashboardGroupColorDisplay {
  /** A filled dot or swatch of the color. */
  swatch: { className: string; style?: CSSProperties };
  /** The left accent border of a colored group section. */
  accent: { className: string; style?: CSSProperties };
}

// Full class names, so Tailwind finds them when it scans the source.
const PRESET_CLASSES: Record<DashboardGroupPresetColor, { swatch: string; accent: string }> = {
  red: { swatch: "bg-red-500", accent: "border-l-red-500" },
  orange: { swatch: "bg-orange-500", accent: "border-l-orange-500" },
  amber: { swatch: "bg-amber-400", accent: "border-l-amber-400" },
  green: { swatch: "bg-green-500", accent: "border-l-green-500" },
  teal: { swatch: "bg-teal-500", accent: "border-l-teal-500" },
  sky: { swatch: "bg-sky-500", accent: "border-l-sky-500" },
  blue: { swatch: "bg-blue-600", accent: "border-l-blue-600" },
  violet: { swatch: "bg-violet-500", accent: "border-l-violet-500" },
  pink: { swatch: "bg-pink-500", accent: "border-l-pink-500" },
  slate: { swatch: "bg-slate-500", accent: "border-l-slate-500" },
};

export function dashboardGroupColorDisplay(
  color: DashboardGroupColor | null | undefined,
): DashboardGroupColorDisplay | null {
  if (isDashboardGroupPresetColor(color)) {
    const classes = PRESET_CLASSES[color];
    return {
      swatch: { className: classes.swatch },
      accent: { className: `border-l-4 ${classes.accent}` },
    };
  }
  // Only a validated hex value ever reaches a style attribute.
  if (isDashboardGroupCustomColor(color)) {
    return {
      swatch: { className: "", style: { backgroundColor: color } },
      accent: { className: "border-l-4", style: { borderLeftColor: color } },
    };
  }
  return null;
}

/** The name of a color for labels and tooltips: a translated preset name, or the hex value. */
export function dashboardGroupColorLabel(
  color: DashboardGroupColor,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  if (isDashboardGroupPresetColor(color)) {
    return t(`pages.dashboard.groupColor${color[0].toUpperCase()}${color.slice(1)}`);
  }
  return t("pages.dashboard.groupColorCustomValue", { color: color.toUpperCase() });
}
