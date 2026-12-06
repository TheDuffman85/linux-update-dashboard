import { describe, expect, test } from "vitest";
import {
  dropIndexBeside,
  placeSystemForDrop,
  reorderSectionsForDrop,
  sameDropTarget,
} from "../../client/lib/dashboard-drag";

const sections = [
  { key: "1", groupId: 1, systems: [{ id: 10 }, { id: 11 }, { id: 12 }] },
  { key: "2", groupId: 2, systems: [{ id: 20 }] },
  { key: "ungrouped", groupId: null, systems: [] as Array<{ id: number }> },
];

const ids = (result: ReturnType<typeof placeSystemForDrop> | null) =>
  result?.map((section) => section.systems.map((system) => system.id));

describe("dashboard drag", () => {
  test("compares drop targets", () => {
    expect(sameDropTarget(null, null)).toBe(true);
    expect(sameDropTarget({ kind: "group", index: 1 }, { kind: "group", index: 1 })).toBe(true);
    expect(sameDropTarget({ kind: "group", index: 1 }, { kind: "group", index: 2 })).toBe(false);
    expect(
      sameDropTarget(
        { kind: "system", groupKey: "1", index: 0 },
        { kind: "system", groupKey: "2", index: 0 },
      ),
    ).toBe(false);
    expect(
      sameDropTarget({ kind: "system", groupKey: "1", index: 0 }, { kind: "group", index: 0 }),
    ).toBe(false);
  });

  test("places the drop before or after the item under the pointer", () => {
    expect(dropIndexBeside(2, true)).toBe(2);
    expect(dropIndexBeside(2, false)).toBe(3);
  });

  test("moves a system within its group", () => {
    expect(ids(placeSystemForDrop(sections, 10, { groupKey: "1", index: 2 }))).toEqual([
      [11, 12, 10],
      [20],
      [],
    ]);
    expect(ids(placeSystemForDrop(sections, 12, { groupKey: "1", index: 0 }))).toEqual([
      [12, 10, 11],
      [20],
      [],
    ]);
  });

  test("moves a system to another group, also an empty one", () => {
    expect(ids(placeSystemForDrop(sections, 11, { groupKey: "2", index: 0 }))).toEqual([
      [10, 12],
      [11, 20],
      [],
    ]);
    expect(ids(placeSystemForDrop(sections, 11, { groupKey: "ungrouped", index: 5 }))).toEqual([
      [10, 12],
      [20],
      [11],
    ]);
  });

  test("ignores a system drop that changes nothing", () => {
    expect(placeSystemForDrop(sections, 11, { groupKey: "1", index: 1 })).toBeNull();
    expect(placeSystemForDrop(sections, 99, { groupKey: "1", index: 0 })).toBeNull();
    expect(placeSystemForDrop(sections, 10, { groupKey: "missing", index: 0 })).toBeNull();
  });

  test("reorders groups and ignores a drop in place", () => {
    const keys = (result: Array<{ key: string }> | null) => result?.map((section) => section.key);
    expect(keys(reorderSectionsForDrop(sections, "1", 2))).toEqual(["2", "ungrouped", "1"]);
    expect(keys(reorderSectionsForDrop(sections, "ungrouped", 0))).toEqual(["ungrouped", "1", "2"]);
    expect(reorderSectionsForDrop(sections, "2", 1)).toBeNull();
    expect(reorderSectionsForDrop(sections, "missing", 0)).toBeNull();
  });
});
