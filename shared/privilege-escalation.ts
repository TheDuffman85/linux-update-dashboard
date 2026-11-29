/**
 * Package details scripts run as the SSH user. A lookup takes any package name,
 * so allowing it under sudo would need an argument wildcard in sudoers. The
 * server rejects such scripts and the Scripts page warns before saving; both
 * use this check.
 *
 * This is a guard against using sudo by mistake, not a sandbox: script authors
 * are administrators who can already run sudo through other operations, and a
 * determined author can build a command name at run time. The lookup itself
 * never receives the sudo password, and the generated sudoers file has no rule
 * for it.
 */

// A command word, also after an assignment (`run=sudo`) or with a directory (`/usr/bin/sudo`).
const PRIVILEGE_ESCALATION_COMMAND = /(?:^|[\s;&|()`!{=])(?:[^\s;&|()`=]*\/)?(sudo|doas|pkexec|run0)(?=$|[\s;&|)`])/m;

/**
 * The privilege escalation a command uses, or null. Comment lines are ignored,
 * so a step can still explain why it avoids sudo.
 */
export function findPrivilegeEscalation(command: string): string | null {
  const code = command
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  if (/\{\{\s*sudo:/i.test(code)) return "{{sudo:COMMAND}}";
  // The shell removes quotes and backslashes before it runs a word, so "sudo",
  // '/usr/bin/sudo', su''do, and \sudo all run sudo. Match without them.
  const unquoted = code.replace(/["'\\]/g, "");
  return PRIVILEGE_ESCALATION_COMMAND.exec(unquoted)?.[1] ?? null;
}
