import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Badge } from "../Badge";
import { CopyableCodeBlock } from "../CopyableCodeBlock";
import { useI18n } from "../../lib/i18n";
import { formatScriptCommand, type ScriptDefinition, type ScriptStep } from "../../lib/scripts";
import { highlightShell } from "../../lib/shell-highlight";

function commandUsesSudo(command: string): boolean {
  return /\{\{sudo:/i.test(command) ||
    /\bsudo\s/.test(command) ||
    /\bsudo -S\b/.test(command) ||
    /command -v sudo/.test(command);
}

function scriptUsesSudo(script: ScriptDefinition): boolean {
  return script.steps.some((step) => commandUsesSudo(step.command));
}

function ShellCodeBlock({ code }: { code: string }) {
  const [displayCode, setDisplayCode] = useState(code);

  useEffect(() => {
    let cancelled = false;
    setDisplayCode(code);
    if (!code.trim()) return;

    formatScriptCommand(code)
      .then((formatted) => {
        if (!cancelled) setDisplayCode(formatted);
      })
      .catch(() => {
        if (!cancelled) setDisplayCode(code);
      });

    return () => {
      cancelled = true;
    };
  }, [code]);

  const highlighted = useMemo(() => highlightShell(displayCode), [displayCode]);
  return (
    <CopyableCodeBlock
      text={displayCode}
      className="script-code max-h-64 overflow-x-auto overflow-y-auto rounded-lg bg-slate-950 px-3 py-2 text-xs leading-5 whitespace-pre-wrap break-words"
      successMessage="pages.scripts.copiedScriptCommand"
      expandable
    >
      <code dangerouslySetInnerHTML={{ __html: highlighted }} />
    </CopyableCodeBlock>
  );
}

export function ScriptCommands({ steps }: { steps: ScriptStep[] }) {
  const { t } = useI18n();
  return (
    <div className="space-y-3 px-3 pb-4 @4xl:ps-11 @4xl:pe-4">
      {steps.map((step, index) => (
        <div key={index}>
          <div className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300 [overflow-wrap:anywhere]">
            {t("pages.scripts.stepNumberWithLabel", { step: index + 1, label: step.label })}
          </div>
          <ShellCodeBlock code={step.command} />
        </div>
      ))}
    </div>
  );
}

const rowLayout = "grid items-center gap-x-3 px-3 @4xl:grid-cols-[minmax(0,1fr)_22%_5rem_9rem] @4xl:px-4";

export function ScriptListHeader({ count }: { count: number }) {
  const { t } = useI18n();
  return (
    <div className={`${rowLayout} rounded-t-xl bg-slate-50 py-2 text-xs font-semibold text-slate-600 dark:bg-slate-900/50 dark:text-slate-300`}>
      <span className="@4xl:ps-7">{t("pages.scripts.scripts")} ({count})</span>
      <span className="hidden @4xl:block">{t("pages.scripts.operation")}</span>
      <span className="hidden text-center @4xl:block">{t("pages.scripts.steps")}</span>
      <span className="hidden text-end @4xl:block">{t("pages.scripts.actions")}</span>
    </div>
  );
}

export function ScriptRow({
  script, gridView, operation, manager, assignments, defaulting, copying,
  onToggleDefault, onCopy, onEdit, onDelete,
}: {
  script: ScriptDefinition;
  gridView: boolean;
  operation: string;
  manager?: string;
  assignments: ReactNode;
  defaulting: boolean;
  copying: boolean;
  onToggleDefault: () => void;
  onCopy: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const badges = (
    <>
      <Badge variant={script.readonly ? "muted" : "info"} small>
        {script.readonly ? t("pages.scripts.builtIn2") : t("pages.scripts.custom2")}
      </Badge>
      {script.isDefault ? (
        <Badge variant="success" small>
          {script.operation === "custom_action" ? t("pages.scripts.allSystems") : t("pages.scripts.default")}
        </Badge>
      ) : null}
      {gridView && script.pkgManager && <Badge variant="muted" small>{script.pkgManager}</Badge>}
      {scriptUsesSudo(script) ? <Badge variant="warning" small>sudo</Badge> : null}
      {script.outputRules?.length
        ? <Badge variant="muted" small>{t("pages.scripts.outputRules.count", { rules: script.outputRules.length })}</Badge>
        : null}
      {assignments}
    </>
  );
  const actions = (
    <div className={gridView
      ? "flex shrink-0 gap-2 [&>button]:p-1.5"
      : "relative flex justify-end gap-1 text-slate-600 dark:text-slate-300"
    }>
      {!script.readonly && (
        <button
          type="button"
          onClick={onToggleDefault}
          disabled={defaulting}
          className={`p-2 rounded transition-colors disabled:cursor-wait disabled:opacity-50 ${
            script.isDefault
              ? "text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/20"
              : "text-slate-400 hover:bg-slate-100 hover:text-amber-500 dark:hover:bg-slate-700"
          }`}
          title={script.operation === "custom_action"
            ? script.isDefault ? t("pages.scripts.removeFromAllSystems") : t("pages.scripts.offerOnAllSystems")
            : script.isDefault ? t("pages.scripts.clearDefaultScript") : t("pages.scripts.setAsDefaultScript")}
          aria-label={script.operation === "custom_action"
            ? script.isDefault
              ? t("pages.scripts.removeNameFromAllSystems", { name: script.name })
              : t("pages.scripts.offerNameOnAllSystems", { name: script.name })
            : script.isDefault ? t("pages.scripts.clearNameAsDefault", { name: script.name }) : t("pages.scripts.setNameAsDefault", { name: script.name })}
          aria-pressed={script.isDefault ?? false}
        >
          {defaulting ? (
            <span className="spinner spinner-sm" />
          ) : (
            <svg
              className="w-4 h-4"
              fill={script.isDefault ? "currentColor" : "none"}
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M11.48 3.5a.6.6 0 011.04 0l2.28 4.62a.6.6 0 00.45.33l5.1.74a.6.6 0 01.33 1.02l-3.69 3.6a.6.6 0 00-.17.53l.87 5.08a.6.6 0 01-.87.63l-4.56-2.4a.6.6 0 00-.56 0l-4.56 2.4a.6.6 0 01-.87-.63l.87-5.08a.6.6 0 00-.17-.53l-3.69-3.6a.6.6 0 01.33-1.02l5.1-.74a.6.6 0 00.45-.33L11.48 3.5z"
              />
            </svg>
          )}
        </button>
      )}
      <button
        type="button"
        onClick={onCopy}
        disabled={copying}
        className="p-2 rounded hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-wait transition-colors"
        title={t("pages.scripts.copyScript")}
        aria-label={`${t("pages.scripts.copyScript")} · ${script.name}`}
      >
        {copying ? (
          <span className="spinner spinner-sm" />
        ) : (
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
          </svg>
        )}
      </button>
      {!script.readonly && (
        <>
          <button
            type="button"
            onClick={onEdit}
            className="p-2 rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
            title={t("pages.scripts.editScript")}
            aria-label={`${t("pages.scripts.editScript")} · ${script.name}`}
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
            </svg>
          </button>
          <button
            type="button"
            onClick={onDelete}
            className="p-2 rounded hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors"
            title={t("pages.scripts.deleteScript")}
            aria-label={`${t("pages.scripts.deleteScript")} · ${script.name}`}
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
          </button>
        </>
      )}
    </div>
  );

  if (gridView) {
    return (
      <article className="min-w-0 rounded-xl border border-border bg-surface p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-sm font-semibold">{script.name}</h2>
              {badges}
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 [overflow-wrap:anywhere]">
              {operation} · {script.description || t("pages.scripts.noDescription")}
            </p>
          </div>
          {actions}
        </div>
        <div className="mt-4 space-y-3">
          {script.steps.map((step, index) => (
            <div key={index}>
              <div className="mb-1 text-xs font-medium text-slate-500 [overflow-wrap:anywhere]">{step.label}</div>
              <ShellCodeBlock code={step.command} />
            </div>
          ))}
        </div>
      </article>
    );
  }

  const scope = manager ?? script.pkgManager ?? t("pages.scripts.system");
  return (
    <article className="last:rounded-b-xl">
      <div className={`${rowLayout} relative grid-cols-[minmax(0,1fr)_auto] gap-y-1 py-2.5 hover:bg-slate-50 dark:hover:bg-slate-700/40`}>
        <div className="col-span-2 min-w-0 ps-7 @4xl:col-span-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {/* The button covers the summary. Positioned assignment and action controls stay above it. */}
            <h2 className="-ms-7 min-w-0 text-sm font-semibold">
              <button
                type="button"
                aria-expanded={expanded}
                aria-label={t("pages.scripts.commandsFor", { name: script.name })}
                onClick={() => setExpanded(!expanded)}
                className="flex max-w-full items-center gap-3 text-start after:absolute after:inset-0 hover:text-blue-600 dark:hover:text-blue-400"
              >
                <svg
                  className={`size-4 shrink-0 text-slate-500 transition-transform ${expanded ? "rotate-90" : "rtl:rotate-180"}`}
                  fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="m9 5 7 7-7 7" />
                </svg>
                <span className="[overflow-wrap:anywhere]">{script.name}</span>
              </button>
            </h2>
            {badges}
            <span className="text-xs text-slate-500 dark:text-slate-400 @4xl:hidden">
              {t("pages.scripts.steps")} ({script.steps.length})
            </span>
          </div>
          {script.description && (
            <p className={`mt-0.5 text-xs text-slate-500 dark:text-slate-400 ${expanded ? "[overflow-wrap:anywhere]" : "hidden truncate @lg:block"}`}>
              {script.description}
            </p>
          )}
        </div>
        <div className="ps-7 text-xs [overflow-wrap:anywhere] @4xl:ps-0">
          <span className="font-medium @4xl:block @4xl:text-sm">{operation}</span>
          <span className="text-slate-500 dark:text-slate-400">
            <span className="@4xl:hidden"> · </span>
            {scope}
          </span>
        </div>
        <span className="hidden text-center text-sm @4xl:block">{script.steps.length}</span>
        {actions}
      </div>
      {expanded && <ScriptCommands steps={script.steps} />}
    </article>
  );
}
