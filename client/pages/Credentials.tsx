import { useState } from "react";
import { SortableList } from "../components/SortableList";
import { CredentialForm } from "../components/credentials/CredentialForm";
import { Layout } from "../components/Layout";
import { Modal } from "../components/Modal";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useToast } from "../context/ToastContext";
import { CREDENTIAL_KIND_LABEL_KEYS } from "../lib/credential-form";
import {
  useCredential,
  useCredentials,
  useCreateCredential,
  useUpdateCredential,
  useDeleteCredential,
  useReorderCredentials,
  type CredentialKind,
  type CredentialSummary,
} from "../lib/credentials";
import { useI18n } from "../lib/i18n";
import { isRegistryRef, REGISTRY_PREFIX } from "../../shared/containers";

const CARD_REFERENCE_LIMIT = 4;

function getReferenceNames(credential: CredentialSummary): string[] {
  return Array.from(new Set(credential.references.map((ref) => {
    if (ref.type === "system") return ref.name;
    const registry = isRegistryRef(ref.pkgManager, ref.key) ? ` · ${ref.key.slice(REGISTRY_PREFIX.length)}` : "";
    return `${ref.name} (${ref.pkgManager}${registry})`;
  })));
}

/** A card's references, shortened so a much-used credential does not stretch its whole row. */
function CardReferences({ names }: { names: string[] }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  // Hiding a single name would save no space.
  const collapsible = names.length > CARD_REFERENCE_LIMIT + 1;
  const visible = collapsible && !expanded ? names.slice(0, CARD_REFERENCE_LIMIT) : names;
  return (
    <>
      {visible.join(", ")}
      {collapsible && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="mt-1 block text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          {expanded
            ? t("pages.dashboard.batchFewerSystems")
            : t("pages.dashboard.batchMoreSystems", { count: names.length - visible.length })}
        </button>
      )}
    </>
  );
}

export default function Credentials() {
  const { data: credentials, isLoading } = useCredentials();
  const createCredential = useCreateCredential();
  const updateCredential = useUpdateCredential();
  const deleteCredential = useDeleteCredential();
  const reorderCredentials = useReorderCredentials();
  const { addToast } = useToast();
  const { t } = useI18n();
  const [showCreate, setShowCreate] = useState(false);
  const [editId, setEditId] = useState<number | null>(null);
  const [deleteCredentialItem, setDeleteCredentialItem] = useState<CredentialSummary | null>(null);
  const { data: editCredential } = useCredential(editId);
  const searchFields = (credential: CredentialSummary) => [
    credential.name,
    t(CREDENTIAL_KIND_LABEL_KEYS[credential.kind]),
    ...(credential.referenceCount === 0
      ? [t("pages.credentials.unused")]
      : credential.references.map((reference) => reference.name)),
  ];

  const handleCreate = (data: {
    name: string;
    kind: CredentialKind;
    payload: Record<string, string>;
  }) => {
    createCredential.mutate(data, {
      onSuccess: () => {
        setShowCreate(false);
        addToast(t("pages.credentials.credentialCreated"), "success");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const handleUpdate = (data: {
    name: string;
    kind: CredentialKind;
    payload: Record<string, string>;
  }) => {
    if (editId === null) return;
    updateCredential.mutate(
      {
        id: editId,
        name: data.name,
        payload: data.payload,
      },
      {
        onSuccess: () => {
          setEditId(null);
          addToast(t("pages.credentials.credentialUpdated"), "success");
        },
        onError: (err) => addToast(err.message, "danger"),
      }
    );
  };

  const handleDelete = () => {
    if (!deleteCredentialItem) return;
    deleteCredential.mutate(deleteCredentialItem.id, {
      onSuccess: () => {
        setDeleteCredentialItem(null);
        addToast(t("pages.credentials.credentialDeleted"), "success");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const unusedLabel = <span className="text-xs text-slate-400">{t("pages.credentials.unused")}</span>;

  return (
    <Layout
      title={t("pages.credentials.credentials")}
      actions={
        <button
          onClick={() => setShowCreate(true)}
          className="px-3 py-1.5 text-sm rounded-lg border border-transparent bg-blue-600 hover:bg-blue-700 text-white transition-colors"
        >
          {t("pages.credentials.addCredential")}
        </button>
      }
    >
      {isLoading ? (
        <div className="flex justify-center py-16">
          <span className="spinner !w-6 !h-6 text-blue-500" />
        </div>
      ) : credentials && credentials.length > 0 ? (
        <SortableList
          page="credentials"
          items={credentials}
          reorder={reorderCredentials}
          searchFields={searchFields}
          typeLabel={(credential) => t(CREDENTIAL_KIND_LABEL_KEYS[credential.kind])}
          details={[
            {
              label: t("pages.credentials.references"),
              render: (credential) => credential.referenceCount === 0
                ? unusedLabel
                : getReferenceNames(credential).join(", "),
              renderGrid: (credential) => credential.referenceCount === 0
                ? unusedLabel
                : <CardReferences names={getReferenceNames(credential)} />,
            },
          ]}
          actions={(credential) => (
            <>
              <button
                onClick={() => setEditId(credential.id)}
                className="p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                title={t("pages.credentials.editCredential")}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                </svg>
              </button>
              <button
                onClick={() => setDeleteCredentialItem(credential)}
                disabled={credential.referenceCount > 0}
                className="p-1.5 rounded hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                title={
                  credential.referenceCount > 0
                    ? t("pages.credentials.credentialIsInUseAndCannotBeDeleted")
                    : t("pages.credentials.deleteCredential")
                }
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </>
          )}
        />
      ) : (
        <div className="text-center py-16">
          <p className="text-slate-500 dark:text-slate-400 mb-4">{t("pages.credentials.noReusableCredentialsYet")}</p>
          <button
            onClick={() => setShowCreate(true)}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors"
          >
            {t("pages.credentials.addYourFirstCredential")}
          </button>
        </div>
      )}

      <Modal
        open={showCreate}
        onClose={() => setShowCreate(false)}
        title={t("pages.credentials.addCredential")}
        dismissible={!createCredential.isPending}
      >
        <CredentialForm
          onSubmit={handleCreate}
          onCancel={() => setShowCreate(false)}
          loading={createCredential.isPending}
        />
      </Modal>

      <Modal
        open={editId !== null}
        onClose={() => setEditId(null)}
        title={t("pages.credentials.editCredential2")}
        dismissible={!updateCredential.isPending}
      >
        {editId !== null && editCredential && (
          <CredentialForm
            initial={editCredential}
            onSubmit={handleUpdate}
            onCancel={() => setEditId(null)}
            loading={updateCredential.isPending}
          />
        )}
      </Modal>

      <ConfirmDialog
        open={deleteCredentialItem !== null}
        onClose={() => setDeleteCredentialItem(null)}
        onConfirm={handleDelete}
        title={t("pages.credentials.deleteCredential2")}
        message={t("pages.credentials.areYouSureYouWantToDeleteThis")}
        confirmLabel={t("pages.credentials.delete")}
        danger
        loading={deleteCredential.isPending}
      />
    </Layout>
  );
}
