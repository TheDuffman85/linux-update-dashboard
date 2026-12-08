import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch } from "./client";
import type { useI18n } from "./i18n";
import { useSettings } from "./settings";
import {
  CustomLinkValidationError,
  type CustomLinkErrorCode,
  type CustomLinkPlaceholder,
} from "../../shared/custom-links";

type Translate = ReturnType<typeof useI18n>["t"];

/** Whether custom links are turned on in the settings' Features; on unless turned off. */
export function isCustomLinksEnabled(settings: Record<string, string> | undefined): boolean {
  return settings?.custom_links_enabled !== "false";
}

export function useCustomLinksEnabled(): boolean {
  const { data: settings } = useSettings();
  return isCustomLinksEnabled(settings);
}

export interface CustomLink {
  id: number;
  /** Position on the Custom links page and in each system's menu. */
  sortOrder: number;
  name: string;
  url: string;
  description: string | null;
  /** Offered on every system that does not leave it out. */
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  /** The systems the link is assigned to, or all of them when it is starred. */
  systems: Array<{ id: number; name: string }>;
  /** Those of `systems` whose values do not make a valid URL: their menus leave it out. */
  unusableOn: Array<{ id: number; name: string }>;
}

/** A link in a system's menu, with the system's values filled in. */
export interface SystemCustomLink {
  id: number;
  name: string;
  description: string | null;
  url: string;
}

export interface CustomLinkDraft {
  name: string;
  url: string;
  description: string;
}

const ERROR_KEYS: Record<CustomLinkErrorCode, string> = {
  nameRequired: "pages.customLinks.error.nameRequired",
  nameTooLong: "pages.customLinks.error.nameTooLong",
  urlRequired: "pages.customLinks.error.urlRequired",
  urlTooLong: "pages.customLinks.error.urlTooLong",
  schemeRequired: "pages.customLinks.error.schemeRequired",
  schemeNotAllowed: "pages.customLinks.error.schemeNotAllowed",
  unknownPlaceholder: "pages.customLinks.error.unknownPlaceholder",
  invalidUrl: "pages.customLinks.error.invalidUrl",
  descriptionTooLong: "pages.customLinks.error.descriptionTooLong",
};

export const PLACEHOLDER_DESCRIPTION_KEYS: Record<CustomLinkPlaceholder, string> = {
  id: "pages.customLinks.placeholder.id",
  name: "pages.customLinks.placeholder.name",
  hostname: "pages.customLinks.placeholder.hostname",
  port: "pages.customLinks.placeholder.port",
  username: "pages.customLinks.placeholder.username",
};

function isErrorCode(value: unknown): value is CustomLinkErrorCode {
  return typeof value === "string" && value in ERROR_KEYS;
}

function translateCode(
  code: CustomLinkErrorCode,
  values: Record<string, string | number> | undefined,
  t: Translate,
): string {
  // Braces mark interpolations in translations, so the placeholder brings its own.
  if (code === "unknownPlaceholder") {
    return t(ERROR_KEYS[code], { placeholder: `{{${values?.placeholder ?? ""}}}` });
  }
  return t(ERROR_KEYS[code], values);
}

/** A link error in the user's language: a check made here, or the server's answer. */
export function translateCustomLinkError(error: unknown, t: Translate): string {
  if (error instanceof CustomLinkValidationError) return translateCode(error.code, error.values, t);
  if (error instanceof ApiError && isErrorCode(error.details.code)) {
    const values = error.details.values;
    return translateCode(
      error.details.code,
      values && typeof values === "object" ? (values as Record<string, string | number>) : undefined,
      t,
    );
  }
  return error instanceof Error ? error.message : String(error);
}

export const CUSTOM_LINKS_QUERY_KEY = ["custom-links"] as const;

/** All links, for administrators: the Custom links page and choosing a system's links. */
export function useCustomLinks(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: CUSTOM_LINKS_QUERY_KEY,
    enabled: options?.enabled ?? true,
    queryFn: () => apiFetch<{ links: CustomLink[] }>("/custom-links").then((r) => r.links),
  });
}

/** A system's order of every link, and whether it is its own or the Custom links page's. */
export interface SystemCustomLinkOrder {
  linkIds: number[];
  ownOrder: boolean;
}

export function useSystemCustomLinkOrder(systemId: number) {
  return useQuery({
    // Under the links' key, so a link change fetches it again.
    queryKey: [...CUSTOM_LINKS_QUERY_KEY, "system", systemId],
    queryFn: () => apiFetch<SystemCustomLinkOrder>(`/systems/${systemId}/custom-links`),
  });
}

// A link change can change the menus of every system, and the dashboard cards.
async function invalidateLinkMenus(qc: QueryClient) {
  await Promise.all([
    qc.invalidateQueries({ queryKey: CUSTOM_LINKS_QUERY_KEY }),
    qc.invalidateQueries({ queryKey: ["system"] }),
    qc.invalidateQueries({ queryKey: ["dashboard", "systems"] }),
  ]);
}

function linkBody(draft: Partial<CustomLinkDraft> & { isDefault?: boolean }) {
  return JSON.stringify({
    ...draft,
    ...(draft.description !== undefined ? { description: draft.description.trim() || null } : {}),
  });
}

export function useCreateCustomLink() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (draft: CustomLinkDraft) =>
      apiFetch<{ link: CustomLink }>("/custom-links", { method: "POST", body: linkBody(draft) }),
    onSuccess: () => invalidateLinkMenus(qc),
  });
}

export function useUpdateCustomLink() {
  const qc = useQueryClient();
  return useMutation({
    // The star sets isDefault on its own; the editor leaves it as it is.
    mutationFn: ({ id, ...draft }: Partial<CustomLinkDraft> & { id: number; isDefault?: boolean }) =>
      apiFetch<{ link: CustomLink }>(`/custom-links/${id}`, { method: "PUT", body: linkBody(draft) }),
    onSuccess: () => invalidateLinkMenus(qc),
  });
}

/** Saves the order of the links, which sets their order in every system's menu. */
export function useReorderCustomLinks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (linkIds: number[]) =>
      apiFetch("/custom-links/reorder", { method: "PUT", body: JSON.stringify({ linkIds }) }),
    onSuccess: () => invalidateLinkMenus(qc),
  });
}

export function useDeleteCustomLink() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => apiFetch(`/custom-links/${id}`, { method: "DELETE" }),
    onSuccess: () => invalidateLinkMenus(qc),
  });
}

export function useSetSystemCustomLinks() {
  const qc = useQueryClient();
  return useMutation({
    // `order` sets the system's own order, null goes back to the page's, and leaving it out keeps it.
    mutationFn: ({ systemId, linkIds, order }: { systemId: number; linkIds: number[]; order?: number[] | null }) =>
      apiFetch<{ customLinks: SystemCustomLink[] }>(`/systems/${systemId}/custom-links`, {
        method: "PUT",
        body: JSON.stringify(order === undefined ? { linkIds } : { linkIds, order }),
      }),
    onSuccess: () => invalidateLinkMenus(qc),
  });
}
