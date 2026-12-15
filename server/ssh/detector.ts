import type { Client } from "ssh2";
import type { SSHConnectionManager } from "./connection";
import { isContainerEngine, type ContainerEngine, type ContainerDetectionWarning } from "../../shared/containers";

export interface PackageManagerDetectionCommand {
  name: string;
  command: string;
}

// Only a failed built-in ps probe emits this marker. A missing CLI or a custom
// detection script returning a nonzero status is still an ordinary miss.
const ENGINE_PROBE_FAILED = "LUDASH_ENGINE_PROBE_FAILED";

function containerDetection(name: ContainerEngine): PackageManagerDetectionCommand {
  return {
    name,
    command: [
      `command -v ${name} >/dev/null 2>&1 || exit 1`,
      `${name} ps >/dev/null || { echo '${ENGINE_PROBE_FAILED}' >&2; exit 1; }`,
      "echo 'found'",
    ].join("\n"),
  };
}

export function containerDetectionWarning(
  name: string,
  { exitCode, stderr }: { exitCode: number; stderr: string },
): ContainerDetectionWarning | null {
  if (!isContainerEngine(name) || exitCode !== 1 || !stderr.includes(ENGINE_PROBE_FAILED)) return null;
  // Return only the classification. Remote errors can contain private paths or endpoints.
  const denied = /permission denied|access denied|operation not permitted/i.test(stderr);
  return { engine: name, reason: denied ? "permission_denied" : "unavailable" };
}

export function containerDetectionMessage({ engine, reason }: ContainerDetectionWarning): string {
  if (reason === "unavailable") {
    return `The ${engine} CLI is installed, but ${engine} ps failed. Run it as the SSH user to check engine availability.`;
  }
  return engine === "docker"
    ? "Docker denied access to the SSH user. Check socket permissions and docker group membership. With rootful Docker, this group grants root-level access."
    : "Podman denied access to the SSH user. For rootless containers, connect as the user who owns them.";
}

const DETECTION_COMMANDS: PackageManagerDetectionCommand[] = [
  { name: "apt", command: "command -v apt >/dev/null 2>&1 && echo 'found'" },
  { name: "dnf", command: "command -v dnf >/dev/null 2>&1 && echo 'found'" },
  { name: "yum", command: "command -v yum >/dev/null 2>&1 && echo 'found'" },
  { name: "pacman", command: "command -v pacman >/dev/null 2>&1 && echo 'found'" },
  { name: "pkg", command: '[ "$(uname -s)" = FreeBSD ] && [ -x /usr/local/sbin/pkg ] && echo found' },
  { name: "apk", command: "command -v apk >/dev/null 2>&1 && echo 'found'" },
  { name: "flatpak", command: "command -v flatpak >/dev/null 2>&1 && echo 'found'" },
  { name: "snap", command: "command -v snap >/dev/null 2>&1 && echo 'found'" },
  { name: "deb-get", command: "command -v deb-get >/dev/null 2>&1 && echo 'found'" },
  containerDetection("docker"),
  containerDetection("podman"),
];

export function getPackageManagerDetectionCommands(): PackageManagerDetectionCommand[] {
  return DETECTION_COMMANDS.map((entry) => ({ ...entry }));
}

export async function detectPackageManagers(
  sshManager: SSHConnectionManager,
  conn: Client
): Promise<string[]> {
  const detected: string[] = [];

  for (const { name, command } of DETECTION_COMMANDS) {
    const { stdout, exitCode } = await sshManager.runCommand(conn, command, 10);
    if (exitCode === 0 && stdout.includes("found")) {
      detected.push(name);
    }
  }

  // If both dnf and yum are found, prefer dnf
  if (detected.includes("dnf") && detected.includes("yum")) {
    detected.splice(detected.indexOf("yum"), 1);
  }

  return detected;
}
