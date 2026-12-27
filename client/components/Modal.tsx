import { useEffect, useId, useRef, type ReactNode } from "react";
import { useI18n } from "../lib/i18n";

// The overlays of the open modals. Escape only closes the one drawn on top, and the
// page stays locked from scrolling until the last one closes.
const openModals: HTMLElement[] = [];

// What opened the dialog that closed last. When one dialog replaces another in a single
// update, the new one was opened from inside the old one, which is gone by now: it gives
// the focus back to what opened the old one instead.
let lastClosedOpener: HTMLElement | null = null;

// What Tab stops at. A disclosure's <summary> counts; the content of a closed one has no
// layout boxes and is filtered out below.
const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "details > summary:first-of-type",
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function focusableIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((el) => el.getClientRects().length > 0);
}

// Every overlay is fixed at the same z-index, so the last one in the document is drawn
// on top, whichever opened first.
function topModal(): HTMLElement | undefined {
  return openModals.reduce<HTMLElement | undefined>(
    (top, el) =>
      !top || top.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING ? el : top,
    undefined,
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  dismissible = true,
  returnFocusTo = null,
  alignTop = false,
  wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  dismissible?: boolean;
  /**
   * Gets the focus back on close when nothing had it at open: say, the button that
   * opened the dialog was disabled while its data loaded, which drops the focus.
   */
  returnFocusTo?: HTMLElement | null;
  /** Keeps the top in place when the content changes its height, as with tabs. */
  alignTop?: boolean;
  /** Takes more room on desktop, for a form with several tabs. */
  wide?: boolean;
}) {
  const { t } = useI18n();
  const titleId = useId();

  // Read the latest values at keypress, so a re-render never has to re-register the modal.
  const latest = useRef({ onClose, dismissible });
  latest.current = { onClose, dismissible };
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Remember what had the focus when the dialog opened, to give it back on close. This
  // has to happen while rendering: by the time any effect runs, a field inside with
  // autoFocus has already taken the focus.
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  if (open && !wasOpenRef.current && typeof document !== "undefined") {
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : returnFocusTo;
  }
  wasOpenRef.current = open;

  useEffect(() => {
    const overlay = overlayRef.current;
    const panel = panelRef.current;
    if (!open || !overlay || !panel) return;
    let opener = openerRef.current;
    if (opener && !opener.isConnected) opener = lastClosedOpener?.isConnected ? lastClosedOpener : null;
    openModals.push(overlay);
    // Unless a field inside already took it (autoFocus), move the focus into the dialog:
    // but only when it is drawn on top, so one opening underneath never interrupts typing.
    // It goes to the body, which is what scrolls, so the arrow keys work right away.
    if (topModal() === overlay && !panel.contains(document.activeElement)) bodyRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (topModal() !== overlay) return;
      if (e.key === "Escape") {
        if (latest.current.dismissible) latest.current.onClose();
        return;
      }
      if (e.key !== "Tab") return;
      // Keep Tab inside the dialog, going round from its last control to its first.
      const focusable = focusableIn(panel);
      if (focusable.length === 0) {
        e.preventDefault();
        bodyRef.current?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const body = bodyRef.current;
      // Nothing comes before the panel, nor before the body when the header has no button.
      const atStart = active === first || active === panel || (active === body && !!body?.contains(first));
      // The body comes after the last control when only the header has one.
      const atEnd = active === last
        || (!!active && !!(last.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING));
      if (!panel.contains(active) || (e.shiftKey ? atStart : atEnd)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      openModals.splice(openModals.indexOf(overlay), 1);
      if (openModals.length === 0) document.body.style.overflow = "";
      // Only when the dialog really closed (StrictMode re-runs this effect with it still
      // shown), and the focus went down with it: never pull it from where the user moved on to.
      if (overlay.isConnected) return;
      lastClosedOpener = opener;
      const active = document.activeElement;
      if (active && active !== document.body && !overlay.contains(active)) return;
      // A dialog still open underneath gets the focus, unless the opener is inside it.
      const next = topModal();
      if (next && !(opener?.isConnected && next.contains(opener))) {
        next.querySelector<HTMLElement>(".modal-body")?.focus();
      } else if (opener?.isConnected) {
        opener.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      ref={overlayRef}
      className={`fixed inset-0 z-50 flex ${alignTop ? "items-start" : "items-center"} justify-center bg-slate-950/55 p-4`}
      onClick={(e) => e.target === e.currentTarget && dismissible && onClose()}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`bg-white dark:bg-slate-800 rounded-xl border border-border shadow-xl w-full max-w-lg md:max-w-2xl ${wide ? "lg:max-w-3xl" : ""} max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden outline-none`}
      >
        <div className="shrink-0 flex items-center justify-between gap-4 px-4 py-4 sm:px-6 border-b border-border">
          <h2 id={titleId} className="min-w-0 truncate font-semibold tracking-tight text-lg">{title}</h2>
          {dismissible ? (
            <button
              type="button"
              aria-label={t("components.modal.closeTitleModal", { title })}
              onClick={onClose}
              className="shrink-0 p-1 rounded transition-colors hover:bg-slate-100 dark:hover:bg-slate-700"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          ) : null}
        </div>
        <div ref={bodyRef} tabIndex={-1} className="modal-body min-h-0 overflow-y-auto outline-none">
          {children}
        </div>
      </div>
    </div>
  );
}
