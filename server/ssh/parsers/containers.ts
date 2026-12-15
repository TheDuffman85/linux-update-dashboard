import { randomUUID } from "node:crypto";
import { containerConfig, type ContainerEngine } from "../../../shared/containers";
import type { PackageManagerConfigValue } from "../../package-manager-configs";
import { getWatchtowerImage } from "../../watchtower-image";
import type { PackageParser, ParsedUpdate } from "./types";

type Action = "check" | "all" | "selected";
const containerName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export function watchtowerEnabled(config: unknown): boolean {
  return containerConfig(config).watchtowerEnabled === true;
}

// Watchtower treats container names as regular expressions.
export function watchtowerCommand(
  engine: ContainerEngine,
  action: Action,
  config: unknown,
  packages: string[] = [],
): string {
  if (!watchtowerEnabled(config)) return "";
  const check = action === "check";
  const selected = action === "selected";
  if (selected && (!packages.length || packages.some(name => !containerName.test(name)))) {
    throw new Error("Expected one or more valid container names");
  }
  const patterns = packages.map(name => name.replaceAll(".", "[.]"));
  const lines: string[] = [];
  if (!check) lines.push("command -v jq >/dev/null || { echo 'Watchtower upgrades require jq' >&2; exit 1; }");
  lines.push(engine === "docker"
    ? 'socket=/var/run/docker.sock'
    : 'if [ "$(id -u)" = 0 ]; then socket=/run/podman/podman.sock; else socket="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock"; fi');
  lines.push('test -S "$socket" || { echo "Missing engine socket $socket" >&2; exit 1; }');
  const names = selected ? patterns.map(name => ` '${name}'`).join("") : "";
  const command = `${engine} run --rm --name ludash-watchtower-${randomUUID()} --label com.centurylinklabs.watchtower.enable=false -v "$socket:/var/run/docker.sock" ${getWatchtowerImage()} --run-once --porcelain json${check ? " --monitor-only" : ""}${names}`;
  if (check) return [...lines, command].join("\n");

  // Watchtower can exit successfully even when individual containers failed.
  const requested = JSON.stringify(selected ? packages : []);
  const validate = `if length != 1 or (.[0].containers | type) != "array" then error("Invalid Watchtower report") else . end
    | .[0].containers as $rows
    | if any($rows[]; .state == "Failed") then error("Watchtower reported a failed container") else . end
    | ($requested - [$rows[] | select(.state == "Fresh" or .state == "Updated") | .name | ltrimstr("/")]) as $missing
    | if ($missing | length) > 0 then error("Not updated or fresh: " + ($missing | join(", "))) else . end
    | $rows[] | select(.state == "Skipped" or .state == "Stale" or (.error // "") != "")
    | "Watchtower skipped " + .name + ": " + (.error // .state)`;
  return [...lines, `report=$(${command}) || exit $?`, 'printf "%s\\n" "$report"',
    `printf "%s\\n" "$report" | jq -sr --argjson requested '${requested}' '${validate}'`].join("\n");
}

// The engine owns the helper even after SSH kills the foreground CLI. --rm
// can remove it between stop and wait, so verify absence in that case.
export function watchtowerCleanup(engine: string, command: string): string | null {
  if (engine !== "docker" && engine !== "podman") return null;
  const helpers = [...command.matchAll(/--name (ludash-watchtower-[a-f0-9-]{36}) --label/g)];
  if (!helpers.length) return null;
  return helpers.map(([, name]) => [
    `${engine} stop -t 10 ${name} >/dev/null 2>&1 || true`,
    `${engine} wait ${name} >/dev/null 2>&1 || true`,
    'for attempt in 1 2 3; do',
    `  remaining=$(${engine} ps -a --filter name=${name} -q) || exit 1`,
    '  [ -z "$remaining" ] && break',
    '  sleep 1',
    'done',
    '[ -z "$remaining" ] || exit 1',
  ].join("\n")).join("\n");
}

function parseReport(engine: ContainerEngine, stdout: string) {
  const report = JSON.parse(stdout);
  if (!Array.isArray(report?.containers)) throw new Error("Invalid Watchtower report");
  const updates: ParsedUpdate[] = [];
  const failures: string[] = [];
  for (const row of report.containers) {
    const name = typeof row?.name === "string" ? row.name.replace(/^\//, "") : "";
    if (!containerName.test(name)) throw new Error("Invalid Watchtower container name");
    if (row.error || row.state === "Failed" || row.state === "Skipped") {
      failures.push(`${name}: ${row.error || row.state}`);
      continue;
    }
    if (typeof row.update_available !== "boolean") throw new Error("Invalid Watchtower update status");
    if (!row.update_available) continue;
    for (const field of ["image", "image_id", "latest_image_id"]) {
      if (row[field] != null && typeof row[field] !== "string") throw new Error("Invalid Watchtower image metadata");
    }
    updates.push({
      packageName: name,
      pkgManager: engine,
      currentVersion: row.image_id || row.image || null,
      newVersion: row.latest_image_id || null,
      repository: row.image || null,
      architecture: null,
      isSecurity: false,
      isKeptBack: false,
    });
  }
  return { updates, failures };
}

export function containerParser(engine: ContainerEngine): PackageParser {
  const upgrade = (packages: string[], config?: PackageManagerConfigValue) =>
    watchtowerCommand(engine, "selected", config, packages);
  return {
    name: engine,
    getCheckCommands: config => watchtowerEnabled(config) ? [watchtowerCommand(engine, "check", config)] : [],
    getCheckErrorMessage(stdout, _stderr, exitCode) {
      if (exitCode !== 0) return `Watchtower check exited with code ${exitCode}`;
      try {
        parseReport(engine, stdout);
        return null;
      } catch {
        return "Invalid Watchtower JSON report";
      }
    },
    getCheckWarningMessage({ stdout, exitCode }) {
      if (exitCode !== 0) return null;
      return parseReport(engine, stdout).failures.join("; ") || null;
    },
    parseCheckOutput: stdout => parseReport(engine, stdout).updates,
    getUpgradeAllCommand: config => watchtowerCommand(engine, "all", config),
    getFullUpgradeAllCommand: () => null,
    getUpgradePackagesCommand: upgrade,
    getUpgradePackageCommand: (pkg, config) => upgrade([pkg], config),
  };
}
