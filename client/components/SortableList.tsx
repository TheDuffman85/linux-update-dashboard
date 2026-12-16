import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import type { UseMutationResult } from "@tanstack/react-query";
import Sortable from "sortablejs";
import { useToast } from "../context/ToastContext";
import { useStoredFlag } from "../hooks/useStoredFlag";
import { useI18n } from "../lib/i18n";
import { filterBySearch } from "../lib/list-search";
import { Badge } from "./Badge";
import { SearchField } from "./SearchField";
import { ViewToggle } from "./ViewToggle";

interface SortableListProps<T> {
  page: "credentials" | "schedules" | "notifications" | "customLinks";
  items: T[];
  reorder: Pick<UseMutationResult<unknown, Error, number[]>, "mutate" | "isPending">;
  searchFields: (item: T) => (string | null | undefined)[];
  typeLabel?: (item: T) => string;
  subtitle?: (item: T) => ReactNode;
  details: {
    label: string;
    listClassName?: string;
    render: (item: T) => ReactNode;
    /** Shown on cards, where there is room for more than one line. */
    renderGrid?: (item: T) => ReactNode;
  }[];
  onToggleEnabled?: (item: T) => void;
  actions: (item: T) => ReactNode;
}

export function SortableList<T extends { id: number; name: string; enabled?: boolean }>({
  page, items, reorder, searchFields, typeLabel, subtitle, details, onToggleEnabled, actions,
}: SortableListProps<T>) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [gridView, setGridView] = useStoredFlag(`ludash.${page}.grid-view`);
  const [search, setSearch] = useState("");
  const [ordered, setOrdered] = useState(items);
  const filtered = filterBySearch(ordered, search, searchFields);
  const canReorder = !search.trim() && !reorder.isPending && ordered.length > 1;
  const tableRef = useRef<HTMLTableSectionElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const { mutate } = reorder;

  useEffect(() => setOrdered(items), [items]);

  useEffect(() => {
    const container = gridView ? gridRef.current : tableRef.current;
    if (!container || !canReorder) return;

    const sortable = new Sortable(container, {
      animation: 150,
      handle: ".drag-handle",
      ghostClass: "sortable-ghost",
      chosenClass: "sortable-chosen",
      onEnd({ oldIndex, newIndex }) {
        if (oldIndex === undefined || newIndex === undefined || oldIndex === newIndex) return;
        const next = [...ordered];
        const [moved] = next.splice(oldIndex, 1);
        next.splice(newIndex, 0, moved);
        setOrdered(next);
        mutate(next.map((item) => item.id), {
          onError: (error) => {
            setOrdered(ordered);
            addToast(error.message, "danger");
          },
        });
      },
    });
    return () => sortable.destroy();
  }, [gridView, canReorder, ordered, mutate, addToast]);

  const name = (item: T) => (
    <div className="flex items-start gap-2 min-w-0">
      <span
        className={`drag-handle shrink-0 rounded-md p-1 text-slate-400 transition-colors ${canReorder
          ? "cursor-grab hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700"
          : "cursor-not-allowed opacity-40"}`}
        aria-disabled={!canReorder}
        title={canReorder ? t(`pages.${page}.dragToReorder`) : undefined}
        aria-label={t(`pages.${page}.dragToReorderName`, { name: item.name })}
      >
        <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 6h.01M8 12h.01M8 18h.01M16 6h.01M16 12h.01M16 18h.01" />
        </svg>
      </span>
      <div className="min-w-0">
        {gridView ? (
          <>
            <h2 className="font-semibold">{item.name}</h2>
            {typeLabel && <div className="mt-1"><Badge>{typeLabel(item)}</Badge></div>}
          </>
        ) : (
          <div className="truncate font-medium">{item.name}</div>
        )}
        {subtitle && (
          <div className={`text-xs text-slate-500 dark:text-slate-400 ${gridView ? "mt-1" : "max-w-md truncate"}`}>
            {subtitle(item)}
          </div>
        )}
      </div>
    </div>
  );

  const enabledSwitch = (item: T) => (
    <button
      type="button"
      role="switch"
      aria-checked={item.enabled}
      aria-label={`${t(`pages.${page}.enabled`)} · ${item.name}`}
      onClick={() => onToggleEnabled?.(item)}
      className="inline-flex items-center gap-2 text-xs font-medium"
    >
      <span className={`relative w-9 h-5 rounded-full transition-colors ${item.enabled ? "bg-blue-500" : "bg-slate-300 dark:bg-slate-600"}`}>
        <span className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-white transition-transform ${item.enabled ? "translate-x-4" : ""}`} />
      </span>
      {gridView && t(item.enabled ? `pages.${page}.enabled` : "common.disabled")}
    </button>
  );

  const typeClass = page === "credentials" ? "hidden sm:table-cell" : "";
  return (
    <>
      <div className="mb-4 flex items-center justify-between gap-2">
        <SearchField value={search} onChange={setSearch} label={t(`pages.${page}.search`)} clearLabel={t(`pages.${page}.clearSearch`)} />
        <ViewToggle gridView={gridView} onChange={setGridView} />
      </div>
      {filtered.length === 0 ? (
        <div className="rounded-xl border border-border bg-surface px-4 py-8 text-center text-sm text-slate-500 dark:text-slate-400">
          {t(`pages.${page}.noMatches`)}
        </div>
      ) : gridView ? (
        <div ref={gridRef} className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,21rem),1fr))] gap-4 text-sm">
          {filtered.map((item) => (
            <article key={item.id} className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-surface p-4 [overflow-wrap:anywhere]">
              {name(item)}
              <dl className="grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-4 gap-y-2">
                {details.map((field) => (
                  <Fragment key={field.label}>
                    <dt className="text-slate-500 dark:text-slate-400 [overflow-wrap:normal]">{field.label}</dt>
                    <dd className="min-w-0">{(field.renderGrid ?? field.render)(item)}</dd>
                  </Fragment>
                ))}
              </dl>
              <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-border pt-3">
                {onToggleEnabled && enabledSwitch(item)}
                <div className="ms-auto flex items-center gap-1">{actions(item)}</div>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-border bg-surface overflow-x-auto overflow-y-hidden">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="border-b border-border text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wide">
                <th className="px-4 py-3 text-start">{t(`pages.${page}.name`)}</th>
                {typeLabel && <th className={`px-4 py-3 text-start ${typeClass}`}>{t(`pages.${page}.type`)}</th>}
                {details.map((field) => (
                  <th key={field.label} className={`px-4 py-3 text-start ${field.listClassName ?? ""}`}>{field.label}</th>
                ))}
                {onToggleEnabled && <th className="px-4 py-3 text-start">{t(`pages.${page}.enabled`)}</th>}
                <th className="px-4 py-3 text-end">{t(`pages.${page}.actions`)}</th>
              </tr>
            </thead>
            <tbody ref={tableRef}>
              {filtered.map((item) => (
                <tr key={item.id} className="border-b border-border last:border-0 hover:bg-surface-hover transition-colors">
                  <td className="px-4 py-3">{name(item)}</td>
                  {typeLabel && <td className={`px-4 py-3 text-slate-500 dark:text-slate-400 ${typeClass}`}>{typeLabel(item)}</td>}
                  {details.map((field) => {
                    const value = field.render(item);
                    return (
                      <td key={field.label} className={`px-4 py-3 text-slate-500 dark:text-slate-400 ${field.listClassName ?? ""}`}>
                        {typeof value === "string" ? <span className="block max-w-md truncate" title={value}>{value}</span> : value}
                      </td>
                    );
                  })}
                  {onToggleEnabled && <td className="px-4 py-3">{enabledSwitch(item)}</td>}
                  <td className="px-4 py-3"><div className="flex items-center justify-end gap-1">{actions(item)}</div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
