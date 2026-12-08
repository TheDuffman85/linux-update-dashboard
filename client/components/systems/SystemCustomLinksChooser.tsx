import { useEffect, useRef, useState } from "react";
import Sortable from "sortablejs";
import { useToast } from "../../context/ToastContext";
import { Badge } from "../Badge";
import { useI18n } from "../../lib/i18n";
import {
  translateCustomLinkError,
  useCustomLinks,
  useSetSystemCustomLinks,
  useSystemCustomLinkOrder,
  type CustomLink,
} from "../../lib/custom-links";

function offersLink(link: CustomLink, systemId: number): boolean {
  return link.systems.some((system) => system.id === systemId);
}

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

/**
 * Ticks the custom links one system offers, and orders them for it. Links on all
 * systems stay ticked. Until the links are dragged, the system follows the order
 * of the Custom links page.
 */
export function SystemCustomLinksChooser({ systemId, onDone }: { systemId: number; onDone: () => void }) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { data: links, isLoading, error } = useCustomLinks();
  const systemOrder = useSystemCustomLinkOrder(systemId);
  const setSystemLinks = useSetSystemCustomLinks();
  const [selected, setSelected] = useState<Set<number> | null>(null);
  // An order dragged here (own) or taken back to the page's (not own), saved with the choices.
  const [changedOrder, setChangedOrder] = useState<{ ids: number[]; own: boolean } | null>(null);
  const chosen = selected ?? new Set((links ?? []).filter((link) => offersLink(link, systemId)).map((link) => link.id));
  const orderedLinks = inOrder(
    links ?? [],
    changedOrder?.ids ?? systemOrder.data?.linkIds ?? [],
  );
  const ownOrder = changedOrder?.own ?? systemOrder.data?.ownOrder ?? false;
  const orderedIdsRef = useRef<number[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const sortableRef = useRef<Sortable | null>(null);
  const canReorder = orderedLinks.length > 1 && !setSystemLinks.isPending;

  useEffect(() => {
    orderedIdsRef.current = orderedLinks.map((link) => link.id);
  });

  useEffect(() => {
    const list = listRef.current;
    if (!list || orderedLinks.length <= 1) {
      sortableRef.current?.destroy();
      sortableRef.current = null;
      return;
    }
    sortableRef.current?.destroy();
    sortableRef.current = new Sortable(list, {
      animation: 150,
      handle: ".drag-handle",
      ghostClass: "sortable-ghost",
      chosenClass: "sortable-chosen",
      onEnd: (evt) => {
        if (evt.oldIndex === undefined || evt.newIndex === undefined || evt.oldIndex === evt.newIndex) return;
        setChangedOrder({ ids: moveId(orderedIdsRef.current, evt.oldIndex, evt.newIndex), own: true });
      },
    });
    return () => {
      sortableRef.current?.destroy();
      sortableRef.current = null;
    };
  }, [orderedLinks.length, systemOrder.isLoading]);

  useEffect(() => {
    sortableRef.current?.option("disabled", !canReorder);
  }, [canReorder]);

  const toggle = (id: number, checked: boolean) => {
    const next = new Set(chosen);
    if (checked) next.add(id);
    else next.delete(id);
    setSelected(next);
  };

  const followDefaultOrder = () => {
    setChangedOrder({ ids: (links ?? []).map((link) => link.id), own: false });
  };

  const save = () => {
    setSystemLinks.mutate(
      {
        systemId,
        linkIds: [...chosen],
        // Sent only when changed here, so the system keeps the order it has otherwise.
        ...(changedOrder ? { order: changedOrder.own ? changedOrder.ids : null } : {}),
      },
      {
        onSuccess: () => {
          addToast(t("components.customLinksMenu.linksSaved"), "success");
          onDone();
        },
        onError: (err) => addToast(translateCustomLinkError(err, t), "danger"),
      },
    );
  };

  if (isLoading || systemOrder.isLoading) {
    return (
      <div className="flex justify-center py-8">
        <span className="spinner !w-5 !h-5 text-blue-500" />
      </div>
    );
  }
  const loadError = error ?? systemOrder.error;
  if (loadError) {
    return <p className="text-sm text-red-600 dark:text-red-400">{translateCustomLinkError(loadError, t)}</p>;
  }

  return (
    <div className="space-y-4">
      {!links || links.length === 0 ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">{t("components.customLinksMenu.noLinksYet")}</p>
      ) : (
        <>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {t("components.customLinksMenu.chooseLinksDescription")}
            {links.length > 1 && <> {t("components.customLinksMenu.reorderHint")}</>}
          </p>
          {ownOrder && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-slate-900/50 px-3 py-2 text-xs text-slate-600 dark:text-slate-300">
              <span>{t("components.customLinksMenu.ownOrder")}</span>
              <button
                type="button"
                onClick={followDefaultOrder}
                disabled={setSystemLinks.isPending}
                title={t("components.customLinksMenu.useDefaultOrderHint")}
                className="px-2 py-1 rounded-md border border-border hover:bg-white dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
              >
                {t("components.customLinksMenu.useDefaultOrder")}
              </button>
            </div>
          )}
          <div ref={listRef} className="space-y-2 max-h-[50vh] overflow-y-auto">
            {orderedLinks.map((link) => (
              <div
                key={link.id}
                // Says why the box cannot be cleared, on hovering anywhere on the row.
                title={link.isDefault ? t("components.customLinksMenu.onAllSystemsHint") : undefined}
                className={`flex items-start gap-1 rounded-lg border border-border bg-white dark:bg-slate-800 py-2 pl-1 pr-3 text-sm ${
                  link.isDefault ? "" : "hover:bg-slate-50 dark:hover:bg-slate-700/50"
                }`}
              >
                <span
                  className={`drag-handle shrink-0 rounded-md p-1 text-slate-400 transition-colors ${
                    canReorder
                      ? "cursor-grab hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700"
                      : "cursor-not-allowed opacity-40"
                  }`}
                  aria-disabled={!canReorder}
                  aria-label={t("components.customLinksMenu.dragToReorderName", { name: link.name })}
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 6h.01M8 12h.01M8 18h.01M16 6h.01M16 12h.01M16 18h.01" />
                  </svg>
                </span>
                <label className={`flex min-w-0 flex-1 items-start gap-3 pt-0.5 ${link.isDefault ? "" : "cursor-pointer"}`}>
                  <input
                    type="checkbox"
                    // A link on all systems cannot be left out of one.
                    checked={link.isDefault || chosen.has(link.id)}
                    onChange={(event) => toggle(link.id, event.target.checked)}
                    disabled={link.isDefault || setSystemLinks.isPending}
                    className="rounded mt-0.5"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-800 dark:text-slate-100 break-words">{link.name}</span>
                      {link.isDefault && (
                        <Badge variant="info" small>{t("components.customLinksMenu.onAllSystems")}</Badge>
                      )}
                    </span>
                    <span className="block text-xs font-mono text-slate-500 dark:text-slate-400 break-all">{link.url}</span>
                  </span>
                </label>
              </div>
            ))}
          </div>
        </>
      )}
      <div className="flex justify-end">
        <div className="flex gap-3">
          <button
            type="button"
            onClick={onDone}
            disabled={setSystemLinks.isPending}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
          >
            {t("common.cancel")}
          </button>
          {links && links.length > 0 && (
            <button
              type="button"
              onClick={save}
              disabled={setSystemLinks.isPending}
              className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
            >
              {setSystemLinks.isPending ? t("components.customLinksMenu.saving") : t("common.save")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
