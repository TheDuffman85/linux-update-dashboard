import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";

export type CredentialKind =
  | "usernamePassword"
  | "sshKey"
  | "certificate"
  | "secret";

export type CredentialReference =
  | {
      type: "system";
      id: number;
      name: string;
    }
  | {
      type: "packageManagerSecret";
      id: number;
      name: string;
      pkgManager: string;
      key: string;
    };

export interface CredentialSummary {
  id: number;
  name: string;
  kind: CredentialKind;
  summary: string;
  /** Whether API tokens may see this credential and use it for systems. */
  apiAccess: boolean;
  referenceCount: number;
  references: CredentialReference[];
}

export interface CredentialInput {
  name: string;
  kind: CredentialKind;
  payload: Record<string, string>;
  apiAccess: boolean;
}

export interface CredentialDetail extends CredentialSummary {
  payload: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export function useCredentials(filters?: {
  kind?: CredentialKind;
}) {
  const params = new URLSearchParams();
  if (filters?.kind) params.set("kind", filters.kind);
  const query = params.toString();

  return useQuery({
    queryKey: ["credentials", filters?.kind ?? null],
    queryFn: () =>
      apiFetch<{ credentials: CredentialSummary[] }>(
        `/credentials${query ? `?${query}` : ""}`
      ).then((r) => r.credentials),
  });
}

export function useCredential(id: number | null) {
  return useQuery({
    queryKey: ["credential", id],
    enabled: id !== null,
    queryFn: () =>
      apiFetch<{ credential: CredentialDetail }>(`/credentials/${id}`).then(
        (r) => r.credential
      ),
  });
}

export function useCreateCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: CredentialInput) =>
      apiFetch<{ id: number }>("/credentials", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["credentials"] });
    },
  });
}

export function useUpdateCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...data
    }: { id: number } & Omit<CredentialInput, "kind">) =>
      apiFetch(`/credentials/${id}`, {
        method: "PUT",
        body: JSON.stringify(data),
      }),
    onSuccess: async (_data, vars) => {
      // A changed login can reach another account or host on any system using it.
      qc.removeQueries({ queryKey: ["package-info"] });
      await qc.invalidateQueries({ queryKey: ["credentials"] });
      await qc.invalidateQueries({ queryKey: ["credential", vars.id] });
      await qc.invalidateQueries({ queryKey: ["system"] });
      await qc.invalidateQueries({ queryKey: ["systems"] });
      await qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useReorderCredentials() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (credentialIds: number[]) =>
      apiFetch("/credentials/reorder", {
        method: "PUT",
        body: JSON.stringify({ credentialIds }),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["credentials"] });
    },
  });
}

export function useDeleteCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/credentials/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["credentials"] });
    },
  });
}
