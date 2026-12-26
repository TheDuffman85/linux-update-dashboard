import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import type { AccountHolderProof } from "./oidc-link";
import type {
  TelegramAccount,
  TelegramAccountState,
  TelegramConnectStart,
  TelegramConnectState,
  TelegramSettings,
} from "../../shared/telegram";

const SETTINGS_KEY = ["telegram-settings"];
const ACCOUNT_KEY = ["account-telegram"];
const CONNECT_POLL_MS = 2_000;

/** "chat" picks where a notification goes; "account" connects the signed-in user for commands. */
export type TelegramConnectKind = "chat" | "account";

const CONNECT_PATHS: Record<TelegramConnectKind, string> = {
  chat: "/telegram/chats/connect",
  account: "/account/telegram/connect",
};

/** The page of a bot or person in Telegram. */
export function telegramUrl(username: string): string {
  return `https://t.me/${username}`;
}

/** How a Telegram account is shown, so that people can tell it from another with the same name. */
export function describeTelegramAccount(account: TelegramAccount): string {
  return account.username ? `${account.name} (@${account.username})` : account.name;
}

export function useTelegramSettings(enabled = true) {
  return useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () => apiFetch<TelegramSettings>("/telegram/settings"),
    enabled,
    // The bot can fail and recover without anybody doing something here.
    refetchInterval: (query) =>
      query.state.data?.tokenStored && query.state.data.enabled ? (query.state.data.botStatus === "ok" ? 30_000 : 10_000) : false,
  });
}

export interface TelegramSettingsChanges {
  /** An empty token removes the bot. */
  botToken?: string;
  enabled?: boolean;
  commandsEnabled?: boolean;
  upgradesEnabled?: boolean;
  accessDays?: number | null;
}

export function useUpdateTelegramSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (changes: TelegramSettingsChanges) =>
      apiFetch<TelegramSettings>("/telegram/settings", {
        method: "PUT",
        body: JSON.stringify(changes),
      }),
    onSuccess: (settings) => {
      qc.setQueryData(SETTINGS_KEY, settings);
      qc.invalidateQueries({ queryKey: ACCOUNT_KEY });
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export function useAccountTelegram() {
  return useQuery({
    queryKey: ACCOUNT_KEY,
    queryFn: () => apiFetch<TelegramAccountState>("/account/telegram"),
  });
}

function useAccountTelegramChange<T>(mutationFn: (params: T) => Promise<TelegramAccountState>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (state) => {
      qc.setQueryData(ACCOUNT_KEY, state);
      qc.invalidateQueries({ queryKey: SETTINGS_KEY });
      qc.invalidateQueries({ queryKey: ["users"] });
    },
  });
}

export function useConfirmTelegramAccount() {
  return useAccountTelegramChange(({ id, telegramUserId }: { id: string; telegramUserId: string }) =>
    apiFetch<TelegramAccountState>(`${CONNECT_PATHS.account}/${id}/confirm`, {
      method: "POST",
      body: JSON.stringify({ telegramUserId }),
    }),
  );
}

export function useUpdateTelegramLink() {
  return useAccountTelegramChange(
    ({ id, ...changes }: { id: number; allowUpgrades?: boolean; systemIds?: number[] | null }) =>
      apiFetch<TelegramAccountState>(`/account/telegram/${id}`, {
        method: "PATCH",
        body: JSON.stringify(changes),
      }),
  );
}

export function useDisconnectTelegram() {
  return useAccountTelegramChange((id: number) =>
    apiFetch<TelegramAccountState>(`/account/telegram/${id}`, { method: "DELETE" }),
  );
}

export function useStartTelegramConnect(kind: TelegramConnectKind) {
  return useMutation({
    mutationFn: (proof: AccountHolderProof | undefined) =>
      apiFetch<TelegramConnectStart>(CONNECT_PATHS[kind], {
        method: "POST",
        ...(proof ? { body: JSON.stringify(proof) } : {}),
      }),
  });
}

/** Waits for someone to press Start with a connect link. */
export function useTelegramConnectState(kind: TelegramConnectKind, id: string) {
  return useQuery({
    queryKey: ["telegram-connect", kind, id],
    queryFn: () => apiFetch<TelegramConnectState>(`${CONNECT_PATHS[kind]}/${id}`),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return !status || status === "waiting" ? CONNECT_POLL_MS : false;
    },
    // People come back from the Telegram app to a page that was in the background.
    refetchOnWindowFocus: "always",
    gcTime: 0,
  });
}

/** Makes a connect link useless once nobody waits for it any more, instead of when it expires. */
export function discardTelegramConnect(kind: TelegramConnectKind, id: string): void {
  apiFetch(`${CONNECT_PATHS[kind]}/${id}`, { method: "DELETE" }).catch(() => {});
}
