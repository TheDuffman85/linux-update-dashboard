import { useMenuButton } from "../../hooks/useMenuButton";
import { useI18n } from "../../lib/i18n";
import type { System } from "../../lib/systems";

const LINK_ICON =
  "M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1";
const CHEVRON_DOWN_ICON = "M19 9l-7 7-7-7";

function Icon({ path, className = "w-4 h-4" }: { path: string; className?: string }) {
  return (
    <svg className={`${className} shrink-0`} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={path} />
    </svg>
  );
}

const TRIGGER_CLASSES = {
  // Matches the edit button beside it on the system page.
  header:
    "flex items-center gap-1.5 px-3 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors",
  // Matches the section shortcuts beside it on a dashboard card.
  compact:
    "flex items-center gap-0.5 rounded-md p-2 text-slate-500 hover:bg-blue-50 hover:text-blue-600 dark:text-slate-400 dark:hover:bg-slate-600 dark:hover:text-blue-400 transition-colors",
};

const ITEM_CLASS =
  "w-full flex items-center gap-2 px-3 py-2 text-sm text-left transition-colors text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 focus:bg-slate-100 dark:focus:bg-slate-700 focus:outline-none";

/**
 * A menu of the custom links a system offers, each opened in a new tab. Left out
 * when the system offers none; administrators choose a system's links from the
 * edit button's menu.
 */
export function CustomLinksMenu({
  system,
  size = "header",
  align = "left",
}: {
  system: Pick<System, "id" | "name" | "customLinks">;
  /** Compact fits on a dashboard card, and names the system in its label. */
  size?: "header" | "compact";
  /** The side of the button the menu lines up with. */
  align?: "left" | "right";
}) {
  const { t } = useI18n();
  const links = system.customLinks ?? [];
  const {
    open,
    setOpen,
    containerRef,
    triggerRef,
    listRef,
    handleMenuKeyDown,
    handleTriggerKeyDown,
  } = useMenuButton();

  if (links.length === 0) return null;

  // A single link needs no menu: the button opens it directly. On the system page it
  // shows the link's name; on a dashboard card it stays an icon, named for the system.
  if (links.length === 1) {
    const [link] = links;
    if (size === "compact") {
      return (
        <a
          href={link.url}
          target="_blank"
          rel="noopener noreferrer"
          title={link.name}
          aria-label={`${system.name}: ${link.name}`}
          className={TRIGGER_CLASSES.compact}
          data-custom-links-menu
        >
          <Icon path={LINK_ICON} />
        </a>
      );
    }
    return (
      <a
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
        title={link.description ?? link.url}
        className={`${TRIGGER_CLASSES.header} min-w-0 max-w-64`}
        data-custom-links-menu
      >
        <Icon path={LINK_ICON} />
        <span className="truncate max-sm:sr-only">{link.name}</span>
      </a>
    );
  }

  const label = size === "compact"
    ? t("components.customLinksMenu.customLinksForName", { name: system.name })
    : t("components.customLinksMenu.customLinks");

  return (
    <div className="relative" ref={containerRef} data-custom-links-menu>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        onKeyDown={handleTriggerKeyDown}
        className={TRIGGER_CLASSES[size]}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Icon path={LINK_ICON} />
        {size === "header" && <span aria-hidden="true" className="max-sm:hidden">{t("components.customLinksMenu.links")}</span>}
        <Icon path={CHEVRON_DOWN_ICON} className={size === "header" ? "w-4 h-4" : "w-3 h-3"} />
      </button>
      {open && (
        <div
          ref={listRef}
          role="menu"
          aria-label={label}
          onKeyDown={handleMenuKeyDown}
          className={`absolute ${align === "left" ? "left-0" : "right-0"} mt-1 w-64 max-w-[80vw] max-h-80 overflow-y-auto bg-white dark:bg-slate-800 border border-border rounded-lg shadow-lg z-20`}
        >
          {links.map((link) => (
            <a
              key={link.id}
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              role="menuitem"
              tabIndex={-1}
              onClick={() => setOpen(false)}
              title={link.description ?? link.url}
              className={ITEM_CLASS}
            >
              <span className="truncate">{link.name}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
