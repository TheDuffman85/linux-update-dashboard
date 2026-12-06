/**
 * Where a dragged system or group would land on the dashboard. `index` counts
 * the items of the target list without the dragged one, so the preview and the
 * drop use the same position.
 */
export type DashboardDropTarget =
  | { kind: "system"; groupKey: string; index: number }
  | { kind: "group"; index: number };

type SystemLike = { id: number };

type SectionLike<S extends SystemLike> = {
  key: string;
  groupId: number | null;
  systems: S[];
};

export function sameDropTarget(
  a: DashboardDropTarget | null,
  b: DashboardDropTarget | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.index !== b.index) return false;
  return a.kind === "group" || a.groupKey === (b as typeof a).groupKey;
}

/** The drop index next to the item at `itemIndex`, before or after it. */
export function dropIndexBeside(itemIndex: number, before: boolean): number {
  return before ? itemIndex : itemIndex + 1;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** The sections in their new order, or null when the drop changes nothing. */
export function reorderSectionsForDrop<T extends { key: string }>(
  sections: T[],
  sourceKey: string,
  index: number,
): T[] | null {
  const sourceIndex = sections.findIndex((section) => section.key === sourceKey);
  if (sourceIndex < 0) return null;
  const rest = sections.filter((_, i) => i !== sourceIndex);
  const targetIndex = clamp(index, 0, rest.length);
  if (targetIndex === sourceIndex) return null;
  rest.splice(targetIndex, 0, sections[sourceIndex]);
  return rest;
}

/**
 * Every section's systems after moving one system to the drop target, or null
 * when the drop changes nothing.
 */
export function placeSystemForDrop<S extends SystemLike>(
  sections: SectionLike<S>[],
  systemId: number,
  target: { groupKey: string; index: number },
): Array<{ groupId: number | null; systems: S[] }> | null {
  const sourceSection = sections.find((section) =>
    section.systems.some((system) => system.id === systemId),
  );
  const targetSection = sections.find(
    (section) => section.key === target.groupKey,
  );
  if (!sourceSection || !targetSection) return null;
  const sourceIndex = sourceSection.systems.findIndex(
    (system) => system.id === systemId,
  );
  const source = sourceSection.systems[sourceIndex];
  const sameSection = sourceSection === targetSection;
  const targetIndex = clamp(
    target.index,
    0,
    targetSection.systems.length - (sameSection ? 1 : 0),
  );
  if (sameSection && targetIndex === sourceIndex) return null;
  return sections.map((section) => {
    const systems = section.systems.filter((system) => system.id !== systemId);
    if (section === targetSection) systems.splice(targetIndex, 0, source);
    return { groupId: section.groupId, systems };
  });
}
