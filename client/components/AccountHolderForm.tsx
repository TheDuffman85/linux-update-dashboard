import { useState } from "react";
import { useI18n } from "../lib/i18n";
import type { AccountHolderProof } from "../lib/oidc-link";

const inputClass =
  "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
const labelClass =
  "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";
const primaryButtonClass =
  "px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50";
const secondaryButtonClass =
  "px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50";

/** Asks for the local password and authenticator code before something about the access to an account changes. */
export function AccountHolderForm({
  idPrefix,
  totpEnabled,
  danger = false,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
}: {
  idPrefix: string;
  totpEnabled: boolean;
  danger?: boolean;
  submitLabel: string;
  busy: boolean;
  onSubmit: (proof: AccountHolderProof, onError: (message: string) => void) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [error, setError] = useState("");

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setError("");
        onSubmit({ password, ...(totpEnabled ? { totpCode } : {}) }, (message) => {
          setError(message);
          setTotpCode("");
        });
      }}
    >
      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 text-sm">
          {error}
        </div>
      )}
      <div>
        <label htmlFor={`${idPrefix}-password`} className={labelClass}>
          {t("pages.settings.currentPassword")}
        </label>
        <input
          id={`${idPrefix}-password`}
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          autoComplete="current-password"
          className={inputClass}
        />
      </div>
      {totpEnabled && (
        <div>
          <label htmlFor={`${idPrefix}-totp`} className={labelClass}>
            {t("pages.settings.authenticatorCode")}
          </label>
          <input
            id={`${idPrefix}-totp`}
            value={totpCode}
            onChange={(e) => setTotpCode(e.target.value)}
            required
            inputMode="numeric"
            autoComplete="one-time-code"
            className={inputClass}
          />
        </div>
      )}
      <div className="flex justify-end gap-3">
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className={secondaryButtonClass}
        >
          {t("pages.settings.cancel")}
        </button>
        <button
          type="submit"
          disabled={busy || !password || (totpEnabled && !totpCode)}
          className={
            danger
              ? "px-4 py-2 text-sm rounded-lg bg-red-600 hover:bg-red-700 text-white transition-colors disabled:opacity-50"
              : primaryButtonClass
          }
        >
          {busy ? <span className="spinner spinner-sm" /> : submitLabel}
        </button>
      </div>
    </form>
  );
}
