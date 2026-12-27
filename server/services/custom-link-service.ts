import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../db";
import { customLinks, systemCustomLinkOrder, systemCustomLinks, systems } from "../db/schema";
import {
  expandCustomLinkUrl,
  validateCustomLink,
  type CustomLinkValues,
} from "../../shared/custom-links";

export interface CustomLink {
  id: number;
  /** Position on the Custom links page and in each system's menu. */
  sortOrder: number;
  name: string;
  url: string;
  description: string | null;
  /** Offered on every system; a system cannot leave it out. */
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A link as the Custom links page lists it, with the systems that offer it. */
export interface CustomLinkSummary extends CustomLink {
  /** The systems it is assigned to, or all of them when it is starred. */
  systems: Array<{ id: number; name: string }>;
  /** Those of `systems` whose values do not make a valid URL: their menus leave it out. */
  unusableOn: Array<{ id: number; name: string }>;
}

/** A link as a system's menu offers it, with the system's values filled in. */
export interface SystemCustomLink {
  id: number;
  name: string;
  description: string | null;
  url: string;
}

export class CustomLinkNotFoundError extends Error {
  constructor() {
    super("Custom link not found");
    this.name = "CustomLinkNotFoundError";
  }
}

type SystemLinkTarget = CustomLinkValues & { id: number };

function now(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function listAllLinks(): CustomLink[] {
  return getDb()
    .select()
    .from(customLinks)
    .orderBy(asc(customLinks.sortOrder), asc(customLinks.id))
    .all();
}

/** Each system's own choices, by system and then link. */
function getChoices(systemIds: number[]): Map<number, Map<number, boolean>> {
  const choices = new Map<number, Map<number, boolean>>();
  if (systemIds.length === 0) return choices;
  const rows = getDb()
    .select()
    .from(systemCustomLinks)
    .where(inArray(systemCustomLinks.systemId, systemIds))
    .all();
  for (const row of rows) {
    const forSystem = choices.get(row.systemId) ?? new Map<number, boolean>();
    forSystem.set(row.linkId, row.enabled);
    choices.set(row.systemId, forSystem);
  }
  return choices;
}

/** Each system's own order, by system and then link; systems that follow the links' order have none. */
function getOrders(systemIds: number[]): Map<number, Map<number, number>> {
  const orders = new Map<number, Map<number, number>>();
  if (systemIds.length === 0) return orders;
  const rows = getDb()
    .select()
    .from(systemCustomLinkOrder)
    .where(inArray(systemCustomLinkOrder.systemId, systemIds))
    .all();
  for (const row of rows) {
    const forSystem = orders.get(row.systemId) ?? new Map<number, number>();
    forSystem.set(row.linkId, row.sortOrder);
    orders.set(row.systemId, forSystem);
  }
  return orders;
}

/**
 * The links in a system's own order. Links it has no place for, such as ones
 * added since, follow in the links' order.
 */
function inSystemOrder<T extends { id: number }>(links: T[], order: Map<number, number> | undefined): T[] {
  if (!order || order.size === 0) return links;
  const placed = links.filter((link) => order.has(link.id));
  placed.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  return [...placed, ...links.filter((link) => !order.has(link.id))];
}

// A link on all systems is always offered, even where an older version stored that
// the system leaves it out.
function offers(link: CustomLink, choices: Map<number, boolean> | undefined): boolean {
  return link.isDefault || choices?.get(link.id) === true;
}

export function listCustomLinks(): CustomLinkSummary[] {
  const links = listAllLinks();
  const allSystems = getDb()
    .select({
      id: systems.id,
      name: systems.name,
      hostname: systems.hostname,
      port: systems.port,
      username: systems.username,
    })
    .from(systems)
    .orderBy(asc(sql`${systems.name} COLLATE NOCASE`), asc(systems.id))
    .all();
  const choices = getChoices(allSystems.map((system) => system.id));
  return links.map((link) => {
    const offeredOn = allSystems.filter((system) => offers(link, choices.get(system.id)));
    return {
      ...link,
      // The assignments, so the chooser keeps them even where the link cannot open.
      systems: offeredOn.map(({ id, name }) => ({ id, name })),
      unusableOn: offeredOn
        .filter((system) => expandCustomLinkUrl(link.url, system) === null)
        .map(({ id, name }) => ({ id, name })),
    };
  });
}

export function getCustomLink(id: number): CustomLink | null {
  return getDb().select().from(customLinks).where(eq(customLinks.id, id)).get() ?? null;
}

export function createCustomLink(input: {
  name?: unknown;
  url?: unknown;
  description?: unknown;
  isDefault?: unknown;
}): CustomLink {
  const link = validateCustomLink(input);
  const db = getDb();
  // A new link goes last.
  const last = db
    .select({ sortOrder: sql<number | null>`max(${customLinks.sortOrder})` })
    .from(customLinks)
    .get();
  return db
    .insert(customLinks)
    .values({ ...link, isDefault: input.isDefault === true, sortOrder: (last?.sortOrder ?? -1) + 1 })
    .returning()
    .get();
}

/** Changes the fields given; the others keep their values. */
export function updateCustomLink(
  id: number,
  input: { name?: unknown; url?: unknown; description?: unknown; isDefault?: unknown },
): CustomLink {
  const existing = getCustomLink(id);
  if (!existing) throw new CustomLinkNotFoundError();
  const link = validateCustomLink({
    name: input.name === undefined ? existing.name : input.name,
    url: input.url === undefined ? existing.url : input.url,
    description: input.description === undefined ? existing.description : input.description,
  });
  return getDb()
    .update(customLinks)
    .set({
      ...link,
      isDefault: typeof input.isDefault === "boolean" ? input.isDefault : existing.isDefault,
      updatedAt: now(),
    })
    .where(eq(customLinks.id, id))
    .returning()
    .get();
}

export class CustomLinkOrderError extends Error {
  constructor() {
    super("linkIds must include every custom link exactly once");
    this.name = "CustomLinkOrderError";
  }
}

/** Puts the links in the order given, which must name each of them once. */
export function reorderCustomLinks(linkIds: number[]): void {
  const existing = listAllLinks().map((link) => link.id);
  const incoming = new Set(linkIds);
  if (
    incoming.size !== linkIds.length ||
    linkIds.length !== existing.length ||
    existing.some((id) => !incoming.has(id))
  ) {
    throw new CustomLinkOrderError();
  }
  getDb().transaction((tx) => {
    for (const [index, id] of linkIds.entries()) {
      tx.update(customLinks).set({ sortOrder: index }).where(eq(customLinks.id, id)).run();
    }
  });
}

export function deleteCustomLink(id: number): void {
  const result = getDb().delete(customLinks).where(eq(customLinks.id, id)).run();
  if (result.changes === 0) throw new CustomLinkNotFoundError();
}

function toSystemLinks(
  links: CustomLink[],
  system: SystemLinkTarget,
  choices: Map<number, boolean> | undefined,
  order: Map<number, number> | undefined,
) {
  return inSystemOrder(links, order).flatMap((link): SystemCustomLink[] => {
    if (!offers(link, choices)) return [];
    // A stored link is checked on save; one that no longer fills in is left out.
    const url = expandCustomLinkUrl(link.url, system);
    return url ? [{ id: link.id, name: link.name, description: link.description, url }] : [];
  });
}

/** The links each system offers, filled in with its values. */
export function listSystemsCustomLinks(targets: SystemLinkTarget[]): Map<number, SystemCustomLink[]> {
  const links = listAllLinks();
  const result = new Map<number, SystemCustomLink[]>();
  if (links.length === 0) {
    for (const target of targets) result.set(target.id, []);
    return result;
  }
  const ids = targets.map((target) => target.id);
  const choices = getChoices(ids);
  const orders = getOrders(ids);
  for (const target of targets) {
    result.set(target.id, toSystemLinks(links, target, choices.get(target.id), orders.get(target.id)));
  }
  return result;
}

export function listSystemCustomLinks(target: SystemLinkTarget): SystemCustomLink[] {
  return listSystemsCustomLinks([target]).get(target.id) ?? [];
}

/** Every link, offered or not, in the order the system lists them, and whether that order is its own. */
export function getSystemCustomLinkOrder(systemId: number): { linkIds: number[]; ownOrder: boolean } {
  const order = getOrders([systemId]).get(systemId);
  return {
    linkIds: inSystemOrder(listAllLinks(), order).map((link) => link.id),
    ownOrder: order !== undefined,
  };
}

export class CustomLinkOrderListError extends Error {
  constructor() {
    super("order must not name a custom link twice");
    this.name = "CustomLinkOrderListError";
  }
}

/** Checks choices without storing them. Returns the reason they are invalid, or null. */
export function getSystemCustomLinksError(linkIds: number[], order?: number[] | null): string | null {
  const known = new Set(listAllLinks().map((link) => link.id));
  if ([...linkIds, ...(order ?? [])].some((id) => !known.has(id))) return new CustomLinkNotFoundError().message;
  if (order && new Set(order).size !== order.length) return new CustomLinkOrderListError().message;
  return null;
}

/**
 * Sets which of the other links a system offers. Links on all systems are always
 * offered and cannot be chosen here, so their rows stay as they are: a choice made
 * before a link was put on all systems comes back when it is taken off again.
 *
 * `order` gives the system its own order of the links, which may leave some out;
 * null makes it follow the links' order again, and leaving it out keeps the one it has.
 */
export function setSystemCustomLinks(systemId: number, linkIds: number[], order?: number[] | null): void {
  const links = listAllLinks();
  const known = new Set(links.map((link) => link.id));
  const wanted = new Set(linkIds);
  for (const id of [...wanted, ...(order ?? [])]) {
    if (!known.has(id)) throw new CustomLinkNotFoundError();
  }
  if (order && new Set(order).size !== order.length) throw new CustomLinkOrderListError();
  const choosable = links.filter((link) => !link.isDefault);
  getDb().transaction((tx) => {
    if (choosable.length > 0) {
      tx.delete(systemCustomLinks)
        .where(and(
          eq(systemCustomLinks.systemId, systemId),
          inArray(systemCustomLinks.linkId, choosable.map((link) => link.id)),
        ))
        .run();
      const rows = choosable
        .filter((link) => wanted.has(link.id))
        .map((link) => ({ systemId, linkId: link.id, enabled: true }));
      if (rows.length > 0) tx.insert(systemCustomLinks).values(rows).run();
    }
    if (order !== undefined) {
      tx.delete(systemCustomLinkOrder).where(eq(systemCustomLinkOrder.systemId, systemId)).run();
      if (order && order.length > 0) {
        tx.insert(systemCustomLinkOrder)
          .values(order.map((linkId, sortOrder) => ({ systemId, linkId, sortOrder })))
          .run();
      }
    }
  });
}

/** Gives a duplicated system the same link choices and order as its source. */
export function copySystemCustomLinks(
  tx: Pick<ReturnType<typeof getDb>, "run">,
  fromSystemId: number,
  toSystemId: number,
): void {
  tx.run(sql`
    INSERT INTO system_custom_links (system_id, link_id, enabled)
    SELECT ${toSystemId}, link_id, enabled FROM system_custom_links WHERE system_id = ${fromSystemId}
  `);
  tx.run(sql`
    INSERT INTO system_custom_link_order (system_id, link_id, sort_order)
    SELECT ${toSystemId}, link_id, sort_order FROM system_custom_link_order WHERE system_id = ${fromSystemId}
  `);
}
