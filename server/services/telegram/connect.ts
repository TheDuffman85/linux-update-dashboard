import { randomBytes, timingSafeEqual } from "crypto";
import type { TelegramAccount } from "../../../shared/telegram";
import type { LinkRoleSource } from "./links";

const CODE_LIFETIME_MS = 10 * 60_000;
const MAX_CODES = 200;

/** "chat" picks where a notification channel sends to; "account" connects a user for commands. */
export type ConnectKind = "chat" | "account";

interface ConnectCode {
  id: string;
  code: string;
  kind: ConnectKind;
  userId: number;
  roleSource: LinkRoleSource;
  expiresAt: number;
  account: TelegramAccount | null;
}

// In memory only: a code is useless after a restart, and the dashboard says that it expired.
const codes = new Map<string, ConnectCode>();

function prune(): void {
  for (const [id, entry] of codes) {
    if (entry.expiresAt <= Date.now()) codes.delete(id);
  }
}

export function createConnectCode(
  kind: ConnectKind,
  userId: number,
  roleSource: LinkRoleSource = "local",
): { id: string; code: string; expiresAt: number } {
  prune();
  // A new code replaces the user's earlier one.
  for (const [id, entry] of codes) {
    if (entry.userId === userId && entry.kind === kind) codes.delete(id);
  }
  if (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value!);
  const entry: ConnectCode = {
    id: randomBytes(16).toString("base64url"),
    code: randomBytes(24).toString("base64url"),
    kind,
    userId,
    roleSource,
    expiresAt: Date.now() + CODE_LIFETIME_MS,
    account: null,
  };
  codes.set(entry.id, entry);
  return { id: entry.id, code: entry.code, expiresAt: entry.expiresAt };
}

export function getConnectCode(kind: ConnectKind, userId: number, id: string): ConnectCode | null {
  prune();
  const entry = codes.get(id);
  return entry && entry.kind === kind && entry.userId === userId ? entry : null;
}

export function deleteConnectCode(id: string): void {
  codes.delete(id);
}

export function clearConnectCodes(kind?: ConnectKind): void {
  for (const [id, entry] of codes) {
    if (!kind || entry.kind === kind) codes.delete(id);
  }
}

/** Whether the bot has to listen for someone pressing Start with a code. */
export function hasOpenConnectCode(): boolean {
  prune();
  return [...codes.values()].some((entry) => !entry.account);
}

function findCode(code: string): ConnectCode | undefined {
  prune();
  const given = Buffer.from(code);
  return [...codes.values()].find((candidate) => {
    const expected = Buffer.from(candidate.code);
    return expected.length === given.length && timingSafeEqual(expected, given);
  });
}

export function isConnectCode(code: string): boolean {
  return !!findCode(code);
}

/** Records who sent a code to the bot. Returns what the code was for, or null when it is not valid. */
export function redeemConnectCode(code: string, account: TelegramAccount): ConnectKind | null {
  const entry = findCode(code);
  // The first account to use a code keeps it, so nobody can swap theirs in before it is confirmed.
  if (!entry || (entry.account && entry.account.id !== account.id)) return null;
  entry.account = account;
  return entry.kind;
}
