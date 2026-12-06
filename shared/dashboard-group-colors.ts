/**
 * Colors a dashboard group can be marked with: one of the preset keys, which the
 * client maps to classes that read well in both light and dark mode, or a custom
 * `#rrggbb` hex color. A group stores the key or the hex value, or null for no color.
 */
export const DASHBOARD_GROUP_COLORS = [
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "sky",
  "blue",
  "violet",
  "pink",
  "slate",
] as const;

export type DashboardGroupPresetColor = (typeof DASHBOARD_GROUP_COLORS)[number];

/** A preset key, or a custom color as `#rrggbb`. */
export type DashboardGroupColor = DashboardGroupPresetColor | `#${string}`;

const CUSTOM_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

export function isDashboardGroupPresetColor(value: unknown): value is DashboardGroupPresetColor {
  return typeof value === "string" && (DASHBOARD_GROUP_COLORS as readonly string[]).includes(value);
}

export function isDashboardGroupCustomColor(value: unknown): value is `#${string}` {
  return typeof value === "string" && CUSTOM_COLOR_PATTERN.test(value);
}

export function isDashboardGroupColor(value: unknown): value is DashboardGroupColor {
  return isDashboardGroupPresetColor(value) || isDashboardGroupCustomColor(value);
}

/** Stores custom colors in lower case, so the same color always compares equal. */
export function normalizeDashboardGroupColor(color: DashboardGroupColor): DashboardGroupColor {
  return isDashboardGroupCustomColor(color) ? (color.toLowerCase() as `#${string}`) : color;
}
