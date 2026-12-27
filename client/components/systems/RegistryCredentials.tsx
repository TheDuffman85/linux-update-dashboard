import { isRegistryHost, isRegistryRef, REGISTRY_PREFIX, registryNeedsUsername, type ContainerEngine } from "../../../shared/containers";
import type { CredentialKind, CredentialSummary } from "../../lib/credentials";
import { CREDENTIAL_KIND_LABEL_KEYS } from "../../lib/credential-form";
import { useI18n } from "../../lib/i18n";

export interface RegistryLogin {
  host: string;
  credentialId: number;
}

/** A secret holds only a token, which is not enough for every registry. */
export function registryCredentialKinds(host: string): CredentialKind[] {
  return registryNeedsUsername(host) ? ["usernamePassword"] : ["usernamePassword", "secret"];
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

/** Whether the host of a row cannot be saved: it is not a host, or an earlier row has it. */
export function isInvalidRegistryRow(rows: RegistryLogin[], index: number): boolean {
  const { host } = rows[index];
  return host !== "" && (!isRegistryHost(host) || rows.findIndex((row) => row.host === host) < index);
}

export function RegistryCredentials({ rows, credentials, onChange, onCreate }: {
  rows: RegistryLogin[];
  credentials: CredentialSummary[];
  onChange: (rows: RegistryLogin[]) => void;
  onCreate: (index: number) => void;
}) {
  const { t } = useI18n();
  const choices = credentials.filter(item => item.kind === "usernamePassword" || item.kind === "secret");
  const inputClass = "min-w-0 w-full px-2 py-1.5 rounded-lg border border-border bg-white dark:bg-slate-900 text-sm";
  const update = (index: number, patch: Partial<RegistryLogin>) =>
    onChange(rows.map((row, i) => i === index ? { ...row, ...patch } : row));

  return (
    <fieldset className="ms-6 min-w-0 space-y-2">
      <legend className="text-sm text-slate-700 dark:text-slate-200">{t("components.systemForm.registryCredentials")}</legend>
      <p className="text-xs text-slate-500 dark:text-slate-400">{t("components.systemForm.registryHint")}</p>
      {rows.map(({ host, credentialId }, index) => {
        const kinds = registryCredentialKinds(host);
        const selected = choices.find(item => item.id === credentialId);
        return <div key={index} className="grid gap-2 rounded-lg border border-border p-2 sm:grid-cols-2">
          <input
            aria-label={t("components.systemForm.registryHost")}
            dir="ltr"
            placeholder="ghcr.io"
            className={inputClass}
            value={host}
            // Makes the browser point at the field on save, which also unfolds what it is in.
            ref={(input) => input?.setCustomValidity(
              isInvalidRegistryRow(rows, index) ? t("components.systemForm.invalidRegistry") : "")}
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
            {choices.map(item => (
              <option key={item.id} value={item.id} disabled={!kinds.includes(item.kind)}>
                {item.name} ({t(CREDENTIAL_KIND_LABEL_KEYS[item.kind])})
              </option>
            ))}
            {credentialId > 0 && !selected && (
              <option value={credentialId}>#{credentialId}</option>
            )}
          </select>
          {selected && !kinds.includes(selected.kind) && (
            <p role="alert" className="text-xs text-amber-700 dark:text-amber-400 sm:col-span-2">
              {t("components.systemForm.registryNeedsUsername")}
            </p>
          )}
          <div className="flex items-center justify-between gap-2 text-xs sm:col-span-2">
            <button type="button" className="text-blue-600 dark:text-blue-400 hover:underline" onClick={() => onCreate(index)}>
              {t("components.systemForm.newCredential")}
            </button>
            <button type="button" className="text-red-600 dark:text-red-400 hover:underline" onClick={() => onChange(rows.filter((_, i) => i !== index))}>
              {t("components.systemPackageManagers.remove")}
            </button>
          </div>
        </div>;
      })}
      <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-700"
        onClick={() => onChange([...rows, { host: "", credentialId: 0 }])}>
        {t("components.systemForm.addRegistry")}
      </button>
    </fieldset>
  );
}
