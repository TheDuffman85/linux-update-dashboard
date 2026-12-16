import { useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Modal } from "../Modal";
import { ConfirmDialog } from "../ConfirmDialog";
import { SystemForm } from "./SystemForm";
import { SudoersSetupPanel } from "./SudoersSetupPanel";
import { RepositorySourcesPanel } from "./RepositorySourcesPanel";
import { SystemCustomLinksChooser } from "./SystemCustomLinksChooser";
import { SystemPackageManagersForm, type SystemPackageManagersData } from "./SystemPackageManagersForm";
import { SystemScriptsForm } from "./SystemScriptsForm";
import { useCustomLinksEnabled } from "../../lib/custom-links";
import {
  useCreateSystem,
  useDeleteSystem,
  useSudoersPreview,
  useUpdateSystem,
  useUpdateSystemPackageManagers,
  useUpdateSystemScriptOverrides,
  type DashboardGroup,
  type System,
} from "../../lib/systems";
import { useSettings } from "../../lib/settings";
import { useToast } from "../../context/ToastContext";
import { useAuth } from "../../context/AuthContext";
import { useI18n } from "../../lib/i18n";
import { useMenuButton } from "../../hooks/useMenuButton";

type SystemFormInitial = NonNullable<ComponentProps<typeof SystemForm>["initial"]>;
type SystemFormSubmitData = Parameters<ComponentProps<typeof SystemForm>["onSubmit"]>[0];

/** The system form's starting values for editing an existing system. */
export function getSystemFormInitial(system: System): SystemFormInitial {
  return {
    name: system.name,
    hostname: system.hostname,
    port: system.port,
    credentialId: system.credentialId ?? undefined,
    proxyJumpSystemId: system.proxyJumpSystemId,
    hostKeyVerificationEnabled: system.hostKeyVerificationEnabled !== 0,
    approvedHostKey: system.approvedHostKey,
    trustedHostKeyFingerprintSha256: system.trustedHostKeyFingerprintSha256,
    detectedPkgManagers: system.detectedPkgManagers ?? undefined,
    disabledPkgManagers: system.disabledPkgManagers ?? undefined,
    pkgManagerConfigs: system.pkgManagerConfigs ?? undefined,
    pkgManagerSecretRefs: system.pkgManagerSecretRefs ?? null,
    autoHideKeptBackUpdates: system.autoHideKeptBackUpdates,
    hidden: system.hidden === 1,
    repositorySourceEditingEnabled: system.repositorySourceEditingEnabled === 1,
    readOnly: system.readOnly === 1,
    serviceRestartEnabled: system.serviceRestartEnabled === 1,
    serviceRestartNeedrestart: system.serviceRestartNeedrestart === 1,
    hostKeyStatus: system.hostKeyStatus,
    scriptOverrides: system.scriptOverrides,
  };
}

/** The system form's starting values for a new system copied from `system`. */
export function getDuplicateSystemFormInitial(system: System, name: string): SystemFormInitial {
  return {
    ...getSystemFormInitial(system),
    name,
    // A duplicate reaches another host, whose needrestart nobody has vetted yet.
    serviceRestartNeedrestart: false,
  };
}

export type SystemActionKind =
  | "edit"
  | "packageManagers"
  | "scripts"
  | "duplicate"
  | "sudoers"
  | "repositorySources"
  | "customLinks"
  | "delete";

/** Actions whose dialogs need the full system, which dashboard systems lack. */
export const FULL_SYSTEM_ACTIONS: ReadonlySet<SystemActionKind> = new Set([
  "edit",
  "packageManagers",
  "scripts",
  "duplicate",
]);

/**
 * The system dialog to show: adding a system, to `group` or else to Ungrouped, or one
 * action on an existing system.
 */
export type SystemAction =
  | { kind: "add"; group?: Pick<DashboardGroup, "id" | "name"> }
  | { kind: SystemActionKind; system: System };

/** Actions that change systems, which read-only users cannot use. */
const MANAGING_ACTIONS: ReadonlySet<SystemAction["kind"]> = new Set([
  "add",
  "edit",
  "packageManagers",
  "scripts",
  "duplicate",
  "customLinks",
  "delete",
]);

/**
 * The dialogs for adding, editing, duplicating and deleting a system, and for its
 * package managers, scripts, sudoers setup, repository sources and custom links. The
 * caller holds which one is open.
 */
export function SystemActionModals({
  action,
  onActionChange,
  onCreated,
  onDeleted,
  returnFocusTo = null,
}: {
  action: SystemAction | null;
  onActionChange: (action: SystemAction | null) => void;
  /** Where a dialog returns the focus when the focus was lost before it opened. */
  returnFocusTo?: HTMLElement | null;
  /** Runs after a system was added or duplicated, unless its dialog was left meanwhile. */
  onCreated?: (id: number) => void;
  /** Runs after `system` was deleted. */
  onDeleted?: (system: System) => void;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { isReadOnly } = useAuth();
  const { data: settings } = useSettings();
  const createSystem = useCreateSystem();
  const updateSystem = useUpdateSystem();
  const updatePackageManagers = useUpdateSystemPackageManagers();
  const updateScriptOverrides = useUpdateSystemScriptOverrides();
  const deleteSystem = useDeleteSystem();
  const [editingRepositorySource, setEditingRepositorySource] = useState(false);

  // Never offer a read-only user a dialog they could not save.
  const shown = action && !(isReadOnly && MANAGING_ACTIONS.has(action.kind)) ? action : null;
  const kind = shown?.kind ?? null;
  const system = shown && shown.kind !== "add" ? shown.system : null;
  const targetGroup = shown?.kind === "add" ? shown.group : undefined;
  const duplicateSource = kind === "duplicate" ? system : null;
  const sudoersPreview = useSudoersPreview(kind === "sudoers" && system ? system.id : 0, {
    enabled: kind === "sudoers" && system !== null,
  });
  const rootUserCheckEnabled = settings?.enable_root_user_check !== "false";

  const close = () => {
    setEditingRepositorySource(false);
    onActionChange(null);
  };

  // A request can finish after its dialog was dismissed and another one opened:
  // it may only close the dialog it was sent from, or act on what the user moved on from.
  const actionRef = useRef(action);
  actionRef.current = action;
  const isStillShowing = (sentFrom: SystemAction | null) => actionRef.current === sentFrom;
  const closeIfStillShowing = (sentFrom: SystemAction | null) => {
    if (isStillShowing(sentFrom)) close();
  };

  const handleCreate = (data: SystemFormSubmitData) => {
    const sentFrom = action;
    createSystem.mutate({ ...data, dashboardGroupId: targetGroup?.id }, {
      onSuccess: (result) => {
        // Say, opening the new system's page would throw away a draft opened since.
        const showing = isStillShowing(sentFrom);
        if (showing) close();
        addToast(t("pages.systemsList.systemAddedSuccessfully"), "success");
        if (showing) onCreated?.(result.id);
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const handleUpdate = (data: SystemFormSubmitData) => {
    if (!system) return;
    const sentFrom = action;
    updateSystem.mutate(
      { id: system.id, ...data },
      {
        onSuccess: () => {
          closeIfStillShowing(sentFrom);
          addToast(t("pages.systemsList.systemUpdatedSuccessfully"), "success");
        },
        onError: (err) => addToast(err.message, "danger"),
      },
    );
  };

  const handlePackageManagersUpdate = (data: SystemPackageManagersData) => {
    if (!system) return;
    const sentFrom = action;
    updatePackageManagers.mutate(
      { id: system.id, ...data },
      {
        onSuccess: () => {
          closeIfStillShowing(sentFrom);
          addToast(t("components.systemPackageManagers.saved"), "success");
        },
        onError: (err) => addToast(err.message, "danger"),
      },
    );
  };

  const handleScriptsUpdate = (scriptOverrides: Record<string, string | null>) => {
    if (!system) return;
    const sentFrom = action;
    if (Object.keys(scriptOverrides).length === 0) {
      close();
      return;
    }
    updateScriptOverrides.mutate(
      { id: system.id, scriptOverrides },
      {
        onSuccess: () => {
          closeIfStillShowing(sentFrom);
          addToast(t("components.systemScripts.saved"), "success");
        },
        onError: (err) => addToast(err.message, "danger"),
      },
    );
  };

  const handleDelete = () => {
    if (!system) return;
    const deleted = system;
    const sentFrom = action;
    deleteSystem.mutate(deleted.id, {
      onSuccess: () => {
        closeIfStillShowing(sentFrom);
        addToast(t("pages.systemsList.systemDeleted"), "success");
        onDeleted?.(deleted);
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  return (
    <>
      <Modal
        open={kind === "add" || kind === "duplicate"}
        onClose={close}
        title={duplicateSource
          ? t("pages.systemsList.duplicateSystem2")
          : targetGroup
            ? t("pages.dashboard.addSystemToName", { name: targetGroup.name })
            : t("pages.systemsList.addSystem")}
        dismissible={!createSystem.isPending}
        returnFocusTo={returnFocusTo}
      >
        <SystemForm
          key={duplicateSource?.id ?? "new"}
          initial={duplicateSource
            ? getDuplicateSystemFormInitial(
              duplicateSource,
              t("pages.systemsList.nameCopy", { name: duplicateSource.name }),
            )
            : undefined}
          sourceSystemId={duplicateSource?.id}
          onSubmit={handleCreate}
          onCancel={close}
          loading={createSystem.isPending}
        />
      </Modal>

      <Modal
        open={kind === "edit"}
        onClose={close}
        title={t("pages.systemsList.editSystem2")}
        dismissible={!updateSystem.isPending}
        returnFocusTo={returnFocusTo}
      >
        {kind === "edit" && system && (
          <SystemForm
            key={system.id}
            initial={getSystemFormInitial(system)}
            systemId={system.id}
            onSubmit={handleUpdate}
            onCancel={close}
            loading={updateSystem.isPending}
          />
        )}
      </Modal>

      <Modal
        open={kind === "packageManagers"}
        onClose={close}
        title={system
          ? t("components.systemPackageManagers.titleForName", { name: system.name })
          : t("components.systemPackageManagers.title")}
        dismissible={!updatePackageManagers.isPending}
        returnFocusTo={returnFocusTo}
      >
        {kind === "packageManagers" && system && (
          <SystemPackageManagersForm
            key={system.id}
            system={system}
            onSubmit={handlePackageManagersUpdate}
            onCancel={close}
            loading={updatePackageManagers.isPending}
          />
        )}
      </Modal>

      <Modal
        open={kind === "scripts"}
        onClose={close}
        title={system
          ? t("components.systemScripts.titleForName", { name: system.name })
          : t("components.systemScripts.title")}
        dismissible={!updateScriptOverrides.isPending}
        returnFocusTo={returnFocusTo}
      >
        {kind === "scripts" && system && (
          <SystemScriptsForm
            key={system.id}
            system={system}
            onSubmit={handleScriptsUpdate}
            onCancel={close}
            loading={updateScriptOverrides.isPending}
          />
        )}
      </Modal>

      <Modal
        open={kind === "sudoers"}
        onClose={close}
        title={system
          ? t("pages.systemsList.sudoersSetupForName2", { name: system.name })
          : t("pages.systemsList.sudoersSetup2")}
      >
        {sudoersPreview.isLoading ? (
          <div className="flex justify-center py-10">
            <span className="spinner !w-6 !h-6 text-blue-500" />
          </div>
        ) : sudoersPreview.data ? (
          <SudoersSetupPanel
            preview={sudoersPreview.data}
            showRootUserGuidance={rootUserCheckEnabled}
          />
        ) : (
          <div className="text-sm text-slate-500 dark:text-slate-400">
            {t("pages.systemsList.unableToLoadSudoersSetupForThisSystem")}
          </div>
        )}
      </Modal>

      <Modal
        open={kind === "repositorySources"}
        onClose={close}
        title={system
          ? t("components.repositorySources.titleForName", { name: system.name })
          : t("components.repositorySources.title")}
        // Keep an unsaved edit from being lost to Escape or a backdrop click.
        dismissible={!editingRepositorySource}
      >
        {kind === "repositorySources" && system ? (
          <RepositorySourcesPanel
            key={system.id}
            systemId={system.id}
            // A read-only system's sources can be viewed, but never edited.
            readOnly={isReadOnly || system.readOnly === 1}
            onEditingChange={setEditingRepositorySource}
          />
        ) : null}
      </Modal>

      <Modal
        open={kind === "customLinks"}
        onClose={close}
        title={system
          ? t("components.customLinksMenu.linksForName", { name: system.name })
          : t("components.customLinksMenu.customLinks")}
      >
        {kind === "customLinks" && system ? (
          <SystemCustomLinksChooser key={system.id} systemId={system.id} onDone={close} />
        ) : null}
      </Modal>

      <ConfirmDialog
        open={kind === "delete"}
        onClose={close}
        onConfirm={handleDelete}
        title={t("pages.systemsList.deleteSystem2")}
        // Name the target, so the dialog never leaves in doubt which system goes.
        message={kind === "delete" && system
          ? t("pages.systemsList.areYouSureYouWantToDeleteThis", { name: system.name })
          : ""}
        confirmLabel={t("pages.systemsList.delete")}
        danger
        loading={deleteSystem.isPending}
      />
    </>
  );
}

const ICONS = {
  edit: "M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z",
  packageManagers: "M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4",
  scripts: "M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4",
  duplicate: "M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z",
  sudoers: "M8 9l3 3-3 3m5 0h3M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z",
  repositorySources: "M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z",
  customLinks: "M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1",
  delete: "M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16",
} satisfies Record<SystemActionKind, string>;

function ActionIcon({ kind, className = "w-4 h-4" }: { kind: SystemActionKind; className?: string }) {
  return (
    <svg className={`${className} shrink-0`} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={ICONS[kind]} />
    </svg>
  );
}

const BUTTON_CLASSES = {
  header: "py-2 border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors",
  compact:
    "py-1 border border-border bg-white text-slate-500 hover:bg-slate-100 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 transition-colors disabled:cursor-not-allowed disabled:opacity-40",
};

/**
 * A split button, like Upgrade All's: edit on the left, a menu with the other actions on
 * one system on the right. Read-only users only get the menu, with what reads from the
 * system. The compact size fits on a dashboard card.
 */
export function SystemActionsMenu({
  system,
  onSelect,
  align = "right",
  size = "header",
  loading = false,
  disabled = false,
}: {
  system: System;
  onSelect: (action: SystemAction) => void;
  /** The side of the button the menu lines up with; left opens it toward the page. */
  align?: "left" | "right";
  /** Compact also names the system in its labels, as many sit side by side. */
  size?: "header" | "compact";
  /** Shows a spinner on the edit button while the system is being loaded. */
  loading?: boolean;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const compact = size === "compact";
  const buttonClass = BUTTON_CLASSES[size];
  const iconClass = compact ? "w-3.5 h-3.5" : "w-4 h-4";
  const editLabel = compact
    ? t("pages.dashboard.editSystemForName", { name: system.name })
    : t("pages.systemsList.editSystem");
  const moreLabel = compact
    ? t("pages.dashboard.moreSystemActionsForName", { name: system.name })
    : t("pages.systemDetail.moreSystemActions");
  const { isReadOnly } = useAuth();
  const customLinksEnabled = useCustomLinksEnabled();
  const {
    open,
    setOpen,
    containerRef,
    triggerRef,
    listRef,
    closeAndFocusTrigger,
    handleMenuKeyDown,
    handleTriggerKeyDown,
  } = useMenuButton();

  const select = (kind: SystemActionKind) => {
    // The chosen item goes with the menu: hand the focus to the trigger first, so the
    // dialog it opens returns it there when it closes.
    closeAndFocusTrigger();
    onSelect({ kind, system });
  };

  const menuItem = (kind: SystemActionKind, label: ReactNode, danger = false) => (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      onClick={() => select(kind)}
      className={`w-full flex items-center gap-2 px-3 py-2 text-sm text-left transition-colors ${
        danger
          ? "text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20"
          : "text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
      }`}
    >
      <ActionIcon kind={kind} />
      <span className="truncate">{label}</span>
    </button>
  );

  return (
    <div className="relative" ref={containerRef}>
      <div className="flex">
        {!isReadOnly && (
          <button
            type="button"
            onClick={() => onSelect({ kind: "edit", system })}
            disabled={disabled}
            className={`${buttonClass} flex items-center ${
              compact ? "gap-1 px-2 text-xs rounded-l-md" : "gap-1.5 px-3 text-sm rounded-l-lg"
            }`}
            title={editLabel}
            aria-label={editLabel}
          >
            {loading ? (
              <span className={`spinner spinner-sm block ${compact ? "!w-3.5 !h-3.5" : "!w-4 !h-4"}`} />
            ) : (
              <ActionIcon kind="edit" className={iconClass} />
            )}
            <span aria-hidden="true" className={compact ? undefined : "max-sm:hidden"}>{t("pages.systemsList.edit")}</span>
          </button>
        )}
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen((value) => !value)}
          onKeyDown={handleTriggerKeyDown}
          disabled={disabled}
          className={`${buttonClass} ${
            isReadOnly
              ? compact ? "px-1.5 rounded-md" : "px-2 rounded-lg"
              : compact ? "px-1 rounded-r-md border-l-0" : "px-1.5 rounded-r-lg border-l-0"
          }`}
          title={moreLabel}
          aria-label={moreLabel}
          aria-haspopup="menu"
          aria-expanded={open}
        >
          {isReadOnly ? (
            <svg className={iconClass} fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="5" r="1.75" />
              <circle cx="12" cy="12" r="1.75" />
              <circle cx="12" cy="19" r="1.75" />
            </svg>
          ) : (
            <svg className={iconClass} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          )}
        </button>
      </div>
      {open && (
        <div
          ref={listRef}
          role="menu"
          aria-label={moreLabel}
          onKeyDown={handleMenuKeyDown}
          className={`absolute ${align === "left" ? "left-0" : "right-0"} mt-1 w-56 bg-white dark:bg-slate-800 border border-border rounded-lg shadow-lg z-10 overflow-hidden`}
        >
          {!isReadOnly && menuItem("packageManagers", t("components.systemPackageManagers.menuItem"))}
          {!isReadOnly && menuItem("scripts", t("components.systemScripts.menuItem"))}
          {menuItem("sudoers", t("pages.systemsList.sudoersSetup"))}
          {menuItem("repositorySources", t("components.repositorySources.title"))}
          {!isReadOnly && customLinksEnabled && menuItem("customLinks", t("components.customLinksMenu.customLinks"))}
          {!isReadOnly && (
            <div className="border-t border-border">
              {menuItem("duplicate", t("pages.systemsList.duplicateSystem"))}
              {menuItem("delete", t("pages.systemsList.deleteSystem"), true)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
