import {
  MAX_SYSTEM_LINK_LABEL_LENGTH,
  MAX_SYSTEM_LINK_URL_LENGTH,
  MAX_SYSTEM_LINKS,
  readSystemLinksDraft,
  SYSTEM_LINK_PLACEHOLDERS,
  SystemLinksValidationError,
  validateSystemLinks,
  type SystemLink,
} from "../../shared/system-links";
import { useI18n } from "../lib/i18n";

const secondaryButtonClass =
  "px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50";

function rowError(link: SystemLink): string | null {
  if (!link.label.trim() && !link.url.trim()) return null;
  try {
    validateSystemLinks([link]);
    return null;
  } catch (error) {
    if (error instanceof SystemLinksValidationError) {
      return error.message.replace(/^Custom link 1:? ?/, "");
    }
    throw error;
  }
}

/**
 * Edits the custom links shown in every system's actions menu. The draft is the
 * setting's JSON, so it saves with the other settings of its tab.
 */
export function SystemLinksSettings({
  value,
  onChange,
  disabled,
  inputClass,
  labelClass,
}: {
  value: string | undefined;
  onChange: (value: string) => void;
  disabled?: boolean;
  inputClass: string;
  labelClass: string;
}) {
  const { t } = useI18n();
  const links = readSystemLinksDraft(value);
  const update = (next: SystemLink[]) => onChange(JSON.stringify(next));
  const setField = (index: number, field: keyof SystemLink, fieldValue: string) =>
    update(links.map((link, i) => (i === index ? { ...link, [field]: fieldValue } : link)));
  const move = (index: number, offset: number) => {
    const next = [...links];
    const [item] = next.splice(index, 1);
    next.splice(index + offset, 0, item);
    update(next);
  };

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 dark:text-slate-400">
        {t("pages.settings.customSystemLinksPlaceholders")}{" "}
        {SYSTEM_LINK_PLACEHOLDERS.map((name, index) => (
          <span key={name}>
            {index > 0 && ", "}
            <code className="px-1 rounded bg-slate-100 dark:bg-slate-700">{`{${name}}`}</code>
          </span>
        ))}
      </p>
      {links.length === 0 && (
        <p className="text-sm text-slate-500 dark:text-slate-400">
          {t("pages.settings.customSystemLinksEmpty")}
        </p>
      )}
      {links.map((link, index) => {
        const error = rowError(link);
        return (
          <div key={index} data-testid="settings-system-link-row">
            <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] gap-3 items-end">
              <div>
                <label className={labelClass} htmlFor={`system-link-label-${index}`}>
                  {t("pages.settings.customSystemLinkLabel")}
                </label>
                <input
                  id={`system-link-label-${index}`}
                  type="text"
                  value={link.label}
                  maxLength={MAX_SYSTEM_LINK_LABEL_LENGTH}
                  placeholder="LibreNMS"
                  disabled={disabled}
                  onChange={(e) => setField(index, "label", e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass} htmlFor={`system-link-url-${index}`}>
                  {t("pages.settings.customSystemLinkUrl")}
                </label>
                <input
                  id={`system-link-url-${index}`}
                  type="text"
                  value={link.url}
                  maxLength={MAX_SYSTEM_LINK_URL_LENGTH}
                  placeholder="https://librenms.example.com/device/{hostname}"
                  disabled={disabled}
                  onChange={(e) => setField(index, "url", e.target.value)}
                  className={`${inputClass} font-mono`}
                  aria-invalid={error ? true : undefined}
                />
              </div>
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => move(index, -1)}
                  disabled={disabled || index === 0}
                  className={secondaryButtonClass}
                  title={t("pages.settings.customSystemLinkMoveUp")}
                  aria-label={t("pages.settings.customSystemLinkMoveUp")}
                >
                  ↑
                </button>
                <button
                  type="button"
                  onClick={() => move(index, 1)}
                  disabled={disabled || index === links.length - 1}
                  className={secondaryButtonClass}
                  title={t("pages.settings.customSystemLinkMoveDown")}
                  aria-label={t("pages.settings.customSystemLinkMoveDown")}
                >
                  ↓
                </button>
                <button
                  type="button"
                  onClick={() => update(links.filter((_, i) => i !== index))}
                  disabled={disabled}
                  className={`${secondaryButtonClass} text-red-600 dark:text-red-400`}
                  title={t("pages.settings.customSystemLinkRemove")}
                  aria-label={t("pages.settings.customSystemLinkRemove")}
                >
                  ✕
                </button>
              </div>
            </div>
            {error && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{error}</p>}
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => update([...links, { label: "", url: "" }])}
        disabled={disabled || links.length >= MAX_SYSTEM_LINKS}
        className={secondaryButtonClass}
      >
        {t("pages.settings.customSystemLinkAdd")}
      </button>
    </div>
  );
}
