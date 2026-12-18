import type { ReactNode } from "react";
import { useMenuButton } from "../hooks/useMenuButton";

export interface UpgradeMenuItem {
  key: string | number;
  label: string;
  onSelect: () => void;
  title?: string;
  danger?: boolean;
  disabled?: boolean;
}

/** Stands for updates to install: on the upgrade buttons and the dashboard's "Need Updates" count. */
export const UPGRADE_ICON_PATH = "M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4";

/** The label of an upgrade button. Phones show only the icon. */
export function UpgradeLabel({ label }: { label: string }) {
  return (
    <span className="flex items-center justify-center gap-1.5">
      <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" aria-hidden="true">
        <path d={UPGRADE_ICON_PATH} />
      </svg>
      <span className="max-sm:sr-only">{label}</span>
    </span>
  );
}

/**
 * The upgrade button of a system, a group or the whole dashboard: upgrade on the left,
 * a menu with the other maintenance actions on the right.
 */
export function UpgradeMenuButton({
  label,
  title = label,
  onUpgrade,
  upgradeDisabled = false,
  menuLabel,
  menuDisabled = false,
  items,
  extraItems = [],
  extraItemsLabel,
}: {
  label: string;
  /** Names what is upgraded when the label alone does not. */
  title?: string;
  onUpgrade: () => void;
  upgradeDisabled?: boolean;
  menuLabel: string;
  menuDisabled?: boolean;
  items: UpgradeMenuItem[];
  /** Further actions, listed below the others under their own heading. */
  extraItems?: UpgradeMenuItem[];
  extraItemsLabel?: string;
}) {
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

  const renderItem = (item: UpgradeMenuItem, className = ""): ReactNode => (
    <button
      key={item.key}
      type="button"
      role="menuitem"
      tabIndex={-1}
      title={item.title}
      disabled={item.disabled}
      onClick={() => {
        // The chosen item goes with the menu: hand the focus to the trigger first, so
        // the dialog it opens returns it there when it closes.
        closeAndFocusTrigger();
        item.onSelect();
      }}
      className={`w-full truncate px-3 py-2 text-sm text-start transition-colors focus-visible:-outline-offset-2 disabled:opacity-50 ${
        item.danger
          ? "text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20"
          : "text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
      } ${className}`}
    >
      {item.label}
    </button>
  );

  return (
    <div className="relative shrink-0" ref={containerRef}>
      <div className="flex">
        <button
          type="button"
          onClick={onUpgrade}
          disabled={upgradeDisabled}
          title={title}
          aria-label={title === label ? undefined : title}
          className="h-[34px] px-2 sm:px-3 text-sm rounded-s-lg border border-transparent bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50 whitespace-nowrap"
        >
          <UpgradeLabel label={label} />
        </button>
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen((value) => !value)}
          onKeyDown={handleTriggerKeyDown}
          disabled={menuDisabled}
          title={menuLabel}
          aria-label={menuLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          className="h-[34px] px-1.5 text-sm rounded-e-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50 border-s border-blue-500"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
      </div>
      {open && (
        <div
          ref={listRef}
          role="menu"
          aria-label={menuLabel}
          onKeyDown={handleMenuKeyDown}
          className="absolute end-0 mt-1 w-56 max-h-[70vh] overflow-y-auto bg-white dark:bg-slate-800 border border-border rounded-lg shadow-lg z-10"
        >
          {items.map((item, index) => renderItem(item, index > 0 ? "border-t border-border" : ""))}
          {extraItems.length > 0 && (
            <div className={items.length > 0 ? "border-t border-border" : ""} role="group" aria-label={extraItemsLabel}>
              {extraItemsLabel && (
                <div className="px-3 pt-2 pb-1 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                  {extraItemsLabel}
                </div>
              )}
              {extraItems.map((item) => renderItem(item))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
