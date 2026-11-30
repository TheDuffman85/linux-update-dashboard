import { describe, expect, test } from "vitest";
import {
  NO_UPGRADE_SCRIPT,
  buildCustomActionKey,
  isCustomActionEnabled,
  withCustomActionEnabled,
} from "../../client/lib/scripts";

describe("custom action assignment", () => {
  const assigned = { id: "custom:4", isDefault: false };
  const everywhere = { id: "custom:5", isDefault: true };

  test("keys each action by its custom script number", () => {
    expect(buildCustomActionKey("custom:4")).toBe("system/custom_action/4");
    expect(buildCustomActionKey("builtin:system:reboot")).toBeNull();
  });

  test("assigns and removes an action that is not on every system", () => {
    const on = withCustomActionEnabled({ "system/reboot": "custom:1" }, assigned, true);
    expect(on).toEqual({ "system/reboot": "custom:1", "system/custom_action/4": "custom:4" });
    expect(isCustomActionEnabled(assigned, on)).toBe(true);

    const off = withCustomActionEnabled(on, assigned, false);
    expect(off).toEqual({ "system/reboot": "custom:1" });
    expect(isCustomActionEnabled(assigned, off)).toBe(false);
  });

  test("opts a system out of an action on every system and back in", () => {
    expect(isCustomActionEnabled(everywhere, {})).toBe(true);

    const off = withCustomActionEnabled({}, everywhere, false);
    expect(off).toEqual({ "system/custom_action/5": NO_UPGRADE_SCRIPT });
    expect(isCustomActionEnabled(everywhere, off)).toBe(false);

    expect(withCustomActionEnabled(off, everywhere, true)).toEqual({});
  });
});
