/** A switch with an explanation of what it does. */
export function FeatureToggle({
  checked,
  onChange,
  label,
  description,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description: string;
  disabled?: boolean;
}) {
  return (
    <label className={`flex items-start gap-2 ${disabled ? "opacity-60" : "cursor-pointer"}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 rounded border-border"
      />
      <span>
        <span className="block text-sm">{label}</span>
        <span className="block mt-1 text-xs text-slate-500 dark:text-slate-400">
          {description}
        </span>
      </span>
    </label>
  );
}
