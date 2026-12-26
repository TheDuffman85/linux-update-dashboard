import { useI18n } from "../lib/i18n";
import { useVisibleSystems } from "../lib/systems";

/** Chooses systems; null for all of them, also the ones added later. */
export function SystemScopeField({
  value,
  onChange,
}: {
  value: number[] | null;
  onChange: (value: number[] | null) => void;
}) {
  const { t } = useI18n();
  const { data: systems } = useVisibleSystems();

  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={value === null} onChange={(e) => onChange(e.target.checked ? null : [])} />
        <span className="text-sm font-medium">{t("pages.notifications.allSystems")}</span>
      </label>
      {value !== null && (
        <div className="max-h-60 overflow-y-auto rounded-lg border border-border p-2 space-y-1">
          {(systems ?? []).map((system) => (
            <label
              key={system.id}
              className="flex items-center gap-2 px-2 py-1 rounded hover:bg-slate-50 dark:hover:bg-slate-700/50"
            >
              <input
                type="checkbox"
                checked={value.includes(system.id)}
                onChange={(e) =>
                  onChange(e.target.checked ? [...value, system.id] : value.filter((id) => id !== system.id))
                }
              />
              <span className="text-sm">{system.name}</span>
              <span className="text-xs text-slate-400">{system.hostname}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
