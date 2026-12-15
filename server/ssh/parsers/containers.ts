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

// Reads `image inspect` output and prints the build date if it is at or after `cutoff`
// (Unix seconds), or "unknown" if it is unreadable. Docker keeps the offset of the date.
// Plain POSIX awk, as hosts may lack GNU date, and checks work without jq.
const NEW_IMAGE_AWK = `
    /^ *"Created":/ && !t { t = $4 }
    END {
      zone = substr(t, 20); sub(/^[.][0-9]+/, "", zone)
      if (substr(t, 1, 19) !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]$/ ||
          zone !~ /^(Z|[+-][0-9][0-9]:[0-9][0-9])$/ || t ~ /^0001-/) { print "unknown"; exit }
      y = substr(t, 1, 4); m = substr(t, 6, 2) + 0
      if (m < 3) { y--; m += 12 }
      days = 365 * y + int(y / 4) - int(y / 100) + int(y / 400) + int((153 * (m - 3) + 2) / 5) + substr(t, 9, 2) - 719469
      offset = zone == "Z" ? 0 : (substr(zone, 2, 2) * 60 + substr(zone, 5, 2)) * (zone ~ /^-/ ? -60 : 60)
      if (days * 86400 + substr(t, 12, 2) * 3600 + substr(t, 15, 2) * 60 + substr(t, 18, 2) - offset >= cutoff) print t
    }`;

/**
 * Shell lines that print each listed image built within the last `days` and collect
 * their IDs in $new_images. Like Watchtower, an unknown build date counts as too new.
 */
function findNewImages(engine: ContainerEngine, days: number, listImages: string): string[] {
  const cutoff = Math.floor(Date.now() / 1000) - days * 86_400;
  return [
    "new_images=",
    `for image in $(${listImages}); do`,
    `  built=$(${engine} image inspect "$image" | awk -F '"' -v cutoff=${cutoff} '${NEW_IMAGE_AWK}') || built=unknown`,
    '  if [ -n "$built" ]; then',
    `    echo "Image $image is too new for the minimum age of ${days}d: built $built"`,
    '    new_images="$new_images$image,"',
    "  fi",
    "done",
  ];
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
  const run = (flags: string) => `${engine} run --rm --name ludash-watchtower-${randomUUID()} --label com.centurylinklabs.watchtower.enable=false -v "$socket:/var/run/docker.sock" ${getWatchtowerImage()} --run-once --porcelain json${flags}${names}`;
  const minAge = containerConfig(config).watchtowerMinImageAgeDays;
  if (check) {
    if (!minAge) return [...lines, run(" --monitor-only")].join("\n");
    return [
      ...lines,
      `report=$(${run(" --monitor-only")}) || exit $?`,
      'printf "%s\\n" "$report"',
      ...findNewImages(engine, minAge, `printf "%s\\n" "$report" | grep -o '"latest_image_id": *"[a-f0-9]*"' | cut -d '"' -f 4 | sort -u`),
    ].join("\n");
  }

  // Watchtower's own cooldown is not enough: monitor-only ignores it, and with
  // Docker's containerd image store it no longer applies once a check pulled the
  // image. So find the containers to leave out first. The cooldown still covers
  // an image published between the two runs.
  let upgradeFlags = "";
  if (minAge) {
    lines.push(
      `pending=$(${run(" --monitor-only")}) || exit $?`,
      ...findNewImages(engine, minAge, `printf "%s\\n" "$pending" | jq -r '[.containers[] | select(.update_available) | .latest_image_id] | unique[]'`),
      `waiting=$(printf "%s\\n" "$pending" | jq -r --arg images "$new_images" '($images | split(",")) as $new | [.containers[] | select(.update_available and (.latest_image_id as $id | any($new[]; . == $id))) | .name | ltrimstr("/")] | join(",")') || exit $?`,
      '[ -z "$waiting" ] || echo "Not updated because of the minimum image age: $waiting"',
      // Names are regular expressions here too.
      `waiting=$(printf "%s" "$waiting" | sed 's/[.]/[.]/g')`,
    );
    upgradeFlags = ` --cooldown-delay ${minAge}d \${waiting:+"--disable-containers=$waiting"}`;
  }

  // Watchtower can exit successfully even when individual containers failed.
  const requested = JSON.stringify(selected ? packages : []);
  const validate = `if length != 1 or (.[0].containers | type) != "array" then error("Invalid Watchtower report") else . end
    | .[0].containers as $rows
    | if any($rows[]; .state == "Failed") then error("Watchtower reported a failed container") else . end
    | ($requested - [$rows[] | select(.state == "Fresh" or .state == "Updated") | .name | ltrimstr("/")]) as $missing
    | if ($missing | length) > 0 then error("Not updated or fresh: " + ($missing | join(", "))) else . end
    | $rows[] | select(.state == "Skipped" or .state == "Stale" or (.error // "") != "")
    | "Watchtower skipped " + .name + ": " + (.error // .state)`;
  return [...lines, `report=$(${run(upgradeFlags)}) || exit $?`, 'printf "%s\\n" "$report"',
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
  // Added after the report when a minimum image age is set.
  const newImages = new Map<string, string>();
  const json = stdout.replace(/^Image ([a-f0-9]+) is too new .*: built (\S+)$/gm, (_, id, built) => {
    newImages.set(id, built);
    return "";
  });
  const report = JSON.parse(json);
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
    const built = newImages.get(row.latest_image_id);
    if (built === "unknown") failures.push(`${name}: The image has no build date to check its minimum age`);
    if (built) continue;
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
