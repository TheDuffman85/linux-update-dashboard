import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { Modal } from "../Modal";
import { useI18n } from "../../lib/i18n";
import { useScripts, type ScriptDefinition } from "../../lib/scripts";
import {
  useSystems,
  useUpdateDashboardGroupScripts,
  type DashboardGroup,
  type DashboardGroupScriptAssignment,
} from "../../lib/systems";
import { useToast } from "../../context/ToastContext";

export interface GroupScriptsTargetSystem {
  id: number;
  name: string;
  readOnly?: number;
  dashboardGroupId?: number | null;
}

interface PhaseState {
  scriptId: string;
  /** A system ID, ALL_SYSTEMS, or empty while none is chosen. */
  systemId: string;
}

/** The "Runs on" choice for running the script on each of the group's systems in the batch. */
const ALL_SYSTEMS = "all";

const inputClass =
  "w-full rounded-lg border border-border bg-white px-3 py-2 text-sm outline-none transition-colors focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 dark:bg-slate-900";

function toPhaseState(group: DashboardGroup | null, phase: "pre" | "post"): PhaseState {
  const scriptId = phase === "pre" ? group?.preUpgradeScriptId : group?.postUpgradeScriptId;
  const systemId = phase === "pre" ? group?.preUpgradeSystemId : group?.postUpgradeSystemId;
  const allSystems = (phase === "pre" ? group?.preUpgradeAllSystems : group?.postUpgradeAllSystems) === 1;
  return {
    scriptId: scriptId ?? "",
    systemId: allSystems ? ALL_SYSTEMS : systemId ? String(systemId) : "",
  };
}

function toAssignment(state: PhaseState): DashboardGroupScriptAssignment | null {
  if (!state.scriptId || !state.systemId) return null;
  if (state.systemId === ALL_SYSTEMS) return { scriptId: state.scriptId, allSystems: true };
  return { scriptId: state.scriptId, systemId: Number(state.systemId) };
}

/** A phase is incomplete when only one of script and system is chosen. */
function isIncomplete(state: PhaseState): boolean {
  return !!state.scriptId !== !!state.systemId;
}

export function GroupScriptsModal({
  group,
  scripts,
  systems,
  saving,
  onClose,
  onSave,
}: {
  group: DashboardGroup | null;
  scripts: ScriptDefinition[];
  systems: GroupScriptsTargetSystem[];
  saving: boolean;
  onClose: () => void;
  onSave: (input: {
    preUpgrade: DashboardGroupScriptAssignment | null;
    postUpgrade: DashboardGroupScriptAssignment | null;
  }) => void;
}) {
  const { t } = useI18n();
  const [pre, setPre] = useState<PhaseState>(() => toPhaseState(group, "pre"));
  const [post, setPost] = useState<PhaseState>(() => toPhaseState(group, "post"));

  useEffect(() => {
    if (!group) return;
    setPre(toPhaseState(group, "pre"));
    setPost(toPhaseState(group, "post"));
  }, [group]);

  const preScripts = useMemo(
    () => scripts.filter((script) => script.type === "system" && script.operation === "pre_upgrade"),
    [scripts],
  );
  const postScripts = useMemo(
    () => scripts.filter((script) => script.type === "system" && script.operation === "post_upgrade"),
    [scripts],
  );
  // Systems of the group come first, since the script usually runs on one of them.
  const targetSystems = useMemo(
    () =>
      systems
        .filter((system) => system.readOnly !== 1)
        .sort((a, b) => {
          const aInGroup = a.dashboardGroupId === group?.id ? 0 : 1;
          const bInGroup = b.dashboardGroupId === group?.id ? 0 : 1;
          return aInGroup - bInGroup || a.name.localeCompare(b.name) || a.id - b.id;
        }),
    [systems, group?.id],
  );

  const incomplete = isIncomplete(pre) || isIncomplete(post);
  const noScripts = preScripts.length === 0 && postScripts.length === 0;

  const renderPhase = (
    phase: "pre" | "post",
    state: PhaseState,
    setState: (next: PhaseState) => void,
    options: ScriptDefinition[],
  ) => {
    const scriptLabel = phase === "pre"
      ? t("pages.dashboard.groupScriptsPreUpgrade")
      : t("pages.dashboard.groupScriptsPostUpgrade");
    return (
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium text-slate-700 dark:text-slate-200">{scriptLabel}</legend>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {phase === "pre"
            ? t("pages.dashboard.groupScriptsPreUpgradeHelp")
            : t("pages.dashboard.groupScriptsPostUpgradeHelp")}
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs text-slate-500 dark:text-slate-400">
              {t("pages.dashboard.groupScriptsScript")}
            </span>
            <select
              data-group-script-select={phase}
              value={state.scriptId}
              onChange={(event) => setState({ ...state, scriptId: event.target.value })}
              className={inputClass}
            >
              <option value="">{t("pages.dashboard.groupScriptsNone")}</option>
              {options.map((script) => (
                <option key={script.id} value={script.id}>
                  {script.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-slate-500 dark:text-slate-400">
              {t("pages.dashboard.groupScriptsRunsOn")}
            </span>
            <select
              data-group-script-system={phase}
              value={state.systemId}
              onChange={(event) => setState({ ...state, systemId: event.target.value })}
              className={inputClass}
            >
              <option value="">{t("pages.dashboard.groupScriptsChooseSystem")}</option>
              <option value={ALL_SYSTEMS}>{t("pages.dashboard.groupScriptsAllSystems")}</option>
              {targetSystems.map((system) => (
                <option key={system.id} value={String(system.id)}>
                  {system.dashboardGroupId === group?.id
                    ? system.name
                    : t("pages.dashboard.groupScriptsOtherGroupSystem", { name: system.name })}
                </option>
              ))}
            </select>
          </label>
        </div>
        {state.systemId === ALL_SYSTEMS && (
          <p data-group-script-all-systems-help={phase} className="text-xs text-slate-500 dark:text-slate-400">
            {phase === "pre"
              ? t("pages.dashboard.groupScriptsAllSystemsPreHelp")
              : t("pages.dashboard.groupScriptsAllSystemsPostHelp")}
          </p>
        )}
      </fieldset>
    );
  };

  return (
    <Modal
      open={!!group}
      onClose={onClose}
      title={t("pages.dashboard.groupScriptsTitle", { name: group?.name ?? "" })}
    >
      <div className="space-y-5">
        <p className="text-sm text-slate-600 dark:text-slate-300">{t("pages.dashboard.groupScriptsDescription")}</p>
        {noScripts && (
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {t("pages.dashboard.groupScriptsNoScripts")}{" "}
            <Link to="/scripts" className="text-blue-600 hover:underline dark:text-blue-400">
              {t("pages.dashboard.groupScriptsOpenScripts")}
            </Link>
          </p>
        )}
        {renderPhase("pre", pre, setPre, preScripts)}
        {renderPhase("post", post, setPost, postScripts)}
        {incomplete && (
          <p className="text-sm text-red-600 dark:text-red-400">{t("pages.dashboard.groupScriptsIncomplete")}</p>
        )}
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-lg border border-border px-4 py-2 text-sm transition-colors hover:bg-slate-50 dark:hover:bg-slate-700 sm:w-auto"
          >
            {t("pages.dashboard.cancel")}
          </button>
          <button
            type="button"
            data-group-scripts-save
            onClick={() => onSave({ preUpgrade: toAssignment(pre), postUpgrade: toAssignment(post) })}
            disabled={incomplete || saving}
            className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm text-white transition-colors hover:bg-blue-700 disabled:opacity-50 sm:w-auto"
          >
            {t("pages.dashboard.save")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Loads the scripts and systems to choose from, so mount it only while it is open. */
export function GroupScriptsDialog({ group, onClose }: { group: DashboardGroup; onClose: () => void }) {
  const { data: scriptData } = useScripts();
  const { data: systems } = useSystems();
  const updateGroupScripts = useUpdateDashboardGroupScripts();
  const { addToast } = useToast();
  const { t } = useI18n();
  return (
    <GroupScriptsModal
      group={group}
      scripts={scriptData?.scripts ?? []}
      systems={systems ?? []}
      saving={updateGroupScripts.isPending}
      onClose={onClose}
      onSave={(input) =>
        updateGroupScripts.mutate(
          { groupId: group.id, ...input },
          {
            onSuccess: () => {
              addToast(t("pages.dashboard.groupScriptsSaved"), "success");
              onClose();
            },
            onError: (error) => addToast(error.message, "danger"),
          },
        )
      }
    />
  );
}
