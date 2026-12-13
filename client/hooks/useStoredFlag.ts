import { useState } from "react";

/** A browser preference that still works in memory when storage is blocked. */
export function useStoredFlag(key: string, [on, off]: [string, string] = ["true", "false"]) {
  const [enabled, setEnabled] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem(key) === on;
    } catch {
      return false;
    }
  });

  function update(value: boolean) {
    setEnabled(value);
    try {
      window.localStorage.setItem(key, value ? on : off);
    } catch {
      // The preference still applies for this session.
    }
  }

  return [enabled, update] as const;
}
