import type { FullUpgradeState } from "../lib/upgrade-mode";

/** Turns full upgrades on or off, for one system or for several at once. */
export function FullUpgradeToggle({
  label,
  title,
  state,
  onToggle,
  disabled = false,
  large = false,
}: {
  label: string;
  title: string;
  state: FullUpgradeState;
  onToggle: () => void;
  disabled?: boolean;
  /** As tall as the dashboard's tool buttons, to sit beside them. */
  large?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={disabled}
      aria-pressed={state}
      title={title}
      className={`relative z-10 shrink-0 border whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        large ? "h-[38px] rounded-lg px-2 text-[13px] font-medium sm:px-3" : "rounded-md px-2.5 py-1 text-xs"
      } ${
        state === true
          ? "border-blue-600 bg-blue-600 text-white"
          : "border-border bg-white text-slate-600 hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
      }`}
    >
      {label}
    </button>
  );
}
