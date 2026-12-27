import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import type { CustomPackageManagerConfigEntry } from "./package-manager-configs";
import type { OutputRule } from "../../shared/output-rules";

export type { OutputRule, OutputRuleOutcome } from "../../shared/output-rules";

export type ScriptType = "package_manager" | "system";
export type ScriptOperation =
  | "detect"
  | "check_updates"
  | "list_installed_packages"
  | "package_info"
  | "repair_issue"
  | "autoremove"
  | "upgrade_all"
  | "full_upgrade_all"
  | "upgrade_selected"
  | "system_info"
  | "service_restart_scan"
  | "needrestart_scan"
  | "reboot"
  | "restart_services"
  | "pre_upgrade"
  | "post_upgrade"
  | "custom_action";

/** Override value that opts a system out of a default upgrade script or custom action. */
export const NO_UPGRADE_SCRIPT = "none";

export interface ScriptStep {
  label: string;
  command: string;
}

export interface CustomParserConfig {
  parseStep?: number;
  updateRegex?: string;
  installedPackageRegex?: string;
  securityRegex?: string;
  keptBackRegex?: string;
  issueRegex?: string;
  issueTitle?: string;
  issueMessage?: string;
  successExitCodes?: number[];
  updatesExitCodes?: number[];
}

export interface CustomSystemInfoConfig {
  mode?: "builtin" | "sectioned";
  fieldSections?: Record<string, string>;
  rebootRequiredRegex?: string;
}

export interface ScriptDefinition {
  id: string;
  readonly: boolean;
  name: string;
  description: string | null;
  type: ScriptType;
  operation: ScriptOperation;
  pkgManager: string | null;
  isDefault?: boolean;
  steps: ScriptStep[];
  parserConfig: CustomParserConfig | null;
  systemInfoConfig: CustomSystemInfoConfig | null;
  /** Rules that classify command results. Older servers do not send them. */
  outputRules?: OutputRule[];
  sourceScriptId: string | null;
  usageCount?: number;
  usages?: ScriptUsage[];
  createdAt?: string;
  updatedAt?: string;
}

export interface ScriptUsage {
  systemId: number;
  systemName: string;
  operationKey: string;
}

export interface ScriptOperationProfile {
  operation: ScriptOperation;
  label: string;
  allowedTypes: ScriptType[];
  purpose: string;
  stepBehavior: string;
  outputConsumer: string;
  parserBehavior: string;
  exitCodeBehavior: string;
  relevantPlaceholders: string[];
  defaultStepBadge: string;
}

export interface CustomPackageManagerDefinition {
  id: number;
  builtin: boolean;
  name: string;
  label: string;
  parserConfig: CustomParserConfig | null;
  configEntries: CustomPackageManagerConfigEntry[];
  /** False when it is turned off for all systems. */
  enabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface PlaceholderHelpEntry {
  name: string;
  description: string;
  example: string;
}

export interface ScriptsResponse {
  scripts: ScriptDefinition[];
  packageManagers: CustomPackageManagerDefinition[];
  placeholders: PlaceholderHelpEntry[];
  operationProfiles?: ScriptOperationProfile[];
  /** The script "Standard" runs per operation key; null where it runs nothing. */
  standardScripts?: Record<string, string | null>;
}

/** Systems a new default does not reach, because they chose something else. */
export interface SystemsKeepingOwnChoice {
  systemsKeepingOwnChoice?: Array<{ systemId: number; systemName: string }>;
}

export interface CustomPackageManagerBundle {
  format: "ludash.custom-package-manager.v1";
  exportedAt: string;
  packageManager: {
    name: string;
    label: string;
    parserConfig: CustomParserConfig | null;
    configEntries: CustomPackageManagerConfigEntry[];
  };
  scripts: Array<{
    name: string;
    description: string | null;
    type: "package_manager";
    operation: Exclude<ScriptOperation, "system_info" | "service_restart_scan" | "needrestart_scan" | "reboot" | "restart_services" | "pre_upgrade" | "post_upgrade" | "custom_action">;
    pkgManager: string;
    isDefault: boolean;
    steps: ScriptStep[];
    parserConfig: CustomParserConfig | null;
    systemInfoConfig: null;
    outputRules?: OutputRule[];
    sourceScriptId: string | null;
  }>;
}

export interface CustomPackageManagerImportResult {
  manager: CustomPackageManagerDefinition;
  scripts: ScriptDefinition[];
  createdScripts: number;
  updatedScripts: number;
}

export function buildOperationKey(operation: ScriptOperation, pkgManager?: string | null): string {
  return pkgManager ? `${pkgManager}/${operation}` : `system/${operation}`;
}

/** Each custom action is assigned under its own key, since a system can have many. */
export function buildCustomActionKey(scriptId: string): string | null {
  const match = /^custom:([1-9][0-9]*)$/.exec(scriptId);
  return match ? `system/custom_action/${match[1]}` : null;
}

/**
 * Whether a system offers a custom action: assigned to it, or on every system
 * without the system opting out.
 */
export function isCustomActionEnabled(
  script: Pick<ScriptDefinition, "id" | "isDefault">,
  overrides: Record<string, string | null | undefined>,
): boolean {
  const key = buildCustomActionKey(script.id);
  const override = key ? overrides[key] : undefined;
  if (override === script.id) return true;
  return !!script.isDefault && override !== NO_UPGRADE_SCRIPT;
}

/**
 * Turns a custom action on or off for one system. An action on every system is on
 * unless the system opts out with "none"; any other action is on only when assigned.
 */
export function withCustomActionEnabled(
  overrides: Record<string, string>,
  script: Pick<ScriptDefinition, "id" | "isDefault">,
  enabled: boolean,
): Record<string, string> {
  const key = buildCustomActionKey(script.id);
  if (!key) return overrides;
  const next = { ...overrides };
  delete next[key];
  if (script.isDefault) {
    if (!enabled) next[key] = NO_UPGRADE_SCRIPT;
  } else if (enabled) {
    next[key] = script.id;
  }
  return next;
}

export function useScripts() {
  return useQuery({
    queryKey: ["scripts"],
    queryFn: () => apiFetch<ScriptsResponse>("/scripts"),
  });
}

export function useCreateScript() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (script: Partial<ScriptDefinition>) =>
      apiFetch<{ script: ScriptDefinition } & SystemsKeepingOwnChoice>("/scripts", {
        method: "POST",
        body: JSON.stringify(script),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scripts"] }),
  });
}

export function useUpdateScript() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...script }: Partial<ScriptDefinition> & { id: string }) =>
      apiFetch<{ script: ScriptDefinition } & SystemsKeepingOwnChoice>(`/scripts/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify(script),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scripts"] }),
  });
}

/** Switches the systems that keep their own choice for a default script's operation to Standard. */
export function useSwitchSystemsToDefault() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, systemIds }: { id: string; systemIds: number[] }) =>
      apiFetch<{ updated: number }>(`/scripts/${encodeURIComponent(id)}/switch-systems-to-default`, {
        method: "POST",
        body: JSON.stringify({ systemIds }),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["scripts"] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["system"] });
    },
  });
}

export function useDeleteScript() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch(`/scripts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scripts"] }),
  });
}

export function useCreatePackageManager() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (manager: {
      name: string;
      label: string;
      parserConfig?: CustomParserConfig | null;
      configEntries?: CustomPackageManagerConfigEntry[];
    }) =>
      apiFetch<{ manager: CustomPackageManagerDefinition }>("/scripts/package-managers", {
        method: "POST",
        body: JSON.stringify(manager),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scripts"] }),
  });
}

export function useUpdatePackageManager() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      name,
      ...manager
    }: {
      name: string;
      label: string;
      parserConfig?: CustomParserConfig | null;
      configEntries?: CustomPackageManagerConfigEntry[];
    }) =>
      apiFetch<{ manager: CustomPackageManagerDefinition }>(
        `/scripts/package-managers/${encodeURIComponent(name)}`,
        {
          method: "PUT",
          body: JSON.stringify(manager),
        },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scripts"] }),
  });
}

/** Turns a package manager on or off for all systems. */
export function useSetPackageManagerEnabled() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) =>
      apiFetch<{ manager: CustomPackageManagerDefinition }>(
        `/scripts/package-managers/${encodeURIComponent(name)}/enabled`,
        { method: "PUT", body: JSON.stringify({ enabled }) },
      ),
    onSuccess: async () => {
      // The updates, repository sources and package details shown follow the active managers.
      qc.removeQueries({ queryKey: ["package-info"] });
      await Promise.all(
        ["scripts", "systems", "system", "dashboard", "repository-sources"]
          .map((key) => qc.invalidateQueries({ queryKey: [key] })),
      );
    },
  });
}

export function useDeletePackageManager() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: string | { name: string; deleteScripts?: boolean }) => {
      const name = typeof input === "string" ? input : input.name;
      const deleteScripts = typeof input === "string" ? false : input.deleteScripts === true;
      return apiFetch(`/scripts/package-managers/${encodeURIComponent(name)}`, {
        method: "DELETE",
        body: JSON.stringify({ deleteScripts }),
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scripts"] }),
  });
}

export function useImportPackageManagerBundle() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ bundle, replace = false }: { bundle: CustomPackageManagerBundle | unknown; replace?: boolean }) =>
      apiFetch<CustomPackageManagerImportResult>(
        `/scripts/package-managers/import${replace ? "?replace=true" : ""}`,
        {
          method: "POST",
          body: JSON.stringify(bundle),
        },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scripts"] }),
  });
}

export function exportPackageManagerBundle(name: string): Promise<CustomPackageManagerBundle> {
  return apiFetch<CustomPackageManagerBundle>(
    `/scripts/package-managers/${encodeURIComponent(name)}/export`,
  );
}

export async function formatScriptCommand(command: string): Promise<string> {
  const response = await apiFetch<{ command: string }>("/scripts/format", {
    method: "POST",
    body: JSON.stringify({ command }),
  });
  return response.command;
}
