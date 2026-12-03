import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router";
import Sortable from "sortablejs";
import { Layout } from "../components/Layout";
import { SearchField } from "../components/SearchField";
import { AgoLabel } from "../components/AgoLabel";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { ConfirmDialog } from "../components/ConfirmDialog";
import {
  useSystems,
  useSudoersPreview,
  useCreateSystem,
  useUpdateSystem,
  useDeleteSystem,
  useReorderSystems,
} from "../lib/systems";
import type { System } from "../lib/systems";
import { useToast } from "../context/ToastContext";
import { useAuth } from "../context/AuthContext";
import { SystemForm } from "../components/systems/SystemForm";
import { SudoersSetupPanel } from "../components/systems/SudoersSetupPanel";
import { RepositorySourcesPanel } from "../components/systems/RepositorySourcesPanel";
import { getHostKeyStatusBadgeLabel } from "../lib/host-key-status";
import { filterSystems, findSystemsByHost, getLifecycleBadge } from "../lib/system-search";
import { useSettings } from "../lib/settings";
import { useI18n } from "../lib/i18n";

function moveSystem<T>(items: T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex === toIndex) return items;

  const nextItems = [...items];
  const [movedItem] = nextItems.splice(fromIndex, 1);
  nextItems.splice(toIndex, 0, movedItem);
  return nextItems;
}

export function getEditSystemIdFromRouteState(state: unknown): number | null {
  if (!state || typeof state !== "object") return null;
  const editSystemId = (state as { editSystemId?: unknown }).editSystemId;
  return typeof editSystemId === "number" && Number.isFinite(editSystemId) ? editSystemId : null;
}

export default function SystemsList() {
  const { data: systems, isLoading, refetch } = useSystems();
  const { data: settings } = useSettings();
  const { isReadOnly } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const routeEditSystemId = getEditSystemIdFromRouteState(location.state);
  const createSystem = useCreateSystem();
  const updateSystem = useUpdateSystem();
  const deleteSystem = useDeleteSystem();
  const reorderSystems = useReorderSystems();
  const { addToast } = useToast();
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const hostLookup = searchParams.get("host")?.trim() ?? "";
  const search = hostLookup || (searchParams.get("search") ?? "");
  // `host=` lists exact hostname matches until the search field is edited.
  const matchSystems = (items: System[]) =>
    hostLookup ? findSystemsByHost(items, hostLookup) : filterSystems(items, search, t);
  // `redirect=1` opens the system directly when the link matches exactly one system.
  const redirectRequested = ["1", "true"].includes(searchParams.get("redirect") ?? "");
  const redirectMatches = redirectRequested && systems ? matchSystems(systems) : [];
  const redirectTarget = redirectRequested && search.trim() && redirectMatches.length === 1
    ? redirectMatches[0]
    : null;
  const searchActive = search.trim().length > 0;
  const [showForm, setShowForm] = useState(false);
  const [duplicateSource, setDuplicateSource] = useState<System | null>(null);
  const [editSystem, setEditSystem] = useState<System | null>(
    () => systems?.find((system) => system.id === routeEditSystemId) ?? null,
  );
  const [sudoersSystem, setSudoersSystem] = useState<System | null>(null);
  const [repositorySourcesSystem, setRepositorySourcesSystem] = useState<System | null>(null);
  const [editingRepositorySource, setEditingRepositorySource] = useState(false);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [orderedSystems, setOrderedSystems] = useState<System[]>(() => systems ?? []);
  const systemsRef = useRef<System[]>([]);
  const orderedSystemsRef = useRef<System[]>([]);
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const sortableRef = useRef<Sortable | null>(null);
  const sudoersPreview = useSudoersPreview(sudoersSystem?.id ?? 0, {
    enabled: sudoersSystem !== null,
  });
  const filteredSystems = matchSystems(orderedSystems);
  const reorderDisabled = searchActive || reorderSystems.isPending;
  const rootUserCheckEnabled = settings?.enable_root_user_check !== "false";

  useEffect(() => {
    if (!redirectRequested || !systems || redirectTarget) return;
    // Only redirect when the link is opened, not when a later refresh narrows the matches.
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete("redirect");
      return next;
    }, { replace: true });
  }, [redirectRequested, redirectTarget, setSearchParams, systems]);

  useEffect(() => {
    systemsRef.current = systems ?? [];
    setOrderedSystems(systems ?? []);
  }, [systems]);

  useEffect(() => {
    if (routeEditSystemId === null || !systems) return;

    const targetSystem = systems.find((system) => system.id === routeEditSystemId) ?? null;
    if (targetSystem && !isReadOnly) {
      setEditSystem(targetSystem);
    }
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
  }, [isReadOnly, location.pathname, location.search, navigate, routeEditSystemId, systems]);

  useEffect(() => {
    orderedSystemsRef.current = orderedSystems;
  }, [orderedSystems]);

  useEffect(() => {
    const tbody = tbodyRef.current;
    if (!tbody || orderedSystems.length <= 1 || searchActive || isReadOnly) {
      sortableRef.current?.destroy();
      sortableRef.current = null;
      return;
    }

    sortableRef.current?.destroy();
    sortableRef.current = new Sortable(tbody, {
      animation: 150,
      handle: ".drag-handle",
      ghostClass: "sortable-ghost",
      chosenClass: "sortable-chosen",
      onEnd: (evt) => {
        if (reorderDisabled) return;
        if (
          evt.oldIndex === undefined ||
          evt.newIndex === undefined ||
          evt.oldIndex === evt.newIndex
        ) {
          return;
        }

        const previousSystems = orderedSystemsRef.current;
        const nextSystems = moveSystem(previousSystems, evt.oldIndex, evt.newIndex);

        setOrderedSystems(nextSystems);
        reorderSystems.mutate(nextSystems.map((system) => system.id), {
          onError: (err) => {
            setOrderedSystems(previousSystems);
            addToast(err.message, "danger");
          },
        });
      },
    });

    return () => {
      sortableRef.current?.destroy();
      sortableRef.current = null;
    };
  }, [orderedSystems.length, searchActive, isReadOnly, reorderDisabled, reorderSystems, addToast]);

  useEffect(() => {
    sortableRef.current?.option("disabled", reorderDisabled);
  }, [reorderDisabled]);

  const setSearch = (value: string) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete("host");
      next.delete("redirect");
      if (value) next.set("search", value);
      else next.delete("search");
      return next;
    }, { replace: true });
  };

  if (redirectTarget) {
    return <Navigate to={`/systems/${redirectTarget.id}`} replace />;
  }

  const handleCreate = (data: Parameters<typeof createSystem.mutate>[0]) => {
    createSystem.mutate(data, {
      onSuccess: async () => {
        await refetch();
        setShowForm(false);
        setDuplicateSource(null);
        addToast(t("pages.systemsList.systemAddedSuccessfully"), "success");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const handleDuplicate = (s: System) => {
    setDuplicateSource(s);
    setShowForm(true);
  };

  const handleUpdate = (data: Parameters<typeof createSystem.mutate>[0]) => {
    if (!editSystem) return;
    updateSystem.mutate(
      { id: editSystem.id, ...data },
      {
        onSuccess: async () => {
          await refetch();
          setEditSystem(null);
          addToast(t("pages.systemsList.systemUpdatedSuccessfully"), "success");
        },
        onError: (err) => addToast(err.message, "danger"),
      }
    );
  };

  const handleDelete = () => {
    if (deleteId === null) return;
    deleteSystem.mutate(deleteId, {
      onSuccess: async () => {
        await refetch();
        setDeleteId(null);
        addToast(t("pages.systemsList.systemDeleted"), "success");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  return (
    <Layout
      title={t("pages.systemsList.systems")}
      actions={
        isReadOnly ? undefined : (
          <button
            onClick={() => setShowForm(true)}
            className="px-3 py-1.5 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors"
          >
            {t("pages.systemsList.addSystem")}
          </button>
        )
      }
    >
      {isLoading ? (
        <div className="flex justify-center py-16">
          <span className="spinner !w-6 !h-6 text-blue-500" />
        </div>
      ) : systems && systems.length > 0 ? (
        <>
          <div className="mb-4">
            <SearchField value={search} onChange={setSearch} label={t("pages.systemsList.searchSystems")} clearLabel={t("pages.systemsList.clearSystemSearch")} />
          </div>
        <div className="bg-white dark:bg-slate-800 rounded-xl border border-border overflow-x-auto overflow-y-hidden">
          <table className="min-w-full w-max text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wide">
                <th className="px-2 sm:px-4 py-3">{t("pages.systemsList.name")}</th>
                <th className="px-2 sm:px-4 py-3 hidden sm:table-cell">{t("pages.systemsList.host")}</th>
                <th className="px-2 sm:px-4 py-3 hidden md:table-cell">OS</th>
                <th className="px-2 sm:px-4 py-3">{t("pages.systemsList.status")}</th>
                <th className="px-2 sm:px-4 py-3 text-right whitespace-nowrap">{t("pages.systemsList.availableUpdates")}</th>
                <th className="px-2 sm:px-4 py-3 hidden lg:table-cell">{t("pages.systemsList.lastChecked")}</th>
                <th className="px-2 sm:px-4 py-3 text-right whitespace-nowrap">{t("pages.systemsList.actions")}</th>
              </tr>
            </thead>
            <tbody ref={tbodyRef}>
              {filteredSystems.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">{t("pages.systemsList.noSystemsMatchSearch")}</td></tr>
              )}
              {filteredSystems.map((s) => {
                const lifecycleBadge = getLifecycleBadge(s, t);
                return (
                  <tr
                    key={s.id}
                    className="border-b border-border last:border-0 hover:bg-slate-50 dark:hover:bg-slate-700/50 transition-colors"
                  >
                  <td className="px-2 sm:px-4 py-3">
                    <div className="flex items-center gap-2 min-w-0">
                      {!isReadOnly && (
                      <span
                        className={`drag-handle shrink-0 rounded-md p-1 text-slate-400 transition-colors ${
                          reorderDisabled || orderedSystems.length < 2
                            ? "cursor-not-allowed opacity-40"
                            : "cursor-grab hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700"
                        }`}
                        aria-disabled={reorderDisabled || orderedSystems.length < 2}
                        title={searchActive ? undefined : t("pages.systemsList.dragToReorder")}
                        aria-label={t("pages.systemsList.dragToReorderName", { name: s.name })}
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 6h.01M8 12h.01M8 18h.01M16 6h.01M16 12h.01M16 18h.01" />
                        </svg>
                      </span>
                      )}
                      <Link to={`/systems/${s.id}`} className="min-w-0 font-medium text-blue-600 dark:text-blue-400 hover:underline truncate">
                        {s.name}
                      </Link>
                    </div>
                  </td>
                  <td className="px-2 sm:px-4 py-3 hidden sm:table-cell text-slate-500 dark:text-slate-400">
                    {s.hostname}{s.port !== 22 && `:${s.port}`}
                  </td>
                  <td className="px-2 sm:px-4 py-3 hidden md:table-cell text-slate-500 dark:text-slate-400 truncate max-w-[200px]">
                    {s.osName || "-"}
                  </td>
                  <td className="px-2 sm:px-4 py-3">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {s.isReachable === 1 ? (
                        <Badge variant="success" small>{t("pages.systemsList.online")}</Badge>
                      ) : s.isReachable === -1 ? (
                        <Badge variant="danger" small>{t("pages.systemsList.offline")}</Badge>
                      ) : (
                        <Badge variant="muted" small>{t("pages.systemsList.unknown")}</Badge>
                      )}
                      {s.hidden === 1 && (
                        <Badge variant="muted" small>{t("pages.systemsList.hidden")}</Badge>
                      )}
                      {s.readOnly === 1 && (
                        <Badge variant="muted" small>{t("pages.dashboard.readOnly")}</Badge>
                      )}
                      {lifecycleBadge && (
                        <Badge variant={lifecycleBadge.variant} small>{lifecycleBadge.label}</Badge>
                      )}
                      {s.hostKeyStatus === "verification_disabled" ? (
                        <Badge variant="warning" small>{getHostKeyStatusBadgeLabel(s.hostKeyStatus, t)}</Badge>
                      ) : s.hostKeyStatus === "needs_approval" ? (
                        <Badge variant="info" small>{getHostKeyStatusBadgeLabel(s.hostKeyStatus, t)}</Badge>
                      ) : (
                        <Badge variant="success" small>{getHostKeyStatusBadgeLabel(s.hostKeyStatus, t)}</Badge>
                      )}
                      {s.proxyJumpChain.length > 0 && (
                        <Badge variant="muted" small>
                          {t("pages.systemsList.viaName", { name: s.proxyJumpChain[0].name })}
                        </Badge>
                      )}
                      {(s.serviceRestartCount ?? 0) > 0 && (
                        <Badge variant="warning" small>{t("pages.systemsList.countServicesToRestart", { count: s.serviceRestartCount })}</Badge>
                      )}
                      {s.needsReboot === 1 && (
                        <span className="text-amber-500" title={t("pages.systemsList.rebootRequired")}>
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                          </svg>
                        </span>
                      )}
                      {(s.packageIssueCount ?? 0) > 0 && (
                        <Badge variant="danger" small>{t("pages.systemsList.pkgIssue")}</Badge>
                      )}
                    </div>
                  </td>
                  <td className="px-2 sm:px-4 py-3 text-right tabular-nums">
                    <Badge variant={s.updateCount > 0 ? "warning" : "muted"}>
                      {s.updateCount}
                    </Badge>
                  </td>
                  <td className="px-2 sm:px-4 py-3 hidden lg:table-cell">
                    {s.cacheTimestamp ? (
                      <AgoLabel timestamp={s.cacheTimestamp} stale={s.isStale} />
                    ) : (
                      <span className="text-xs text-slate-400">{t("pages.systemsList.never")}</span>
                    )}
                  </td>
                  <td className="px-2 sm:px-4 py-3 text-right">
                    <div className="flex items-center justify-end gap-0.5 sm:gap-1">
                      <button
                        onClick={() => setSudoersSystem(s)}
                        className="p-1 sm:p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                        title={t("pages.systemsList.sudoersSetup")}
                        aria-label={t("pages.systemsList.sudoersSetupForName", { name: s.name })}
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 9l3 3-3 3m5 0h3M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                        </svg>
                      </button>
                      <button
                        onClick={() => setRepositorySourcesSystem(s)}
                        className="p-1 sm:p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                        title={t("components.repositorySources.title")}
                        aria-label={t("components.repositorySources.titleForName", { name: s.name })}
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                        </svg>
                      </button>
                      {!isReadOnly && (
                      <>
                      <button
                        onClick={() => handleDuplicate(s)}
                        className="p-1 sm:p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                        title={t("pages.systemsList.duplicateSystem")}
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                        </svg>
                      </button>
                      <button
                        onClick={() => setEditSystem(s)}
                        className="p-1 sm:p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                        title={t("pages.systemsList.editSystem")}
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                        </svg>
                      </button>
                      <button
                        onClick={() => setDeleteId(s.id)}
                        className="p-1 sm:p-1.5 rounded hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors"
                        title={t("pages.systemsList.deleteSystem")}
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                        </svg>
                      </button>
                      </>
                      )}
                    </div>
                  </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      ) : (
        <div className="text-center py-16">
          <p className="text-slate-500 dark:text-slate-400 mb-4">{t("pages.systemsList.noSystemsConfiguredYet")}</p>
          {!isReadOnly && (
            <button
              onClick={() => setShowForm(true)}
              className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors"
            >
              {t("pages.systemsList.addYourFirstSystem")}
            </button>
          )}
        </div>
      )}

      <Modal
        open={showForm}
        onClose={() => {
          setShowForm(false);
          setDuplicateSource(null);
        }}
        title={duplicateSource ? t("pages.systemsList.duplicateSystem2") : t("pages.systemsList.addSystem")}
        dismissible={!createSystem.isPending}
      >
        <SystemForm
          key={duplicateSource?.id ?? "new"}
          initial={duplicateSource ? {
            name: t("pages.systemsList.nameCopy", { name: duplicateSource.name }),
            hostname: duplicateSource.hostname,
            port: duplicateSource.port,
            credentialId: duplicateSource.credentialId ?? undefined,
            proxyJumpSystemId: duplicateSource.proxyJumpSystemId,
            hostKeyVerificationEnabled:
              duplicateSource.hostKeyVerificationEnabled !== 0,
            approvedHostKey: duplicateSource.approvedHostKey,
            trustedHostKeyFingerprintSha256:
              duplicateSource.trustedHostKeyFingerprintSha256,
            detectedPkgManagers: duplicateSource.detectedPkgManagers ?? undefined,
            disabledPkgManagers: duplicateSource.disabledPkgManagers ?? undefined,
            pkgManagerConfigs: duplicateSource.pkgManagerConfigs ?? undefined,
            pkgManagerSecretRefs: duplicateSource.pkgManagerSecretRefs ?? null,
            autoHideKeptBackUpdates: duplicateSource.autoHideKeptBackUpdates,
            hidden: duplicateSource.hidden === 1,
            repositorySourceEditingEnabled: duplicateSource.repositorySourceEditingEnabled === 1,
            readOnly: duplicateSource.readOnly === 1,
            serviceRestartEnabled: duplicateSource.serviceRestartEnabled === 1,
            // A duplicate reaches another host, whose needrestart nobody has vetted yet.
            serviceRestartNeedrestart: false,
            hostKeyStatus: duplicateSource.hostKeyStatus,
            scriptOverrides: duplicateSource.scriptOverrides,
          } : undefined}
          sourceSystemId={duplicateSource?.id}
          onSubmit={handleCreate}
          onCancel={() => { setShowForm(false); setDuplicateSource(null); }}
          loading={createSystem.isPending}
        />
      </Modal>

      <Modal
        open={editSystem !== null}
        onClose={() => setEditSystem(null)}
        title={t("pages.systemsList.editSystem2")}
        dismissible={!updateSystem.isPending}
      >
        {editSystem && (
          <SystemForm
            initial={{
              name: editSystem.name,
              hostname: editSystem.hostname,
              port: editSystem.port,
              credentialId: editSystem.credentialId ?? undefined,
              proxyJumpSystemId: editSystem.proxyJumpSystemId,
              hostKeyVerificationEnabled:
                editSystem.hostKeyVerificationEnabled !== 0,
              approvedHostKey: editSystem.approvedHostKey,
              trustedHostKeyFingerprintSha256:
                editSystem.trustedHostKeyFingerprintSha256,
              detectedPkgManagers: editSystem.detectedPkgManagers ?? undefined,
              disabledPkgManagers: editSystem.disabledPkgManagers ?? undefined,
              pkgManagerConfigs: editSystem.pkgManagerConfigs ?? undefined,
              pkgManagerSecretRefs: editSystem.pkgManagerSecretRefs ?? null,
              autoHideKeptBackUpdates: editSystem.autoHideKeptBackUpdates,
              hidden: editSystem.hidden === 1,
              repositorySourceEditingEnabled: editSystem.repositorySourceEditingEnabled === 1,
              readOnly: editSystem.readOnly === 1,
              serviceRestartEnabled: editSystem.serviceRestartEnabled === 1,
            serviceRestartNeedrestart: editSystem.serviceRestartNeedrestart === 1,
              hostKeyStatus: editSystem.hostKeyStatus,
              scriptOverrides: editSystem.scriptOverrides,
            }}
            systemId={editSystem.id}
            onSubmit={handleUpdate}
            onCancel={() => setEditSystem(null)}
            loading={updateSystem.isPending}
          />
        )}
      </Modal>

      <Modal
        open={sudoersSystem !== null}
        onClose={() => setSudoersSystem(null)}
        title={sudoersSystem ? t("pages.systemsList.sudoersSetupForName2", { name: sudoersSystem.name }) : t("pages.systemsList.sudoersSetup2")}
      >
        {sudoersSystem && sudoersPreview.isLoading ? (
          <div className="flex justify-center py-10">
            <span className="spinner !w-6 !h-6 text-blue-500" />
          </div>
        ) : sudoersSystem && sudoersPreview.data ? (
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
        open={repositorySourcesSystem !== null}
        onClose={() => {
          setRepositorySourcesSystem(null);
          setEditingRepositorySource(false);
        }}
        title={repositorySourcesSystem
          ? t("components.repositorySources.titleForName", { name: repositorySourcesSystem.name })
          : t("components.repositorySources.title")}
        // Keep an unsaved edit from being lost to Escape or a backdrop click.
        dismissible={!editingRepositorySource}
      >
        {repositorySourcesSystem ? (
          <RepositorySourcesPanel
            key={repositorySourcesSystem.id}
            systemId={repositorySourcesSystem.id}
            // A read-only system's sources can be viewed, but never edited.
            readOnly={isReadOnly || repositorySourcesSystem.readOnly === 1}
            onEditingChange={setEditingRepositorySource}
            onOpenSystemSettings={isReadOnly ? undefined : () => {
              setEditSystem(repositorySourcesSystem);
              setRepositorySourcesSystem(null);
              setEditingRepositorySource(false);
            }}
          />
        ) : null}
      </Modal>

      <ConfirmDialog
        open={deleteId !== null}
        onClose={() => setDeleteId(null)}
        onConfirm={handleDelete}
        title={t("pages.systemsList.deleteSystem2")}
        message={t("pages.systemsList.areYouSureYouWantToDeleteThis")}
        confirmLabel={t("pages.systemsList.delete")}
        danger
        loading={deleteSystem.isPending}
      />
    </Layout>
  );
}
