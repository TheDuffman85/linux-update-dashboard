import { extractImages, goTemplate, imageDigest, inspectImagesCommand, shortId } from "./container-images";
import { debGetInstalledPackagesCommand } from "./parsers/deb-get";

export interface InstalledPackage {
  pkgManager: string;
  packageName: string;
  currentVersion: string;
  architecture: string | null;
  repository: string | null;
  /** One-line description, when the inventory listing provides one. */
  summary?: string | null;
}

/** Longest summary kept in the inventory snapshot; the package-info view shows the full text. */
export const MAX_PACKAGE_SUMMARY_LENGTH = 300;

// C0/C1 control characters and ANSI escape sequences never belong in a one-line summary.
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Make a package summary safe to store and show on one line: no control characters, collapsed whitespace, clipped. */
export function normalizePackageSummary(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = value
    .replace(ANSI_ESCAPE, "")
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > MAX_PACKAGE_SUMMARY_LENGTH
    ? `${text.slice(0, MAX_PACKAGE_SUMMARY_LENGTH - 1).trimEnd()}…`
    : text;
}

type BuiltinInstalledPackageDefinition = {
  command: string;
  parse: (stdout: string) => InstalledPackage[];
};

function splitTabLine(line: string): string[] {
  return line.split("\t").map((part) => part.trim());
}

function parseTabularPackages(
  pkgManager: string,
  stdout: string,
  options: {
    repositoryIndex?: number;
    /** Column where the summary starts; later columns are joined back, so a stray tab cannot cut it short. */
    summaryIndex?: number;
  } = {},
): InstalledPackage[] {
  const packages: InstalledPackage[] = [];
  for (const raw of stdout.split("\n")) {
    // Only strip the line ending: a trailing empty column must keep its position.
    const parts = splitTabLine(raw.replace(/\r$/, ""));
    const packageName = parts[0];
    const currentVersion = parts[1];
    if (!packageName || !currentVersion) continue;
    packages.push({
      pkgManager,
      packageName,
      currentVersion,
      architecture: parts[2] || null,
      repository: options.repositoryIndex === undefined
        ? null
        : parts[options.repositoryIndex] || null,
      summary: options.summaryIndex === undefined
        ? null
        : normalizePackageSummary(parts.slice(options.summaryIndex).join(" ")),
    });
  }
  return packages;
}

function splitApkNameVersion(value: string): { name: string; version: string } | null {
  for (let i = value.length - 2; i >= 0; i--) {
    if (value[i] === "-" && value[i + 1] >= "0" && value[i + 1] <= "9") {
      return {
        name: value.slice(0, i),
        version: value.slice(i + 1),
      };
    }
  }
  return null;
}

function parseSpaceSeparatedPackages(pkgManager: string, stdout: string): InstalledPackage[] {
  const packages: InstalledPackage[] = [];
  for (const raw of stdout.split("\n")) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 2 || !parts[0] || !parts[1]) continue;
    packages.push({
      pkgManager,
      packageName: parts[0],
      currentVersion: parts[1],
      architecture: null,
      repository: null,
      summary: null,
    });
  }
  return packages;
}

function parseApkPackages(stdout: string): InstalledPackage[] {
  const packages: InstalledPackage[] = [];
  for (const raw of stdout.split("\n")) {
    const parts = raw.trim().split(/\s+/);
    const entry = splitApkNameVersion(parts[0] ?? "");
    if (!entry || !parts[1]) continue;
    packages.push({
      pkgManager: "apk",
      packageName: entry.name,
      currentVersion: entry.version,
      architecture: parts[1],
      repository: null,
      summary: null,
    });
  }
  return packages;
}

function parsePacmanPackages(stdout: string): InstalledPackage[] {
  const packages: InstalledPackage[] = [];
  let packageName = "";
  let currentVersion = "";
  let architecture = "";
  let description = "";

  function addPackage() {
    if (!packageName || !currentVersion) return;
    packages.push({
      pkgManager: "pacman",
      packageName,
      currentVersion,
      architecture: architecture || null,
      repository: null,
      summary: normalizePackageSummary(description),
    });
  }

  for (const raw of `${stdout}\n`.split("\n")) {
    const line = raw.trim();
    if (!line) {
      addPackage();
      packageName = "";
      currentVersion = "";
      architecture = "";
      description = "";
      continue;
    }
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "Name") packageName = value;
    if (key === "Version") currentVersion = value;
    if (key === "Architecture") architecture = value;
    if (key === "Description") description = value;
  }
  return packages;
}

/**
 * Reduce a `docker ps` or `podman ps` status to the state, such as "Running (healthy)"
 * or "Exited (0)". The inventory is a snapshot, so a duration would soon be wrong.
 */
function containerState(status: string): string {
  const up = /^Up\b[^(]*(\(.*\))?$/.exec(status);
  if (up) return up[1] === "(Paused)" ? "Paused" : ["Running", up[1]].filter(Boolean).join(" ");
  return status.replace(/^(\w+ \(-?\d+\)) .* ago\b/, "$1");
}

function containerInventory(engine: "docker" | "podman"): BuiltinInstalledPackageDefinition {
  // The container ID uses the fourth column, which was always empty. So edited scripts
  // that list the containers without the ID still work, also with an architecture.
  const row = goTemplate(["{{.Names}}", "{{.Image}}", "", "{{.ID}}", "{{.Status}}"].join("\t"));
  const details = goTemplate("@container {{.Id}} {{.Image}} {{.Config.Image}}");
  return {
    // Look up the image each container runs by its ID. The tag may already point to a newer one.
    command: [
      `list=$(${engine} ps -a --format '${row}') || exit $?`,
      'if [ -n "$list" ]; then',
      `  printf '%s\\n' "$list"`,
      `  details=$(${engine} container inspect --format '${details}' $(printf '%s\\n' "$list" | cut -f 4) 2>/dev/null)`,
      `  printf '%s\\n' "$details"`,
      `  images=$(printf '%s\\n' "$details" | cut -d ' ' -f 3 | sort -u)`,
      `  [ -z "$images" ] || ${inspectImagesCommand(engine, "$images")}`,
      "fi",
    ].join("\n"),
    parse: parseContainers,
  };

  function parseContainers(stdout: string): InstalledPackage[] {
    const { rest, images } = extractImages(stdout);
    const containers = new Map<string, { imageId: string; reference: string }>();
    const listing = rest.replace(/^@container (\S+) (?:sha256:)?(\S+) (\S+)\s*$/gm, (_, id, imageId, reference) => {
      containers.set(shortId(id), { imageId, reference });
      return "";
    });
    return parseTabularPackages(engine, listing, { repositoryIndex: 3, summaryIndex: 4 }).map(pkg => {
      const container = containers.get(shortId(pkg.repository ?? ""));
      const image = container && images.get(shortId(container.imageId));
      return {
        ...pkg,
        repository: container?.reference ?? null,
        // Without details, for example from an edited script, the listed image is all there is to show.
        ...(container ? {
          currentVersion: image?.version ?? imageDigest(image ?? { id: container.imageId, digests: [] }, container.reference),
        } : {}),
        summary: pkg.summary ? containerState(pkg.summary) : null,
      };
    });
  }
}

const BUILTIN_INSTALLED_PACKAGE_DEFINITIONS: Record<string, BuiltinInstalledPackageDefinition> = {
  "deb-get": {
    command: debGetInstalledPackagesCommand(),
    parse: (stdout) => parseTabularPackages("deb-get", stdout, { summaryIndex: 3 })
      .map((pkg) => ({ ...pkg, repository: "deb-get" })),
  },
  apt: {
    command: "dpkg-query -W -f='${Package}\\t${Version}\\t${Architecture}\\t${binary:Summary}\\n' 2>/dev/null",
    parse: (stdout) => parseTabularPackages("apt", stdout, { summaryIndex: 3 }),
  },
  dnf: {
    command: "rpm -qa --qf '%{NAME}\\t%{VERSION}-%{RELEASE}\\t%{ARCH}\\t%{SUMMARY}\\n' 2>/dev/null",
    parse: (stdout) => parseTabularPackages("dnf", stdout, { summaryIndex: 3 }),
  },
  yum: {
    command: "rpm -qa --qf '%{NAME}\\t%{VERSION}-%{RELEASE}\\t%{ARCH}\\t%{SUMMARY}\\n' 2>/dev/null",
    parse: (stdout) => parseTabularPackages("yum", stdout, { summaryIndex: 3 }),
  },
  pacman: {
    command: "LC_ALL=C pacman -Qi 2>/dev/null",
    parse: parsePacmanPackages,
  },
  pkg: {
    command: "/usr/local/sbin/pkg query '%n\t%v\t%q\t%R\t%c'",
    parse: (stdout) => parseTabularPackages("pkg", stdout, { repositoryIndex: 3, summaryIndex: 4 }),
  },
  apk: {
    command: "apk list --installed 2>/dev/null",
    parse: parseApkPackages,
  },
  docker: containerInventory("docker"),
  podman: containerInventory("podman"),
  flatpak: {
    command: "flatpak list --columns=application,version,arch,origin,description 2>/dev/null",
    parse: (stdout) => parseTabularPackages("flatpak", stdout, { repositoryIndex: 3, summaryIndex: 4 }),
  },
  snap: {
    command: "snap list --color=never 2>/dev/null",
    parse: (stdout) => {
      const packages = parseSpaceSeparatedPackages("snap", stdout);
      return packages
        .filter((pkg) => pkg.packageName !== "Name")
        .map((pkg) => ({ ...pkg, repository: "snap" }));
    },
  },
};

export function getBuiltinInstalledPackageCommand(pkgManager: string): string | null {
  return BUILTIN_INSTALLED_PACKAGE_DEFINITIONS[pkgManager]?.command ?? null;
}

export function parseBuiltinInstalledPackages(
  pkgManager: string,
  stdout: string,
): InstalledPackage[] | null {
  const definition = BUILTIN_INSTALLED_PACKAGE_DEFINITIONS[pkgManager];
  return definition ? definition.parse(stdout) : null;
}
