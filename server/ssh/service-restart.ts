import { sudo } from "./parsers/types";

/**
 * Restarts the one service in `{{service}}`. The dashboard runs it once per
 * service, so each run delivers the sudo password once and matches an exact
 * per-service sudoers rule. Only running services restart: the list comes from
 * an earlier scan, and a service stopped since then must stay stopped.
 */
export function getRestartServiceCommand(): string {
  return [
    "# Restart one service that still runs replaced binaries or libraries.",
    "if [ -d /run/systemd/system ]; then",
    "  # Sudoers-relevant command: systemctl try-restart -- {{service}}",
    `  ${sudo("systemctl try-restart -- {{service}}")} 2>&1`,
    "elif command -v rc-service >/dev/null 2>&1; then",
    "  # Sudoers-relevant command: rc-service --ifstarted {{service}} restart",
    `  ${sudo("rc-service --ifstarted {{service}} restart")} 2>&1`,
    "elif [ -x /sbin/procd ] && [ -x /etc/init.d/{{service}} ]; then",
    "  # OpenWrt. Only root may ask procd whether the service runs, and a restart",
    "  # would start a stopped one, so this needs a root login instead of sudo.",
    "  if [ \"$(id -u)\" != 0 ]; then",
    "    echo \"Restarting services on OpenWrt requires an SSH login as root.\"",
    "    exit 1",
    "  fi",
    "  if /etc/init.d/{{service}} running; then",
    "    /etc/init.d/{{service}} restart 2>&1",
    "  fi",
    "else",
    "  echo \"No supported init system found (systemd, OpenRC, or procd), or the service has no init script.\"",
    "  exit 1",
    "fi",
  ].join("\n");
}
