/** An on/off switch, with its state as text next to it if there is room. */
export function Switch({
  checked,
  onChange,
  label,
  title,
  text,
  disabled = false,
}: {
  checked: boolean;
  onChange: () => void;
  /** What it turns on, for screen readers. */
  label: string;
  /** A tooltip, where nothing next to it says what it does. */
  title?: string;
  text?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={onChange}
      className="inline-flex shrink-0 items-center gap-2 text-xs font-medium disabled:opacity-60"
    >
      <span className={`relative w-9 h-5 rounded-full transition-colors ${checked ? "bg-blue-500" : "bg-slate-300 dark:bg-slate-600"}`}>
        <span className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-white transition-transform ${checked ? "translate-x-4" : ""}`} />
      </span>
      {text}
    </button>
  );
}
