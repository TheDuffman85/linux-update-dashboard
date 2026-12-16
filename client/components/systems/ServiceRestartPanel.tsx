import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Badge } from "../Badge";
import { ConfirmDialog } from "../ConfirmDialog";
import { Modal } from "../Modal";
import { BannerContent, type BannerSeverity } from "../BannerStack";
import { useI18n } from "../../lib/i18n";
import { useToast } from "../../context/ToastContext";
import {
  useRestartServices,
  useUpdateServiceRestartSkipPatterns,
  type System,
} from "../../lib/systems";
import {
  DEFAULT_SERVICE_RESTART_SKIP_PATTERNS,
  MAX_SERVICES_PER_RESTART,
  countServicesNeedingRestart,
  isNeedrestartProblem,
  isServiceSkipped,
  listRestartableProcessNames,
  normalizeServiceSkipPatterns,
  resolveServiceSkipPatterns,
  type ServiceRestartInfo,
  type ServiceRestartService,
} from "../../../shared/service-restart";

function describeProcesses(service: ServiceRestartService): string {
  const byName = new Map<string, number[]>();
  for (const process of service.processes) {
    const name = process.comm || "?";
    byName.set(name, [...(byName.get(name) ?? []), process.pid]);
  }
  return [...byName.entries()]
    .map(([name, pids]) => `${name} (${pids.slice(0, 3).join(", ")}${pids.length > 3 ? ", …" : ""})`)
    .join(", ");
}

function hasRestartFindings(info: ServiceRestartInfo): boolean {
  return info.services.length > 0 || info.managerNeedsReexec || info.otherProcesses.length > 0;
}

/** How prominent the panel is, or null when it shows nothing. */
export function getServiceRestartPanelSeverity(
  system: Pick<System, "serviceRestartInfo" | "serviceRestartSkipPatterns">,
): Extract<BannerSeverity, "warning" | "info"> | null {
  const info = system.serviceRestartInfo;
  if (!info) return null;
  if (hasRestartFindings(info)) {
    const skipPatterns = resolveServiceSkipPatterns(system.serviceRestartSkipPatterns);
    return countServicesNeedingRestart(info, skipPatterns) > 0 ? "warning" : "info";
  }
  if (info.stale === true) return "warning";
  return isNeedrestartProblem(info.needrestart) ? "info" : null;
}

/**
 * Changes when the panel has something new to say, so a dismissed panel shows
 * again. The lowest process ID tells a service that was restarted and needs it
 * again from one that still waits, without reacting to its worker processes.
 */
export function getServiceRestartPanelSignature(info: ServiceRestartInfo): string {
  return JSON.stringify([
    info.services
      .map((service) => [service.unit, Math.min(...service.processes.map((process) => process.pid), Infinity)].join(":"))
      .sort(),
    info.managerNeedsReexec,
    // Without a known init system these are the host's daemons, so a new one counts.
    info.init === "other" ? listRestartableProcessNames(info, []) : info.otherProcesses.length > 0,
    info.stale === true,
    isNeedrestartProblem(info.needrestart) ? info.needrestart : null,
  ]);
}

/**
 * Lists services that still run replaced binaries or libraries and restarts
 * the selected ones. Services on the skip list are shown but not preselected.
 */
export function ServiceRestartPanel({
  system,
  readOnly,
  restartAllowed = true,
  busy,
}: {
  system: System;
  readOnly: boolean;
  /** False on a read-only system: services are listed, but cannot be restarted from here. */
  restartAllowed?: boolean;
  /** Another operation is running on this system. */
  busy: boolean;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  // The built-in restart script supports systemd, OpenRC, and procd; needrestart
  // can also report SysV services, which stay listed but are not selectable.
  const initSupported = system.serviceRestartInfo?.init !== "other" || system.serviceRestartCustomScript === true;
  const canRestart = !readOnly && restartAllowed && initSupported;
  const restartServices = useRestartServices();
  const updateSkipPatterns = useUpdateServiceRestartSkipPatterns();
  const info = system.serviceRestartInfo;
  const skipPatterns = resolveServiceSkipPatterns(system.serviceRestartSkipPatterns);
  const services = info?.services ?? [];
  const restartable = useMemo(
    () => services.filter((service) => !isServiceSkipped(service.unit, skipPatterns)).map((service) => service.unit),
    [services, skipPatterns],
  );
  // The API accepts a limited number of services per request, so preselect no more.
  const restartableKey = restartable.slice(0, MAX_SERVICES_PER_RESTART).join("\n");
  const [selected, setSelected] = useState<Set<string>>(() => new Set(restartableKey ? restartableKey.split("\n") : []));
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [skipListOpen, setSkipListOpen] = useState(false);
  const [skipListDraft, setSkipListDraft] = useState("");
  // Skipped services are rarely restarted, so keep them out of the way by default.
  const [showSkipped, setShowSkipped] = useState(false);

  // A new scan or skip list resets the selection to the restartable services.
  useEffect(() => {
    setSelected(new Set(restartableKey ? restartableKey.split("\n") : []));
  }, [restartableKey]);

  if (!info) return null;
  const restarting = restartServices.isPending || system.activeOperation?.type === "restart_services";
  // After a restart whose follow-up scan did not finish, the list needs a refresh first.
  const stale = info.stale === true;
  const hasFindings = hasRestartFindings(info);
  const needrestartProblem = isNeedrestartProblem(info.needrestart) ? info.needrestart : null;
  const needrestartNote = needrestartProblem
    ? t(`pages.systemDetail.serviceRestart.needrestart.${needrestartProblem}`)
    : null;

  // An incomplete scan has its own warning on the system page.
  if (!hasFindings) {
    if (!stale && needrestartNote) {
      return <BannerContent icon="warning"><p>{needrestartNote}</p></BannerContent>;
    }
    // Every listed service restarted, but the check afterwards did not finish:
    // the host may still need restarts, so ask for a refresh instead of hiding.
    if (!stale) return null;
    return (
      <BannerContent icon="warning" title={t("pages.systemDetail.serviceRestart.staleTitle")}>
        <p>{t("pages.systemDetail.serviceRestart.staleDescription")}</p>
      </BannerContent>
    );
  }

  const selectedUnits = services.map((service) => service.unit).filter((unit) => selected.has(unit));
  const selectionFull = selectedUnits.length >= MAX_SERVICES_PER_RESTART;
  const toggle = (unit: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(unit)) next.delete(unit);
      else if (next.size < MAX_SERVICES_PER_RESTART) next.add(unit);
      return next;
    });
  };

  const restartableServices = services.filter((service) => !isServiceSkipped(service.unit, skipPatterns));
  const skippedServices = services.filter((service) => isServiceSkipped(service.unit, skipPatterns));

  const renderService = (service: ServiceRestartService, skipped: boolean) => (
    <li key={service.unit} className="flex items-start gap-3 px-4 py-2">
      {canRestart && (
        <input
          type="checkbox"
          className="mt-0.5 shrink-0"
          checked={selected.has(service.unit)}
          disabled={restarting || stale || (selectionFull && !selected.has(service.unit))}
          onChange={() => toggle(service.unit)}
          aria-label={service.unit}
        />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <code className="font-mono text-xs text-slate-800 dark:text-slate-100 break-all">{service.unit}</code>
          {skipped && (
            <span title={t("pages.systemDetail.serviceRestart.skippedHint")}>
              <Badge variant="muted" small>{t("pages.systemDetail.serviceRestart.skipped")}</Badge>
            </span>
          )}
        </div>
        {service.needrestartOnly ? (
          <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            {t("pages.systemDetail.serviceRestart.needrestartOnly")}
          </div>
        ) : (
          <div
            className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 break-all"
            title={service.files.join("\n")}
          >
            {describeProcesses(service)}
            {service.files[0] ? ` · ${service.files[0]}${service.files.length > 1 ? " …" : ""}` : ""}
          </div>
        )}
      </div>
    </li>
  );

  const handleRestart = () => {
    setConfirmOpen(false);
    restartServices.mutate({ id: system.id, services: selectedUnits }, {
      onSuccess: (result) => addToast(
        result.status === "success" ? t("pages.systemDetail.serviceRestart.toastRestarted") : result.message,
        result.status === "success" ? "success" : result.status === "failed" ? "danger" : "info",
      ),
      onError: (error: Error) => addToast(error.message, "danger"),
    });
  };

  const openSkipList = () => {
    setSkipListDraft(skipPatterns.join("\n"));
    setSkipListOpen(true);
  };

  const saveSkipList = (patterns: string[] | null) => {
    updateSkipPatterns.mutate({ id: system.id, patterns }, {
      onSuccess: () => {
        setSkipListOpen(false);
        addToast(t("pages.systemDetail.serviceRestart.toastSkipListSaved"), "success");
      },
      onError: (error: Error) => addToast(error.message, "danger"),
    });
  };

  const handleSaveSkipList = () => {
    const normalized = normalizeServiceSkipPatterns(skipListDraft.split("\n"));
    if ("error" in normalized) {
      addToast(normalized.error, "danger");
      return;
    }
    saveSkipList(normalized.patterns);
  };

  return (
    <div className="text-sm">
      <BannerContent
        icon="warning"
        title={restartable.length > 0
          ? t("pages.systemDetail.serviceRestart.title", { count: restartable.length })
          : t("pages.systemDetail.serviceRestart.titleNoneRestartable")}
        actions={!readOnly && (
          <>
            <button
              onClick={openSkipList}
              disabled={updateSkipPatterns.isPending}
              className="px-3 py-1 text-xs font-medium rounded-lg border border-current/30 bg-white/70 dark:bg-slate-900/30 hover:bg-white dark:hover:bg-slate-900/50 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {t("pages.systemDetail.serviceRestart.editSkipList")}
            </button>
            {canRestart && services.length > 0 && (
              <button
                onClick={() => setConfirmOpen(true)}
                disabled={restarting || busy || stale || selectedUnits.length === 0}
                className="px-3 py-1 text-xs font-medium rounded-lg bg-amber-600 hover:bg-amber-700 text-white transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {restarting ? (
                  <span className="flex items-center gap-1.5">
                    <span className="spinner spinner-sm" />
                    {t("pages.systemDetail.serviceRestart.restarting")}
                  </span>
                ) : t("pages.systemDetail.serviceRestart.restartSelected", { count: selectedUnits.length })}
              </button>
            )}
          </>
        )}
      >
        <p>{t("pages.systemDetail.serviceRestart.description")}</p>
      </BannerContent>

      {restartableServices.length > 0 && (
        <ul className="border-t border-current/15 divide-y divide-current/10">
          {restartableServices.map((service) => renderService(service, false))}
        </ul>
      )}

      {skippedServices.length > 0 && (
        <div className="border-t border-current/15">
          <button
            type="button"
            onClick={() => setShowSkipped((current) => !current)}
            aria-expanded={showSkipped}
            className="flex w-full items-center gap-2 px-4 py-2 text-left text-xs text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
          >
            <svg
              className={`h-4 w-4 shrink-0 transition-transform ${showSkipped ? "" : "-rotate-90"}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="m6 9 6 6 6-6" />
            </svg>
            <span title={t("pages.systemDetail.serviceRestart.skippedHint")}>
              {t("pages.systemDetail.serviceRestart.skippedServices", { count: skippedServices.length })}
            </span>
          </button>
          {showSkipped && (
            <ul className="border-t border-current/10 divide-y divide-current/10">
              {skippedServices.map((service) => renderService(service, true))}
            </ul>
          )}
        </div>
      )}

      {(info.managerNeedsReexec || info.otherProcesses.length > 0 || stale || needrestartNote
        || (!initSupported && services.length > 0)
        || (canRestart && services.length > MAX_SERVICES_PER_RESTART)) && (
        <div className="border-t border-current/15 px-4 py-2 space-y-1 text-xs text-slate-600 dark:text-slate-300">
          {stale && <p className="font-medium">{t("pages.systemDetail.serviceRestart.staleList")}</p>}
          {!initSupported && services.length > 0 && <p>{t("pages.systemDetail.serviceRestart.unsupportedInit")}</p>}
          {needrestartNote && <p>{needrestartNote}</p>}
          {canRestart && services.length > MAX_SERVICES_PER_RESTART && (
            <p>{t("pages.systemDetail.serviceRestart.selectionLimit", { max: MAX_SERVICES_PER_RESTART })}</p>
          )}
          {info.managerNeedsReexec && (
            <p>
              {info.init === "systemd"
                ? t("pages.systemDetail.serviceRestart.managerReexec")
                : t("pages.systemDetail.serviceRestart.managerReboot")}
            </p>
          )}
          {info.otherProcesses.length > 0 && (
            <p>
              {t("pages.systemDetail.serviceRestart.otherProcesses", {
                count: info.otherProcesses.length,
                names: [...new Set(info.otherProcesses.map((process) => process.comm || String(process.pid)))].slice(0, 8).join(", "),
              })}
            </p>
          )}
        </div>
      )}

      {/* Outside the panel, so an open dialog stays when the page shows another banner. */}
      {(confirmOpen || skipListOpen) && createPortal(
        <>
          <ConfirmDialog
            open={confirmOpen}
            onClose={() => setConfirmOpen(false)}
            onConfirm={handleRestart}
            title={t("pages.systemDetail.serviceRestart.confirmTitle")}
            message={t("pages.systemDetail.serviceRestart.confirmMessage", {
              count: selectedUnits.length,
              systemName: system.name,
            })}
            confirmLabel={t("pages.systemDetail.serviceRestart.restart")}
            danger
            loading={restarting}
          >
            <ul className="max-h-48 overflow-y-auto rounded-lg border border-border px-3 py-2 font-mono text-xs space-y-0.5">
              {selectedUnits.map((unit) => (
                <li key={unit} className="flex items-center gap-2">
                  <span className="break-all">{unit}</span>
                  {isServiceSkipped(unit, skipPatterns) && (
                    <Badge variant="warning" small>{t("pages.systemDetail.serviceRestart.skipped")}</Badge>
                  )}
                </li>
              ))}
            </ul>
          </ConfirmDialog>

          <Modal
            open={skipListOpen}
            onClose={() => setSkipListOpen(false)}
            title={t("pages.systemDetail.serviceRestart.skipListTitle")}
          >
            <p className="mb-3 text-sm text-slate-600 dark:text-slate-300">
              {t("pages.systemDetail.serviceRestart.skipListDescription")}
            </p>
            {system.serviceRestartSkipPatterns === null && (
              <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
                {t("pages.systemDetail.serviceRestart.skipListUsingDefaults")}
              </p>
            )}
            <textarea
              value={skipListDraft}
              onChange={(event) => setSkipListDraft(event.target.value)}
              rows={12}
              spellCheck={false}
              className="w-full rounded-lg border border-border bg-white dark:bg-slate-900 px-3 py-2 font-mono text-xs"
            />
            <div className="mt-4 flex flex-wrap justify-end gap-3">
              <button
                onClick={() => {
                  setSkipListDraft(DEFAULT_SERVICE_RESTART_SKIP_PATTERNS.join("\n"));
                  saveSkipList(null);
                }}
                disabled={updateSkipPatterns.isPending}
                className="mr-auto px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
              >
                {t("pages.systemDetail.serviceRestart.resetToDefaults")}
              </button>
              <button
                onClick={() => setSkipListOpen(false)}
                className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={handleSaveSkipList}
                disabled={updateSkipPatterns.isPending}
                className="px-4 py-2 text-sm rounded-lg text-white bg-blue-600 hover:bg-blue-700 transition-colors disabled:opacity-50"
              >
                {updateSkipPatterns.isPending ? <span className="spinner spinner-sm" /> : t("common.save")}
              </button>
            </div>
          </Modal>
        </>,
        document.body,
      )}
    </div>
  );
}
