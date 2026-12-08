import { useState } from "react";
import { Link } from "react-router";
import { useToast } from "../../context/ToastContext";
import { useI18n } from "../../lib/i18n";
import {
  translateCustomLinkError,
  useCustomLinks,
  useSetSystemCustomLinks,
  type CustomLink,
} from "../../lib/custom-links";

function offersLink(link: CustomLink, systemId: number): boolean {
  return link.systems.some((system) => system.id === systemId);
}

/** Ticks the custom links one system offers; starred links start ticked. */
export function SystemCustomLinksChooser({ systemId, onDone }: { systemId: number; onDone: () => void }) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { data: links, isLoading, error } = useCustomLinks();
  const setSystemLinks = useSetSystemCustomLinks();
  const [selected, setSelected] = useState<Set<number> | null>(null);
  const chosen = selected ?? new Set((links ?? []).filter((link) => offersLink(link, systemId)).map((link) => link.id));

  const toggle = (id: number, checked: boolean) => {
    const next = new Set(chosen);
    if (checked) next.add(id);
    else next.delete(id);
    setSelected(next);
  };

  const save = () => {
    setSystemLinks.mutate(
      { systemId, linkIds: [...chosen] },
      {
        onSuccess: () => {
          addToast(t("components.customLinksMenu.linksSaved"), "success");
          onDone();
        },
        onError: (err) => addToast(translateCustomLinkError(err, t), "danger"),
      },
    );
  };

  if (isLoading) {
    return (
      <div className="flex justify-center py-8">
        <span className="spinner !w-5 !h-5 text-blue-500" />
      </div>
    );
  }
  if (error) {
    return <p className="text-sm text-red-600 dark:text-red-400">{translateCustomLinkError(error, t)}</p>;
  }

  return (
    <div className="space-y-4">
      {!links || links.length === 0 ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">{t("components.customLinksMenu.noLinksYet")}</p>
      ) : (
        <>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {t("components.customLinksMenu.chooseLinksDescription")}
          </p>
          <div className="space-y-2 max-h-[50vh] overflow-y-auto">
            {links.map((link) => (
              <label
                key={link.id}
                className="flex items-start gap-3 rounded-lg border border-border px-3 py-2 text-sm cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-700/50"
              >
                <input
                  type="checkbox"
                  checked={chosen.has(link.id)}
                  onChange={(event) => toggle(link.id, event.target.checked)}
                  disabled={setSystemLinks.isPending}
                  className="rounded mt-0.5"
                />
                <span className="min-w-0">
                  <span className="block font-medium text-slate-800 dark:text-slate-100 break-words">{link.name}</span>
                  <span className="block text-xs font-mono text-slate-500 dark:text-slate-400 break-all">{link.url}</span>
                  {link.isDefault && (
                    <span className="block text-xs text-slate-400 mt-0.5">
                      {t("components.customLinksMenu.onAllSystems")}
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
        </>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link to="/custom-links" onClick={onDone} className="text-sm text-blue-600 hover:underline dark:text-blue-400">
          {t("components.customLinksMenu.manageCustomLinks")}
        </Link>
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
