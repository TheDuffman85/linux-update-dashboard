import { randomInt } from "crypto";
import { getDb } from "../db";
import { settings } from "../db/schema";
import {
  AUTH_SETTING_ENV_VARS,
  getPasswordLoginState,
  isAuthSettingManaged,
} from "../auth/auth-config";
import { hashPassword, isOidcOnlyAccount } from "../auth/password";
import {
  getUserByUsername,
  getUserById,
  isActiveAdmin,
  listUsers,
  resetUserPassword,
  resetUserSecondFactors,
  summarizeUser,
} from "../services/user-service";

export interface CliOutput {
  out: (line: string) => void;
  err: (line: string) => void;
}

const PASSWORD_LOGIN_ENV_VAR = AUTH_SETTING_ENV_VARS.disable_password_login;

// Look-alike characters are left out because the password is read off a terminal.
const LOWERCASE = "abcdefghijkmnopqrstuvwxyz";
const UPPERCASE = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";

function pick(alphabet: string): string {
  return alphabet[randomInt(alphabet.length)];
}

/** A random password that meets the password rules: one of each character class is guaranteed. */
export function generateTemporaryPassword(length = 20): string {
  const all = LOWERCASE + UPPERCASE + DIGITS;
  const chars = [pick(LOWERCASE), pick(UPPERCASE), pick(DIGITS)];
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

function passwordLoginDescription(): string {
  const { disabled, fallback } = getPasswordLoginState();
  const source = isAuthSettingManaged("disable_password_login")
    ? ` (set by ${PASSWORD_LOGIN_ENV_VAR})`
    : "";
  if (fallback) return `enabled${source}; turned off, but kept on so administrators can sign in`;
  return `${disabled ? "disabled" : "enabled"}${source}`;
}

function formatTable(rows: string[][]): string[] {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd());
}

export function listUsersCommand(io: CliOutput): number {
  const accounts = listUsers(0);
  if (accounts.length === 0) {
    io.out("There are no users yet. Open the dashboard to create the first administrator.");
    return 0;
  }

  const rows = [["USERNAME", "ROLE", "SIGN-IN", "STATUS"]];
  for (const account of accounts) {
    const methods = [
      ...(account.source === "local" ? ["password"] : []),
      ...(account.totpEnabled ? ["TOTP"] : []),
      ...(account.passkeyCount > 0
        ? [`${account.passkeyCount} passkey${account.passkeyCount === 1 ? "" : "s"}`]
        : []),
      ...(account.source === "oidc" || account.oidcLink ? ["SSO"] : []),
    ];
    const status = [
      account.disabled ? "disabled" : "enabled",
      ...(account.passwordChangeRequired ? ["password change required"] : []),
    ];
    rows.push([account.username, account.role, methods.join(", "), status.join(", ")]);
  }
  for (const line of formatTable(rows)) io.out(line);
  io.out("");
  io.out(`Password login: ${passwordLoginDescription()}`);
  return 0;
}

export interface ResetPasswordOptions {
  username: string;
  resetMfa: boolean;
  enablePasswordLogin: boolean;
}

export async function resetPasswordCommand(
  options: ResetPasswordOptions,
  io: CliOutput,
): Promise<number> {
  const user = getUserByUsername(options.username);
  if (!user) {
    io.err(`There is no user named "${options.username}". Run list-users to see all accounts.`);
    return 1;
  }
  if (isOidcOnlyAccount(user)) {
    io.err(
      `"${user.username}" signs in with SSO only and has no password. Its access is managed by the identity provider.`,
    );
    return 1;
  }
  if (user.disabled === 1) {
    io.err(
      `"${user.username}" is disabled and could not sign in with a new password. Reset an enabled account instead.`,
    );
    return 1;
  }
  if (options.enablePasswordLogin && isAuthSettingManaged("disable_password_login")) {
    io.err(
      `Password login is set by ${PASSWORD_LOGIN_ENV_VAR}. Set it to true in the dashboard's environment and restart the dashboard instead. Nothing was changed.`,
    );
    return 1;
  }

  const password = generateTemporaryPassword();
  resetUserPassword(user.id, await hashPassword(password), true);
  if (options.resetMfa) resetUserSecondFactors(user.id);
  if (options.enablePasswordLogin) {
    getDb()
      .insert(settings)
      .values({ key: "disable_password_login", value: "false" })
      .onConflictDoUpdate({ target: settings.key, set: { value: "false" } })
      .run();
  }

  const updated = summarizeUser(getUserById(user.id)!, 0);
  io.out(`Reset the password of "${user.username}" (${updated.role}).`);
  io.out("");
  io.out(`  Temporary password: ${password}`);
  io.out("");
  io.out("It must be changed at the next sign-in. The account's existing sessions have ended.");
  if (options.resetMfa) io.out("TOTP and passkeys of this account were removed.");
  if (options.enablePasswordLogin) io.out("Password login was turned back on.");

  if (!isActiveAdmin(getUserById(user.id)!)) {
    io.out(`Note: "${user.username}" is not an administrator and cannot manage other accounts.`);
  }
  if (updated.totpEnabled) {
    io.out(
      "Note: this account still asks for a TOTP code. If the authenticator is lost, run the command again with --reset-mfa.",
    );
  }
  if (getPasswordLoginState().disabled) {
    io.out(
      isAuthSettingManaged("disable_password_login")
        ? `Warning: password login is turned off by ${PASSWORD_LOGIN_ENV_VAR}, so this password cannot be used yet. Set it to true and restart the dashboard.`
        : "Warning: password login is turned off in Settings, so this password cannot be used yet. Run the command again with --enable-password-login.",
    );
  }
  return 0;
}
