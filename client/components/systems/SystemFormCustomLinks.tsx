import { useEffect, useRef } from "react";
import Sortable from "sortablejs";
import { Badge } from "../Badge";
import { Switch } from "../Switch";
import type { CustomLinksDraft } from "../../hooks/useCustomLinksDraft";
import { useI18n } from "../../lib/i18n";
import { translateCustomLinkError } from "../../lib/custom-links";

/**
 * The custom links tab of the form for adding or editing a system: turns on the links the
 * system offers, and orders them for it. Links on all systems stay on. Looks like the
 * lists of the pages, see SortableList.
 */
export function SystemFormCustomLinks({ draft }: { draft: CustomLinksDraft }) {
  const { t } = useI18n();
  const listRef = useRef<HTMLTableSectionElement>(null);
  const canReorder = draft.links.length > 1;
  const latestDraft = useRef(draft);
  latestDraft.current = draft;

  useEffect(() => {
    const list = listRef.current;
    if (!list || !canReorder) return;
    const sortable = new Sortable(list, {
      animation: 150,
      handle: ".drag-handle",
      ghostClass: "sortable-ghost",
      chosenClass: "sortable-chosen",
      onEnd: (evt) => {
        if (evt.oldIndex === undefined || evt.newIndex === undefined || evt.oldIndex === evt.newIndex) return;
        latestDraft.current.move(evt.oldIndex, evt.newIndex);
      },
    });
    return () => sortable.destroy();
  }, [canReorder, draft.links.length, draft.isLoading]);

  if (draft.isLoading) {
    return (
      <div className="flex justify-center py-8">
        <span className="spinner !w-5 !h-5 text-blue-500" />
      </div>
    );
  }
  if (draft.error) {
    return <p className="text-sm text-red-600 dark:text-red-400">{translateCustomLinkError(draft.error, t)}</p>;
  }
  if (draft.links.length === 0) {
    return <p className="text-sm text-slate-500 dark:text-slate-400">{t("components.customLinksMenu.noLinksYet")}</p>;
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600 dark:text-slate-300">
        {t("components.customLinksMenu.chooseLinksDescription")}
        {draft.links.length > 1 && <> {t("components.customLinksMenu.reorderHint")}</>}
      </p>
      {draft.ownOrder && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-slate-900/50 px-3 py-2 text-xs text-slate-600 dark:text-slate-300">
          <span>{t("components.customLinksMenu.ownOrder")}</span>
          <button
            type="button"
            onClick={draft.followDefaultOrder}
            title={t("components.customLinksMenu.useDefaultOrderHint")}
            className="px-2 py-1 rounded-md border border-border hover:bg-white dark:hover:bg-slate-700 transition-colors"
          >
            {t("components.customLinksMenu.useDefaultOrder")}
          </button>
        </div>
      )}
      <div className="rounded-xl border border-border bg-surface overflow-x-auto overflow-y-hidden">
        <table className="min-w-full text-sm">
          <tbody ref={listRef}>
            {draft.links.map((link) => {
              // A link on all systems cannot be left out of one.
              const enabled = link.isDefault || draft.chosen.has(link.id);
              return (
                <tr
                  key={link.id}
                  // Says why the link cannot be turned off, on hovering anywhere on the row.
                  title={link.isDefault ? t("components.customLinksMenu.onAllSystemsHint") : undefined}
                  className="border-b border-border last:border-0 hover:bg-surface-hover transition-colors"
                >
                  <td className="px-4 py-3">
                    <div className="flex min-w-0 items-start gap-2">
                      <span
                        className={`drag-handle shrink-0 rounded-md p-1 text-slate-400 transition-colors ${
                          canReorder
                            ? "cursor-grab hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700"
                            : "cursor-not-allowed opacity-40"
                        }`}
                        aria-disabled={!canReorder}
                        aria-label={t("components.customLinksMenu.dragToReorderName", { name: link.name })}
                      >
                        <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 6h.01M8 12h.01M8 18h.01M16 6h.01M16 12h.01M16 18h.01" />
                        </svg>
                      </span>
                      <div className="min-w-0 pt-0.5">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="font-medium [overflow-wrap:anywhere]">{link.name}</span>
                          {link.isDefault && (
                            <Badge variant="info" small>{t("components.customLinksMenu.onAllSystems")}</Badge>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 break-all sm:hidden">{link.url}</div>
                      </div>
                    </div>
                  </td>
                  <td className="hidden px-4 py-3 text-slate-500 dark:text-slate-400 break-all sm:table-cell">{link.url}</td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end">
                      <Switch
                        checked={enabled}
                        onChange={() => draft.toggle(link.id, !enabled)}
                        disabled={link.isDefault}
                        label={`${t("common.enabled")} · ${link.name}`}
                      />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
