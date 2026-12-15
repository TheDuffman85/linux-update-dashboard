import { isRegistryHost, isRegistryRef, REGISTRY_PREFIX, type ContainerEngine } from "../../../shared/containers";
import type { CredentialSummary } from "../../lib/credentials";
import { useI18n } from "../../lib/i18n";

export interface RegistryLogin {
  host: string;
  credentialId: number;
}

export function registryLogins(engine: ContainerEngine, refs: Record<string, number> = {}): RegistryLogin[] {
  return Object.entries(refs)
    .filter(([key]) => isRegistryRef(engine, key))
    .map(([key, credentialId]) => ({ host: key.slice(REGISTRY_PREFIX.length), credentialId }));
}

/** Replace just the registry assignments, preserving custom script secrets. */
export function withRegistryLogins(refs: Record<string, number> = {}, rows: RegistryLogin[]) {
  const next = Object.fromEntries(Object.entries(refs).filter(([key]) => !key.startsWith(REGISTRY_PREFIX)));
  for (const { host, credentialId } of rows) {
    const key = REGISTRY_PREFIX + host;
    if (!isRegistryHost(host) || !credentialId || key in next) return null;
    next[key] = credentialId;
  }
  return next;
}

export function RegistryCredentials({ rows, credentials, onChange, onCreate }: {
  rows: RegistryLogin[];
  credentials: CredentialSummary[];
  onChange: (rows: RegistryLogin[]) => void;
  onCreate: (index: number) => void;
}) {
  const { t } = useI18n();
  const choices = credentials.filter(item => item.kind === "usernamePassword");
  const inputClass = "min-w-0 w-full px-2 py-1.5 rounded-lg border border-border bg-white dark:bg-slate-900 text-sm";
  const update = (index: number, patch: Partial<RegistryLogin>) =>
    onChange(rows.map((row, i) => i === index ? { ...row, ...patch } : row));

  return (
    <fieldset className="ms-6 min-w-0 space-y-2">
      <legend className="text-sm text-slate-700 dark:text-slate-200">{t("components.systemForm.registryCredentials")}</legend>
      <p className="text-xs text-slate-500 dark:text-slate-400">{t("components.systemForm.registryHint")}</p>
      {rows.map(({ host, credentialId }, index) => (
        <div key={index} className="grid gap-2 rounded-lg border border-border p-2 sm:grid-cols-2">
          <input
            aria-label={t("components.systemForm.registryHost")}
            dir="ltr"
            placeholder="ghcr.io"
            className={inputClass}
            value={host}
            onChange={event => update(index, { host: event.target.value.trim().toLowerCase() })}
            required
          />
          <select
            aria-label={t("components.systemForm.selectCredential")}
            className={inputClass}
            value={credentialId || ""}
            onChange={event => update(index, { credentialId: Number(event.target.value) })}
            required
          >
            <option value="">{t("components.systemForm.selectCredential")}</option>
            {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            {credentialId > 0 && !choices.some(item => item.id === credentialId) && (
              <option value={credentialId}>#{credentialId}</option>
            )}
          </select>
          <div className="flex items-center justify-between gap-2 text-xs sm:col-span-2">
            <button type="button" className="text-blue-600 dark:text-blue-400 hover:underline" onClick={() => onCreate(index)}>
              {t("components.systemForm.newCredential")}
            </button>
            <button type="button" className="text-red-600 dark:text-red-400 hover:underline" onClick={() => onChange(rows.filter((_, i) => i !== index))}>
              {t("components.systemPackageManagers.remove")}
            </button>
          </div>
        </div>
      ))}
      <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-700"
        onClick={() => onChange([...rows, { host: "", credentialId: 0 }])}>
        {t("components.systemForm.addRegistry")}
      </button>
    </fieldset>
  );
}
