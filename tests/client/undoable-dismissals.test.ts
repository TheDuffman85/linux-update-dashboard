import { describe, expect, test, vi } from "vitest";
import type { ToastOptions } from "../../client/context/ToastContext";
import { createUndoableDismissals } from "../../client/lib/undoable-dismissals";

function setup() {
  const toasts = new Map<string, { message: string; type?: string; options?: ToastOptions }>();
  let hidden: string[] = [];
  let nextId = 0;
  const removeToast = (id: string) => {
    const toast = toasts.get(id);
    toasts.delete(id);
    toast?.options?.onClose?.();
  };
  const dismissals = createUndoableDismissals({
    addToast: (message, type, options) => {
      const id = String(nextId++);
      toasts.set(id, { message, type, options });
      return id;
    },
    removeToast,
    updateHiddenKeys: (update) => { hidden = update(hidden); },
  });
  return {
    ...dismissals,
    dismissBanner: (key: string, save: () => unknown) =>
      dismissals.dismiss({ key, message: `${key} dismissed`, undoLabel: "Undo", save }),
    /** Like Toast, which runs the action and then closes. */
    undo: () => {
      const [id, toast] = [...toasts][0];
      toast.options?.actions?.[0].onClick();
      removeToast(id);
    },
    closeToast: () => removeToast([...toasts.keys()][0]),
    messages: () => [...toasts.values()].map((toast) => toast.message),
    hidden: () => hidden,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

describe("undoable dismissals", () => {
  test("hides the banner at once and saves when the toast closes", async () => {
    const page = setup();
    let finishSaving = () => {};
    const save = vi.fn(() => new Promise<void>((resolve) => { finishSaving = resolve; }));
    page.dismissBanner("reboot", save);
    expect(page.hidden()).toEqual(["reboot"]);
    expect(save).not.toHaveBeenCalled();

    page.closeToast();
    expect(save).toHaveBeenCalledOnce();
    await settle();
    // Stays hidden until the saved state hides it.
    expect(page.hidden()).toEqual(["reboot"]);
    finishSaving();
    await settle();
    expect(page.hidden()).toEqual([]);
  });

  test("undo shows the banner again without saving", async () => {
    const page = setup();
    const save = vi.fn();
    page.dismissBanner("reboot", save);
    page.undo();
    await settle();
    expect(page.hidden()).toEqual([]);
    page.flush();
    expect(save).not.toHaveBeenCalled();
  });

  test("the next dismissal saves the one before, so only the last can be undone", async () => {
    const page = setup();
    const saveFirst = vi.fn();
    const saveSecond = vi.fn();
    page.dismissBanner("reboot", saveFirst);
    page.dismissBanner("root-user", saveSecond);
    expect(saveFirst).toHaveBeenCalledOnce();
    expect(page.messages()).toEqual(["root-user dismissed"]);

    page.undo();
    await settle();
    expect(saveSecond).not.toHaveBeenCalled();
    expect(page.hidden()).toEqual([]);
  });

  test("flush saves the last dismissal once", async () => {
    const page = setup();
    const save = vi.fn();
    page.dismissBanner("reboot", save);
    page.flush();
    page.flush();
    expect(save).toHaveBeenCalledOnce();
    expect(page.messages()).toEqual([]);
  });

  test("shows the banner and the error when saving fails", async () => {
    const page = setup();
    page.dismissBanner("reboot", () => Promise.reject(new Error("No connection")));
    page.closeToast();
    await settle();
    expect(page.hidden()).toEqual([]);
    expect(page.messages()).toEqual(["No connection"]);
  });
});
