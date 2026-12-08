import { asc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../db";
import { customLinks, systemCustomLinks, systems } from "../db/schema";
import {
  expandCustomLinkUrl,
  validateCustomLink,
  type CustomLinkValues,
} from "../../shared/custom-links";

export interface CustomLink {
  id: number;
  name: string;
  url: string;
  description: string | null;
  /** Offered on every system that does not leave it out. */
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A link as the Custom links page lists it, with the systems that offer it. */
export interface CustomLinkSummary extends CustomLink {
  systems: Array<{ id: number; name: string }>;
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
    .orderBy(asc(sql`${customLinks.name} COLLATE NOCASE`), asc(customLinks.id))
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

function offers(link: CustomLink, choices: Map<number, boolean> | undefined): boolean {
  return choices?.get(link.id) ?? link.isDefault;
}

export function listCustomLinks(): CustomLinkSummary[] {
  const links = listAllLinks();
  const allSystems = getDb()
    .select({ id: systems.id, name: systems.name })
    .from(systems)
    .orderBy(asc(sql`${systems.name} COLLATE NOCASE`), asc(systems.id))
    .all();
  const choices = getChoices(allSystems.map((system) => system.id));
  return links.map((link) => ({
    ...link,
    systems: allSystems.filter((system) => offers(link, choices.get(system.id))),
  }));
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
  return getDb()
    .insert(customLinks)
    .values({ ...link, isDefault: input.isDefault === true })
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

export function deleteCustomLink(id: number): void {
  const result = getDb().delete(customLinks).where(eq(customLinks.id, id)).run();
  if (result.changes === 0) throw new CustomLinkNotFoundError();
}

function toSystemLinks(links: CustomLink[], system: SystemLinkTarget, choices: Map<number, boolean> | undefined) {
  return links.flatMap((link): SystemCustomLink[] => {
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
  const choices = getChoices(targets.map((target) => target.id));
  for (const target of targets) {
    result.set(target.id, toSystemLinks(links, target, choices.get(target.id)));
  }
  return result;
}

export function listSystemCustomLinks(target: SystemLinkTarget): SystemCustomLink[] {
  return listSystemsCustomLinks([target]).get(target.id) ?? [];
}

/**
 * Sets which links a system offers. A link whose choice matches its default gets
 * no row of its own, so the system keeps following the default when it changes.
 */
export function setSystemCustomLinks(systemId: number, linkIds: number[]): void {
  const links = listAllLinks();
  const known = new Set(links.map((link) => link.id));
  const wanted = new Set(linkIds);
  for (const id of wanted) {
    if (!known.has(id)) throw new CustomLinkNotFoundError();
  }
  getDb().transaction((tx) => {
    tx.delete(systemCustomLinks).where(eq(systemCustomLinks.systemId, systemId)).run();
    const rows = links
      .filter((link) => wanted.has(link.id) !== link.isDefault)
      .map((link) => ({ systemId, linkId: link.id, enabled: wanted.has(link.id) }));
    if (rows.length > 0) tx.insert(systemCustomLinks).values(rows).run();
  });
}

/** Gives a duplicated system the same link choices as its source. */
export function copySystemCustomLinks(
  tx: Pick<ReturnType<typeof getDb>, "run">,
  fromSystemId: number,
  toSystemId: number,
): void {
  tx.run(sql`
    INSERT INTO system_custom_links (system_id, link_id, enabled)
    SELECT ${toSystemId}, link_id, enabled FROM system_custom_links WHERE system_id = ${fromSystemId}
  `);
}
