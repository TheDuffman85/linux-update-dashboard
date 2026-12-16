import { useEffect, useState } from "react";
import { useToast, type ToastOptions, type ToastType } from "../context/ToastContext";

interface UndoableDismissalsOptions {
  addToast: (message: string, type?: ToastType, options?: ToastOptions) => string;
  removeToast: (id: string) => void;
  updateHiddenKeys: (update: (keys: string[]) => string[]) => void;
}

/**
 * Hides a dismissed banner at once, but saves the dismissal only when its toast
 * closes. Until then the toast can undo it. Only the last dismissal can be
 * undone, since the next one saves it.
 */
export function createUndoableDismissals({ addToast, removeToast, updateHiddenKeys }: UndoableDismissalsOptions) {
  let toastId: string | null = null;

  /** Saves the dismissal that could still be undone, if there is one. */
  function flush() {
    if (toastId !== null) removeToast(toastId);
  }

  function dismiss({ key, message, undoLabel, save }: {
    key: string;
    message: string;
    undoLabel: string;
    save: () => unknown;
  }) {
    flush();
    let undone = false;
    updateHiddenKeys((keys) => [...keys, key]);
    toastId = addToast(message, "success", {
      actions: [{ label: undoLabel, onClick: () => { undone = true; } }],
      // Runs when the toast times out, is closed, or after its undo button was clicked.
      onClose: async () => {
        toastId = null;
        try {
          if (!undone) await save();
        } catch (error) {
          addToast((error as Error).message, "danger");
        }
        // By now a saved dismissal hides the banner itself; after an undo or a failure it shows again.
        updateHiddenKeys((keys) => keys.filter((hidden) => hidden !== key));
      },
    });
  }

  return { dismiss, flush };
}

/** Undoable dismissals of one page. Leaving the page saves the last one. */
export function useUndoableDismissals() {
  const { addToast, removeToast } = useToast();
  const [hiddenKeys, setHiddenKeys] = useState<string[]>([]);
  const [{ dismiss, flush }] = useState(() =>
    createUndoableDismissals({ addToast, removeToast, updateHiddenKeys: setHiddenKeys }));

  useEffect(() => {
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [flush]);

  return { hiddenKeys, dismiss, flush };
}
