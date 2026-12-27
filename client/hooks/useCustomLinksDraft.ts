import { useState } from "react";
import {
  useCustomLinks,
  useSystemCustomLinkOrder,
  type CustomLink,
  type SystemCustomLinkChoices,
} from "../lib/custom-links";

/** The links in the order given; any it does not name follow in their own order. */
function inOrder(links: CustomLink[], ids: number[]): CustomLink[] {
  const byId = new Map(links.map((link) => [link.id, link]));
  const ordered = ids.flatMap((id) => byId.get(id) ?? []);
  const named = new Set(ids);
  return [...ordered, ...links.filter((link) => !named.has(link.id))];
}

function moveId(ids: number[], fromIndex: number, toIndex: number): number[] {
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

/** What to save of a system's custom links, or undefined if nothing was changed. */
export function getCustomLinkChanges({ links, offered, chosen, changedOrder }: {
  links: Pick<CustomLink, "id" | "isDefault">[];
  /** The links the system offers so far, and those it is to offer. */
  offered: ReadonlySet<number>;
  chosen: ReadonlySet<number>;
  changedOrder: { ids: number[]; own: boolean } | null;
}): SystemCustomLinkChoices | undefined {
  const choicesChanged = links.some((link) => !link.isDefault && chosen.has(link.id) !== offered.has(link.id));
  if (!choicesChanged && !changedOrder) return undefined;
  // One deleted since would have the whole form refused.
  const known = new Set(links.map((link) => link.id));
  return {
    linkIds: [...chosen].filter((id) => known.has(id)),
    // Sent only when changed here, so the system keeps the order it has otherwise.
    ...(changedOrder ? { order: changedOrder.own ? changedOrder.ids.filter((id) => known.has(id)) : null } : {}),
  };
}

/**
 * The custom links a system offers, and their order, while they are chosen. Until the
 * links are dragged, the system follows the order of the Custom links page. Nothing is
 * saved from here.
 */
export function useCustomLinksDraft(
  /** The system the choices begin with, or undefined for a new one without a source. */
  systemId: number | undefined,
  { enabled }: { enabled: boolean },
) {
  const query = useCustomLinks({ enabled });
  const systemOrder = useSystemCustomLinkOrder(systemId ?? 0, { enabled: enabled && systemId !== undefined });
  const [selected, setSelected] = useState<Set<number> | null>(null);
  // An order dragged here (own) or taken back to the page's (not own).
  const [changedOrder, setChangedOrder] = useState<{ ids: number[]; own: boolean } | null>(null);
  const links = query.data ?? [];
  const offered = new Set(
    links.filter((link) => link.systems.some((system) => system.id === systemId)).map((link) => link.id),
  );
  const chosen = selected ?? offered;
  const orderedLinks = inOrder(links, changedOrder?.ids ?? systemOrder.data?.linkIds ?? []);

  return {
    isLoading: query.isLoading || systemOrder.isLoading,
    error: query.error ?? systemOrder.error,
    links: orderedLinks,
    chosen,
    ownOrder: changedOrder?.own ?? systemOrder.data?.ownOrder ?? false,
    changes: getCustomLinkChanges({ links, offered, chosen, changedOrder }),

    toggle: (id: number, checked: boolean) => {
      const next = new Set(chosen);
      if (checked) next.add(id);
      else next.delete(id);
      setSelected(next);
    },
    move: (fromIndex: number, toIndex: number) => {
      setChangedOrder({ ids: moveId(orderedLinks.map((link) => link.id), fromIndex, toIndex), own: true });
    },
    followDefaultOrder: () => {
      setChangedOrder({ ids: links.map((link) => link.id), own: false });
    },
  };
}

export type CustomLinksDraft = ReturnType<typeof useCustomLinksDraft>;
