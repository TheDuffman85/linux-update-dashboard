import { randomUUID } from "node:crypto";
import { containerConfig, parseWatchtowerArgs, watchtowerArgsError, type ContainerEngine } from "../../../shared/containers";
import type { PackageManagerConfigValue } from "../../package-manager-configs";
import { shellQuote } from "../../utils/shell";
import { getWatchtowerImage } from "../../watchtower-image";
import { extractImages, imageDigest, inspectImagesCommand, shortId, type ContainerImages } from "../container-images";
import type { PackageParser, ParsedUpdate } from "./types";

type Action = "check" | "all" | "selected";
const containerName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
export const WATCHTOWER_CONFIG_VAR = "LUDASH_WATCHTOWER_CONFIG";

export function watchtowerEnabled(config: unknown): boolean {
  return containerConfig(config).watchtowerEnabled === true;
}

// Reads `image inspect` output and prints the build date if it is at or after `cutoff`
// (Unix seconds), or "unknown" if it is unreadable. Docker keeps the offset of the date.
// Plain POSIX awk, as hosts may lack GNU date and jq.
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
 * An awk program that reads a Watchtower report, so that hosts do not need jq. It runs
 * `eachContainer` with the fields in `row`, then `end` if the report is complete.
 * Watchtower indents the report, which puts every field on its own line. `at` is the
 * part of the report expected next, and any other line makes the report invalid. So a
 * changed format cannot hide a failed container.
 */
function reportAwk(eachContainer: string, end: string): string {
  return String.raw`
    # Escaped line breaks stay escaped, so that a value cannot add lines to the output.
    function value(s, parts, count, i) {
      sub(/^ *"[A-Za-z0-9_]+": "?/, "", s); sub(/"?,?$/, "", s)
      gsub(/\\\\/, "\001", s); gsub(/\\"/, "\"", s)
      gsub(/\\u0026/, "\\&", s); gsub(/\\u003c/, "<", s); gsub(/\\u003e/, ">", s)
      # awks disagree on a backslash as the replacement of gsub, so join the parts.
      count = split(s, parts, "\001"); s = parts[1]
      for (i = 2; i <= count; i++) s = s "\\" parts[i]
      return s
    }
    function fail(message) { failed = 1; print message | "cat >&2"; exit 1 }
    NR == 1 && $0 == "{" { at = "containers"; next }
    at == "containers" && $0 == "  \"containers\": []" { at = "root end"; next }
    at == "containers" && $0 == "  \"containers\": [" { at = "container"; next }
    at == "container" && $0 == "    {" { at = "field"; split("", row); next }
    at == "field" && /^      "[A-Za-z0-9_]+": ("([^"\\]|\\.)*"|true|false|null|-?[0-9.]+),?$/ {
      at = ($0 ~ /,$/) ? "field" : "container end"
      key = $1; gsub(/[":]/, "", key); row[key] = value($0)
      next
    }
    at == "container end" && /^    [}],?$/ {
      at = ($0 ~ /,$/) ? "container" : "list end"
      if (row["name"] == "" || row["state"] == "") fail("Invalid Watchtower report")
      sub(/^\//, "", row["name"])
      ${eachContainer}
      next
    }
    at == "list end" && $0 == "  ]" { at = "root end"; next }
    at == "root end" && $0 == "}" { at = "done"; next }
    { fail("Invalid Watchtower report") }
    END {
      if (failed) exit 1
      if (at != "done") fail("Invalid Watchtower report")
      ${end}
    }`;
}

/**
 * Shell lines that print each listed image built within the last `hours` and collect
 * their IDs in $new_images. Like Watchtower, an unknown build date counts as too new.
 */
function findNewImages(engine: ContainerEngine, hours: number, listImages: string): string[] {
  const cutoff = Math.floor(Date.now() / 1000) - hours * 3600;
  return [
    "new_images=",
    `for image in $(${listImages}); do`,
    `  built=$(${engine} image inspect "$image" | awk -F '"' -v cutoff=${cutoff} '${NEW_IMAGE_AWK}') || built=unknown`,
    '  if [ -n "$built" ]; then',
    `    echo "Image $image is too new for the minimum age of ${hours}h: built $built"`,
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
  const { watchtowerArgs = "", watchtowerIncludeStopped, watchtowerMinImageAgeHours: minAge } = containerConfig(config);
  // Checked when saved. If a later version allows fewer options, the run fails with the reason.
  const argsError = watchtowerArgsError(watchtowerArgs);
  if (argsError) return `echo ${shellQuote(argsError)} >&2; exit 1`;
  const args = parseWatchtowerArgs(watchtowerArgs);
  const patterns = packages.map(name => name.replaceAll(".", "[.]"));
  const lines: string[] = [];
  lines.push(engine === "docker"
    ? 'socket=/var/run/docker.sock'
    : 'if [ "$(id -u)" = 0 ]; then socket=/run/podman/podman.sock; else socket="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock"; fi');
  lines.push('test -S "$socket" || { echo "Missing engine socket $socket" >&2; exit 1; }');
  // The SSH preamble reads the Docker auth JSON from stdin. Keep it out of
  // argv and the helper environment, even when the upgrade needs two runs.
  const helper = `ludash-watchtower-${randomUUID()}`;
  lines.push(
    'registry_file=',
    `if [ -n "\${${WATCHTOWER_CONFIG_VAR}:-}" ]; then`,
    `  registry_file=$(mktemp /tmp/${helper}.XXXXXX) || exit 1`,
    `  trap 'rm -f "$registry_file"' EXIT`,
    `  trap 'exit 1' HUP INT TERM`,
    `  printf '%s' "$${WATCHTOWER_CONFIG_VAR}" > "$registry_file" || exit 1`,
    `  unset ${WATCHTOWER_CONFIG_VAR}`,
    "fi",
  );
  // Unlike -v, --mount fails if the engine cannot see the file, for example because
  // it has a private /tmp. -v would mount an empty directory and ignore the logins.
  const names = selected ? patterns.map(name => ` '${name}'`).join("") : "";
  // Watchtower recreates a stopped container without starting it, as --revive-stopped is not allowed.
  const stopped = watchtowerIncludeStopped ? " --include-stopped" : "";
  const run = (flags: string, name = helper) => {
    // Watchtower refuses to combine these two.
    const runArgs = flags.includes("--monitor-only") ? args.filter(arg => !/^--rolling-restart(=|$)/.test(arg)) : args;
    return `${engine} run --rm --name ${name} --label com.centurylinklabs.watchtower.enable=false -v "$socket:/var/run/docker.sock" \${registry_file:+--mount "type=bind,source=$registry_file,target=/config.json,readonly"} ${getWatchtowerImage()} --run-once --porcelain json${stopped}${runArgs.map(arg => ` ${shellQuote(arg)}`).join("")}${flags}${names}`;
  };
  if (check) {
    return [
      ...lines,
      `report=$(${run(" --monitor-only")}) || exit $?`,
      'printf "%s\\n" "$report"',
      ...(minAge ? findNewImages(engine, minAge, `printf "%s\\n" "$report" | grep -o '"latest_image_id": *"[a-f0-9]*"' | cut -d '"' -f 4 | sort -u`) : []),
      // The report only has image IDs. Read the versions of both images of each update
      // from the engine, as Watchtower leaves out the new version in monitor-only mode.
      // They go to stderr, so that custom scripts can read the output as JSON.
      `images=$(printf "%s\\n" "$report" | awk -F '"' '$2 == "image_id" { id = $4 } $2 == "latest_image_id" && $4 != id { print id; print $4 }' | grep -E '^[a-f0-9]+$' | sort -u)`,
      `[ -z "$images" ] || ${inspectImagesCommand(engine, "$images", ">&2")}`,
    ].join("\n");
  }

  // Watchtower's own cooldown is not enough: monitor-only ignores it, and with
  // Docker's containerd image store it no longer applies once a check pulled the
  // image. So find the containers to leave out first. The cooldown still covers
  // an image published between the two runs.
  let upgradeFlags = "";
  if (minAge) {
    const listUpdates = reportAwk(
      `if (row["update_available"] !~ /^(true|false)$/) fail("Invalid Watchtower report")
      if (row["update_available"] == "true") print row["name"], row["latest_image_id"]`, "");
    lines.push(
      `pending=$(${run(" --monitor-only", `ludash-watchtower-${randomUUID()}`)}) || exit $?`,
      `updates=$(printf "%s\\n" "$pending" | awk '${listUpdates}') || exit $?`,
      ...findNewImages(engine, minAge, `printf "%s\\n" "$updates" | cut -d ' ' -f 2 | sort -u`),
      `waiting=$(printf "%s\\n" "$updates" | awk -v images=",$new_images" 'index(images, "," $2 ",") { names = names sep $1; sep = "," } END { print names }')`,
      '[ -z "$waiting" ] || echo "Not updated because of the minimum image age: $waiting"',
      // Names are regular expressions here too.
      `waiting=$(printf "%s" "$waiting" | sed 's/[.]/[.]/g')`,
    );
    upgradeFlags = ` --cooldown-delay ${minAge}h \${waiting:+"--disable-containers=$waiting"}`;
  }

  // Watchtower can exit successfully even when individual containers failed.
  const validate = reportAwk(
    `state = row["state"]; error = row["error"]
      if (state == "Failed") failures++
      if (state == "Fresh" || state == "Updated") current[row["name"]] = 1
      if (state == "Skipped" || state == "Stale" || error != "")
        skipped = skipped "Watchtower skipped " row["name"] ": " (error != "" ? error : state) "\\n"`,
    `if (failures) fail("Watchtower reported a failed container")
      count = split(requested, names, " ")
      for (i = 1; i <= count; i++) if (!(names[i] in current)) missing = missing (missing == "" ? "" : ", ") names[i]
      if (missing != "") fail("Not updated or fresh: " missing)
      printf "%s", skipped`,
  );
  return [...lines, `report=$(${run(upgradeFlags)}) || exit $?`, 'printf "%s\\n" "$report"',
    `printf "%s\\n" "$report" | awk -v requested='${selected ? packages.join(" ") : ""}' '${validate}'`].join("\n");
}

// The engine owns the helper even after SSH kills the foreground CLI. --rm
// can remove it between stop and wait, so verify absence in that case.
export function watchtowerCleanup(engine: string, command: string): string | null {
  if (engine !== "docker" && engine !== "podman") return null;
  const helpers = [...command.matchAll(/--name (ludash-watchtower-[a-f0-9-]{36}) --label/g)];
  if (!helpers.length) return null;
  return helpers.map(([, name]) => [
    // A killed shell may not have had a chance to run its EXIT trap.
    `rm -f /tmp/${name}.??????`,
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

function describeImage(images: ContainerImages, id: string | null, reference: string | null) {
  const image = images.get(shortId(id ?? ""));
  return image && { version: image.version, digest: imageDigest(image, reference ?? "") };
}

function parseReport(engine: ContainerEngine, stdout: string, stderr = "") {
  // Added after the report when a minimum image age is set.
  const newImages = new Map<string, string>();
  // A script can also merge both streams.
  const { rest, images: merged } = extractImages(stdout);
  const images = new Map([...merged, ...extractImages(stderr).images]);
  const json = rest.replace(/^Image ([a-f0-9]+) is too new .*: built (\S+)$/gm, (_, id, built) => {
    newImages.set(id, built);
    return "";
  });
  let report;
  try {
    report = JSON.parse(json);
  } catch {
    // The original message quotes the report, which may not be masked.
    throw new Error("Invalid Watchtower JSON report");
  }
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
    const current = describeImage(images, row.image_id, row.image);
    // A digest pinned in the reference belongs to the current image only.
    const latest = describeImage(images, row.latest_image_id, row.image?.replace(/@.*$/, ""));
    // A rebuilt image can keep its version. Only the digests tell those two apart.
    const sameVersion = current?.version && current.version === latest?.version;
    updates.push({
      packageName: name,
      pkgManager: engine,
      currentVersion: row.image_id || row.image || null,
      currentVersionLabel: (!sameVersion && current?.version) || current?.digest || null,
      // Hidden updates and sent notifications are matched by this value, so it stays the image ID.
      newVersion: row.latest_image_id || null,
      newVersionLabel: (!sameVersion && latest?.version) || latest?.digest || null,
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
    parseCheckOutput: (stdout, stderr) => parseReport(engine, stdout, stderr).updates,
    getUpgradeAllCommand: config => watchtowerCommand(engine, "all", config),
    getFullUpgradeAllCommand: () => null,
    getUpgradePackagesCommand: upgrade,
    getUpgradePackageCommand: (pkg, config) => upgrade([pkg], config),
  };
}
