import { useRef, useState, type FormEvent } from "react";
import { Layout } from "../components/Layout";
import { Modal } from "../components/Modal";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Badge } from "../components/Badge";
import { SortableList } from "../components/SortableList";
import { useToast } from "../context/ToastContext";
import { useI18n } from "../lib/i18n";
import {
  PLACEHOLDER_DESCRIPTION_KEYS,
  translateCustomLinkError,
  useCreateCustomLink,
  useCustomLinks,
  useDeleteCustomLink,
  useReorderCustomLinks,
  useUpdateCustomLink,
  type CustomLink,
  type CustomLinkDraft,
} from "../lib/custom-links";
import {
  CUSTOM_LINK_PLACEHOLDERS,
  MAX_CUSTOM_LINK_DESCRIPTION_LENGTH,
  MAX_CUSTOM_LINK_NAME_LENGTH,
  MAX_CUSTOM_LINK_URL_LENGTH,
  expandCustomLinkUrl,
  getCustomLinkError,
  type CustomLinkErrorCode,
} from "../../shared/custom-links";

const inputClass =
  "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
const labelClass = "block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1";
const STAR_ICON =
  "M11.48 3.5a.6.6 0 011.04 0l2.28 4.62a.6.6 0 00.45.33l5.1.74a.6.6 0 01.33 1.02l-3.69 3.6a.6.6 0 00-.17.53l.87 5.08a.6.6 0 01-.87.63l-4.56-2.4a.6.6 0 00-.56 0l-4.56 2.4a.6.6 0 01-.87-.63l.87-5.08a.6.6 0 00-.17-.53l-3.69-3.6a.6.6 0 01.33-1.02l5.1-.74a.6.6 0 00.45-.33L11.48 3.5z";

// The system the editor's preview fills the URL with.
const PREVIEW_SYSTEM = { id: 7, name: "web-1", hostname: "web-1.example.com", port: 22, username: "admin" };

const NAME_ERRORS: ReadonlySet<CustomLinkErrorCode> = new Set(["nameRequired", "nameTooLong"]);
const DESCRIPTION_ERRORS: ReadonlySet<CustomLinkErrorCode> = new Set(["descriptionTooLong"]);

const EMPTY_DRAFT: CustomLinkDraft = { name: "", url: "", description: "" };

function toDraft(link: CustomLink): CustomLinkDraft {
  return { name: link.name, url: link.url, description: link.description ?? "" };
}

export function CustomLinkEditor({
  initial,
  busy,
  onSave,
  onCancel,
}: {
  initial: CustomLinkDraft;
  busy: boolean;
  onSave: (draft: CustomLinkDraft) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const urlRef = useRef<HTMLInputElement>(null);
  const error = getCustomLinkError(draft);
  // Show a field's problem once it has been filled in, or after a try to save.
  const errorFor = (field: "name" | "url" | "description") => {
    if (!error) return null;
    const matches = NAME_ERRORS.has(error.code)
      ? field === "name"
      : DESCRIPTION_ERRORS.has(error.code)
        ? field === "description"
        : field === "url";
    if (!matches || (!submitted && !draft[field].trim())) return null;
    return translateCustomLinkError(error, t);
  };
  const nameError = errorFor("name");
  const urlError = errorFor("url");
  const descriptionError = errorFor("description");
  const preview = !error ? expandCustomLinkUrl(draft.url.trim(), PREVIEW_SYSTEM) : null;

  const insertPlaceholder = (name: string) => {
    const input = urlRef.current;
    const token = `{{${name}}}`;
    const start = input?.selectionStart ?? draft.url.length;
    const end = input?.selectionEnd ?? draft.url.length;
    setDraft((current) => ({ ...current, url: current.url.slice(0, start) + token + current.url.slice(end) }));
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!error) onSave(draft);
  };

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div>
        <label className={labelClass} htmlFor="custom-link-name">{t("common.name")}</label>
        <input
          id="custom-link-name"
          type="text"
          value={draft.name}
          maxLength={MAX_CUSTOM_LINK_NAME_LENGTH}
          placeholder="Grafana"
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          className={inputClass}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? "custom-link-name-error" : undefined}
          autoFocus
        />
        {nameError && <p id="custom-link-name-error" className="mt-1 text-xs text-red-600 dark:text-red-400">{nameError}</p>}
      </div>
      <div>
        <label className={labelClass} htmlFor="custom-link-url">{t("pages.customLinks.url")}</label>
        <input
          id="custom-link-url"
          ref={urlRef}
          type="text"
          value={draft.url}
          maxLength={MAX_CUSTOM_LINK_URL_LENGTH}
          placeholder="https://grafana.example.com/d/host?var-host={{hostname}}"
          onChange={(event) => setDraft({ ...draft, url: event.target.value })}
          className={`${inputClass} font-mono`}
          aria-invalid={urlError ? true : undefined}
          aria-describedby="custom-link-url-help"
        />
        {urlError && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{urlError}</p>}
        <div id="custom-link-url-help" className="mt-2 space-y-1">
          <p className="text-xs text-slate-500 dark:text-slate-400">{t("pages.customLinks.placeholdersHelp")}</p>
          <div className="flex flex-wrap gap-1.5">
            {CUSTOM_LINK_PLACEHOLDERS.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => insertPlaceholder(name)}
                title={t(PLACEHOLDER_DESCRIPTION_KEYS[name])}
                aria-label={t("pages.customLinks.insertPlaceholder", { placeholder: `{{${name}}}` })}
                className="rounded border border-border bg-slate-50 px-1.5 py-0.5 font-mono text-xs text-slate-700 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                {`{{${name}}}`}
              </button>
            ))}
          </div>
          {preview && (
            <p className="text-xs text-slate-500 dark:text-slate-400 break-all">
              {t("pages.customLinks.preview", { name: PREVIEW_SYSTEM.name })}{" "}
              <span className="font-mono text-slate-700 dark:text-slate-200">{preview}</span>
            </p>
          )}
        </div>
      </div>
      <div>
        <label className={labelClass} htmlFor="custom-link-description">{t("pages.customLinks.description")}</label>
        <input
          id="custom-link-description"
          type="text"
          value={draft.description}
          maxLength={MAX_CUSTOM_LINK_DESCRIPTION_LENGTH}
          onChange={(event) => setDraft({ ...draft, description: event.target.value })}
          className={inputClass}
          aria-invalid={descriptionError ? true : undefined}
        />
        {descriptionError && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{descriptionError}</p>}
      </div>
      <div className="flex justify-end gap-3">
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
        >
          {t("common.cancel")}
        </button>
        <button
          type="submit"
          disabled={busy}
          className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
        >
          {busy ? t("pages.customLinks.saving") : t("common.save")}
        </button>
      </div>
    </form>
  );
}

/**
 * The systems whose menus offer the link. One assigned to a system whose values
 * do not make a valid URL stays assigned, but its menu leaves the link out.
 */
function usableSystems(link: CustomLink): CustomLink["systems"] {
  const unusable = new Set(link.unusableOn.map((system) => system.id));
  return link.systems.filter((system) => !unusable.has(system.id));
}

function listNames(systems: CustomLink["systems"], t: ReturnType<typeof useI18n>["t"]): string {
  const names = systems.map((system) => system.name);
  const visible = names.slice(0, 3).join(", ");
  const extra = names.length > 3 ? t("pages.customLinks.andCountMore", { count: names.length - 3 }) : "";
  return `${visible}${extra}`;
}

function systemsSummary(link: CustomLink, t: ReturnType<typeof useI18n>["t"]): string {
  const usable = usableSystems(link);
  if (usable.length === 0) return t("pages.customLinks.notOnAnySystem");
  return t("pages.customLinks.offeredOnNames", { names: listNames(usable, t) });
}

function SystemBadges({ link }: { link: CustomLink }) {
  const { t } = useI18n();
  const usableCount = usableSystems(link).length;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {link.isDefault && <Badge variant="success" small>{t("pages.customLinks.allSystems")}</Badge>}
      <span title={systemsSummary(link, t)}>
        <Badge variant={usableCount > 0 ? "info" : "muted"} small>
          {usableCount === 1 ? t("pages.customLinks.oneSystem") : t("pages.customLinks.countSystems", { count: usableCount })}
        </Badge>
      </span>
      {link.unusableOn.length > 0 && (
        <span title={t("pages.customLinks.unusableOnNames", { names: listNames(link.unusableOn, t) })}>
          <Badge variant="warning" small>
            {t("pages.customLinks.unusableCount", { count: link.unusableOn.length })}
          </Badge>
        </span>
      )}
    </div>
  );
}

export default function CustomLinks() {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { data: links, isLoading } = useCustomLinks();
  const createLink = useCreateCustomLink();
  const updateLink = useUpdateCustomLink();
  const deleteLink = useDeleteCustomLink();
  const reorderLinks = useReorderCustomLinks();
  const [editing, setEditing] = useState<{ link: CustomLink | null } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CustomLink | null>(null);
  const [starringId, setStarringId] = useState<number | null>(null);
  const saving = createLink.isPending || updateLink.isPending;
  const searchFields = (link: CustomLink) => [
    link.name,
    link.url,
    link.description,
    ...link.systems.map((system) => system.name),
  ];

  const save = (draft: CustomLinkDraft) => {
    const callbacks = {
      onSuccess: () => {
        setEditing(null);
        addToast(t("pages.customLinks.linkSaved"), "success");
      },
      onError: (err: Error) => addToast(translateCustomLinkError(err, t), "danger"),
    };
    const link = editing?.link;
    if (link) updateLink.mutate({ id: link.id, ...draft }, callbacks);
    else createLink.mutate(draft, callbacks);
  };

  const toggleStar = (link: CustomLink) => {
    setStarringId(link.id);
    updateLink.mutate(
      { id: link.id, isDefault: !link.isDefault },
      {
        onSuccess: () =>
          addToast(
            link.isDefault ? t("pages.customLinks.allSystemsCleared") : t("pages.customLinks.allSystemsSet"),
            "success",
          ),
        onError: (err: Error) => addToast(translateCustomLinkError(err, t), "danger"),
        onSettled: () => setStarringId(null),
      },
    );
  };

  const confirmDelete = () => {
    if (!deleteTarget) return;
    deleteLink.mutate(deleteTarget.id, {
      onSuccess: () => {
        setDeleteTarget(null);
        addToast(t("pages.customLinks.linkDeleted"), "success");
      },
      onError: (err: Error) => addToast(err.message, "danger"),
    });
  };

  return (
    <Layout
      title={t("pages.customLinks.customLinks")}
      actions={
        <button
          type="button"
          onClick={() => setEditing({ link: null })}
          className="px-3 py-1.5 text-sm rounded-lg border border-transparent bg-blue-600 hover:bg-blue-700 text-white transition-colors"
        >
          {t("pages.customLinks.newLink")}
        </button>
      }
    >
      {isLoading ? (
        <div className="flex justify-center py-16"><span className="spinner !w-6 !h-6 text-blue-500" /></div>
      ) : !links || links.length === 0 ? (
        <div className="text-center py-16">
          <p className="text-slate-500 dark:text-slate-400 mb-4">{t("pages.customLinks.noLinksYet")}</p>
          <button
            type="button"
            onClick={() => setEditing({ link: null })}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors"
          >
            {t("pages.customLinks.addYourFirstLink")}
          </button>
        </div>
      ) : (
        <SortableList
          page="customLinks"
          items={links}
          reorder={reorderLinks}
          searchFields={searchFields}
          subtitle={(link) => link.description || t("pages.customLinks.noDescription")}
          details={[
            {
              label: t("pages.customLinks.url"),
              listClassName: "hidden md:table-cell",
              render: (link) => link.url,
              renderGrid: (link) => <code className="text-xs">{link.url}</code>,
            },
            {
              label: t("pages.customLinks.systems"),
              listClassName: "hidden sm:table-cell",
              render: (link) => <SystemBadges link={link} />,
            },
          ]}
          actions={(link) => (
            <>
              <button
                type="button"
                onClick={() => toggleStar(link)}
                disabled={starringId === link.id}
                className={`p-1.5 rounded transition-colors disabled:cursor-wait disabled:opacity-50 ${
                  link.isDefault
                    ? "text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/20"
                    : "text-slate-400 hover:bg-slate-100 hover:text-amber-500 dark:hover:bg-slate-700"
                }`}
                title={link.isDefault ? t("pages.customLinks.removeFromAllSystems") : t("pages.customLinks.offerOnAllSystems")}
                aria-label={link.isDefault
                  ? t("pages.customLinks.removeNameFromAllSystems", { name: link.name })
                  : t("pages.customLinks.offerNameOnAllSystems", { name: link.name })}
                aria-pressed={link.isDefault}
              >
                {starringId === link.id ? (
                  <span className="spinner spinner-sm" />
                ) : (
                  <svg className="w-4 h-4" fill={link.isDefault ? "currentColor" : "none"} stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={STAR_ICON} />
                  </svg>
                )}
              </button>
              <button
                type="button"
                onClick={() => setEditing({ link })}
                className="p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                title={t("pages.customLinks.editLink")}
                aria-label={t("pages.customLinks.editName", { name: link.name })}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => setDeleteTarget(link)}
                className="p-1.5 rounded hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors"
                title={t("pages.customLinks.deleteLink")}
                aria-label={t("pages.customLinks.deleteName", { name: link.name })}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </>
          )}
        />
      )}

      <Modal
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editing?.link ? t("pages.customLinks.editLink") : t("pages.customLinks.newLink")}
        dismissible={!saving}
      >
        {editing && (
          <CustomLinkEditor
            key={editing.link?.id ?? "new"}
            initial={editing.link ? toDraft(editing.link) : EMPTY_DRAFT}
            busy={saving}
            onSave={save}
            onCancel={() => setEditing(null)}
          />
        )}
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
        title={t("pages.customLinks.deleteLink")}
        message={t("pages.customLinks.deleteLinkMessage", {
          name: deleteTarget?.name ?? "",
          count: deleteTarget ? usableSystems(deleteTarget).length : 0,
        })}
        confirmLabel={t("pages.customLinks.delete")}
        danger
        loading={deleteLink.isPending}
      />
    </Layout>
  );
}
