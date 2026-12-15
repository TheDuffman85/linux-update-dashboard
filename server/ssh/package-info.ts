import { validatePackageName } from "./parsers/types";
import { shellQuote } from "../utils/shell";

/**
 * Read-only "show me this package" lookups for the built-in package managers.
 *
 * Every command here runs as the SSH user and never through sudo: a lookup
 * takes any package name, so a sudoers rule for it would need an argument
 * wildcard, and a read-only click should never prompt for a password or trip
 * the sudo-refused banners. Local package databases come first; repository
 * metadata is only read from the on-disk cache, so no lookup refreshes indexes.
 *
 * These commands are the built-in `package_info` scripts. Users can replace
 * them, and custom package managers add their own, through the Scripts page;
 * script validation keeps sudo out of that operation as well.
 */

export interface PackageInfoDetails {
  name: string | null;
  version: string | null;
  architecture: string | null;
  summary: string | null;
  description: string | null;
  /** Only ever an http(s) URL, so the client can link it safely. */
  homepage: string | null;
  license: string | null;
  maintainer: string | null;
  installedSize: string | null;
  downloadSize: string | null;
  repository: string | null;
}

type CommandBuilder = (quotedPackage: string) => string;

const PACKAGE_INFO_COMMANDS: Record<string, CommandBuilder> = {
  // apt-cache shows the candidate (what an update installs) and falls back to dpkg for local .debs.
  // `apt show` is avoided: it warns that its CLI is not stable for scripts.
  apt: (pkg) => `LC_ALL=C apt-cache show --no-all-versions ${pkg} 2>/dev/null || LC_ALL=C dpkg-query -s ${pkg}`,
  // `deb-get show` needs root even though it only reads, so read dpkg's record instead.
  "deb-get": (pkg) => `LC_ALL=C dpkg-query -s ${pkg}`,
  // -C keeps dnf/yum on the cached metadata; they only answer for packages rpm does not know.
  dnf: (pkg) => `if rpm -q --quiet ${pkg} 2>/dev/null; then LC_ALL=C rpm -qi ${pkg}; else LC_ALL=C dnf -q -C info ${pkg}; fi`,
  yum: (pkg) => `if rpm -q --quiet ${pkg} 2>/dev/null; then LC_ALL=C rpm -qi ${pkg}; else LC_ALL=C yum -q -C info ${pkg}; fi`,
  pacman: (pkg) => `LC_ALL=C pacman -Qi ${pkg} 2>/dev/null || LC_ALL=C pacman -Si ${pkg}`,
  pkg: (pkg) => `/usr/local/sbin/pkg info ${pkg}`,
  apk: (pkg) => `apk info -d -w -s ${pkg}`,
  // An ID installed on several branches (common for runtimes) needs a full ref, so retry with the first installed one.
  // C.UTF-8 keeps the field names English but leaves flatpak's non-breaking spaces in sizes intact
  // (plain C turns them into "?"); without that locale, setlocale falls back to C.
  flatpak: (pkg) => [
    `LC_ALL=C.UTF-8 flatpak info ${pkg} || {`,
    `  ref="$(flatpak list --columns=application,ref | awk -F '\\t' -v id=${pkg} '$1 == id { print $2; exit }')"`,
    `  [ -n "$ref" ] && LC_ALL=C.UTF-8 flatpak info "$ref"`,
    "}",
  ].join("\n"),
  snap: (pkg) => `snap info --color=never --unicode=never ${pkg}`,
};

export const PACKAGE_INFO_MANAGERS = Object.keys(PACKAGE_INFO_COMMANDS);

export function supportsPackageInfo(pkgManager: string): boolean {
  return Object.hasOwn(PACKAGE_INFO_COMMANDS, pkgManager);
}

/** The lookup command for one package, or null for managers without a built-in lookup. Throws on an invalid name. */
export function getBuiltinPackageInfoCommand(pkgManager: string, packageName: string): string | null {
  const build = supportsPackageInfo(pkgManager) ? PACKAGE_INFO_COMMANDS[pkgManager] : undefined;
  if (!build) return null;
  return build(shellQuote(validatePackageName(packageName)));
}

/**
 * The lookup as a script command with the `{{quotedPackage}}` placeholder, for the
 * built-in `package_info` scripts. Rendering it gives the same command as
 * getBuiltinPackageInfoCommand().
 */
export function getBuiltinPackageInfoScriptCommand(pkgManager: string): string | null {
  const build = supportsPackageInfo(pkgManager) ? PACKAGE_INFO_COMMANDS[pkgManager] : undefined;
  return build ? build("{{quotedPackage}}") : null;
}

function emptyDetails(): PackageInfoDetails {
  return {
    name: null,
    version: null,
    architecture: null,
    summary: null,
    description: null,
    homepage: null,
    license: null,
    maintainer: null,
    installedSize: null,
    downloadSize: null,
    repository: null,
  };
}

function clean(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

/**
 * Keep only http(s) URLs, so a crafted package can never put a javascript: link in
 * the UI, and drop any user name or password embedded in the URL.
 */
export function safeHomepage(value: string | null | undefined): string | null {
  const text = clean(value);
  if (!text) return null;
  const candidate = text.split(/\s+/)[0];
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return null;
  }
}

function joinDescription(lines: string[]): string | null {
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text || null;
}

// ── Debian control records (apt-cache show, dpkg-query -s) ─────────────────

function parseDebianControl(stdout: string): PackageInfoDetails {
  const details = emptyDetails();
  const fields = new Map<string, string[]>();
  let current: string[] | null = null;

  for (const line of stdout.split("\n")) {
    // A blank line ends the first record; later records are other versions.
    if (!line.trim()) {
      if (fields.size > 0) break;
      continue;
    }
    if (/^[ \t]/.test(line)) {
      current?.push(line);
      continue;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9-]*):[ \t]?(.*)$/.exec(line);
    if (!match) continue;
    current = [match[2]];
    fields.set(match[1].toLowerCase(), current);
  }

  const first = (key: string) => clean(fields.get(key)?.[0]);
  details.name = first("package");
  details.version = first("version");
  details.architecture = first("architecture");
  details.maintainer = first("maintainer");
  details.homepage = safeHomepage(first("homepage"));
  const installedSize = first("installed-size");
  details.installedSize = installedSize && /^\d+$/.test(installedSize) ? `${installedSize} KiB` : installedSize;
  const downloadSize = first("size");
  details.downloadSize = downloadSize && /^\d+$/.test(downloadSize) ? `${downloadSize} B` : downloadSize;

  const description = fields.get("description") ?? fields.get("description-en");
  if (description) {
    details.summary = clean(description[0]);
    // Extended description lines start with one space; " ." stands for an empty line.
    details.description = joinDescription(
      description.slice(1).map((line) => {
        const body = line.replace(/^[ \t]/, "");
        return body.trim() === "." ? "" : body;
      }),
    );
  }
  return details;
}

// ── "Key : value" records (rpm -qi, dnf/yum info, pacman -Qi/-Si) ───────────

const ALIGNED_FIELD = /^([A-Za-z][A-Za-z0-9 ._()-]*?)\s*:(?:\s(.*))?$/;

function parseAligned(stdout: string, options: { descriptionRunsToEnd?: boolean } = {}): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  let current: string[] | null = null;
  let inDescription = false;

  for (const line of stdout.split("\n")) {
    if (inDescription && options.descriptionRunsToEnd) {
      // rpm prints the description verbatim after "Description :", until another package starts.
      if (/^Name\s*:/.test(line)) break;
      current?.push(line);
      continue;
    }
    if (!line.trim()) {
      // dnf/yum separate packages with blank lines; only the first one counts.
      if (fields.has("name")) break;
      continue;
    }
    const continuation = /^\s+:\s?(.*)$/.exec(line);
    if (continuation) {
      current?.push(continuation[1]);
      continue;
    }
    if (/^\s/.test(line)) {
      // pacman wraps long lists onto indented lines.
      if (current) current[current.length - 1] = `${current[current.length - 1]} ${line.trim()}`;
      continue;
    }
    const match = ALIGNED_FIELD.exec(line);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    // dnf/yum print section headers such as "Installed Packages"; they have no colon and are skipped above.
    if (key === "name" && fields.has("name")) break;
    current = [match[2] ?? ""];
    fields.set(key, current);
    inDescription = key === "description";
  }
  return fields;
}

function parseAlignedDetails(stdout: string, options: { descriptionRunsToEnd?: boolean } = {}): PackageInfoDetails {
  const fields = parseAligned(stdout, options);
  const first = (...keys: string[]) => {
    for (const key of keys) {
      const value = clean(fields.get(key)?.[0]);
      if (value) return value;
    }
    return null;
  };
  const details = emptyDetails();
  details.name = first("name");
  const version = first("version");
  const release = first("release");
  details.version = version && release ? `${version}-${release}` : version;
  details.architecture = first("architecture", "arch");
  details.homepage = safeHomepage(first("url", "www"));
  details.license = first("license", "licenses");
  details.maintainer = first("packager", "vendor", "maintainer");
  details.installedSize = first("installed size", "size", "flat size");
  details.downloadSize = first("download size");
  details.repository = first("repository", "from repo");
  details.summary = first("summary", "comment");

  const description = fields.get("description");
  if (description) {
    const text = joinDescription(description);
    if (details.summary) {
      details.description = text;
    } else {
      // pacman has a one-line description and no summary field.
      details.summary = text && !text.includes("\n") ? text : null;
      details.description = details.summary ? null : text;
    }
  }
  return details;
}

// ── apk info: "<name>-<version> <field>:" sections ─────────────────────────

function parseApk(stdout: string): PackageInfoDetails {
  const details = emptyDetails();
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of stdout.split("\n")) {
    const header = /^(\S+)\s+(description|webpage|installed size|license):\s*$/.exec(line);
    if (header) {
      if (!details.name) {
        const nameVersion = /^(.+?)-(\d[^-]*-r\d+)$/.exec(header[1]);
        details.name = nameVersion?.[1] ?? header[1];
        details.version = nameVersion?.[2] ?? null;
      }
      current = [];
      // A second package (another version) repeats the headers; keep the first.
      if (sections.has(header[2])) {
        current = null;
        continue;
      }
      sections.set(header[2], current);
      continue;
    }
    current?.push(line);
  }
  const text = (key: string) => joinDescription(sections.get(key) ?? []);
  details.summary = text("description");
  details.homepage = safeHomepage(text("webpage"));
  details.installedSize = text("installed size");
  details.license = text("license");
  return details;
}

// ── flatpak info: "Title - summary" header plus aligned fields ─────────────

function parseFlatpak(stdout: string): PackageInfoDetails {
  const details = emptyDetails();
  const fields = new Map<string, string>();
  // The "Name - summary" title comes before the fields and can wrap onto more lines.
  const titleLines: string[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*([A-Za-z][A-Za-z ]*?):\s(.*)$/.exec(line);
    if (match) {
      fields.set(match[1].trim().toLowerCase(), match[2].trim());
      continue;
    }
    if (fields.size === 0 && line.trim()) titleLines.push(line.trim());
  }
  if (titleLines.length > 0) {
    const title = titleLines.join(" ");
    const separator = title.indexOf(" - ");
    details.summary = clean(separator === -1 ? title : title.slice(separator + 3));
  }
  details.name = clean(fields.get("id"));
  details.version = clean(fields.get("version"));
  details.architecture = clean(fields.get("arch"));
  details.license = clean(fields.get("license"));
  details.installedSize = clean(fields.get("installed"));
  details.downloadSize = clean(fields.get("download"));
  details.repository = clean(fields.get("origin"));
  return details;
}

// ── snap info: YAML-like output ─────────────────────────────────────────────

function parseSnap(stdout: string): PackageInfoDetails {
  const details = emptyDetails();
  const fields = new Map<string, string>();
  const descriptionLines: string[] = [];
  let inDescription = false;
  for (const line of stdout.split("\n")) {
    if (inDescription) {
      if (/^\s/.test(line) || !line.trim()) {
        descriptionLines.push(line.replace(/^ {2}/, ""));
        continue;
      }
      inDescription = false;
    }
    const match = /^([a-z][a-z-]*):\s*(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] === "description") {
      const inline = match[2].trim();
      if (inline && inline !== "|" && inline !== ">") descriptionLines.push(inline);
      inDescription = true;
      continue;
    }
    fields.set(match[1], match[2].trim());
  }
  details.name = clean(fields.get("name"));
  details.summary = clean(fields.get("summary"));
  details.description = joinDescription(descriptionLines);
  details.maintainer = clean(fields.get("publisher"));
  const license = clean(fields.get("license"));
  details.license = license === "unset" ? null : license;
  details.homepage = safeHomepage(fields.get("website")) ?? safeHomepage(fields.get("store-url"));
  // "installed:   6.4   (29) 20kB -"
  const installed = /^(\S+)\s+\(\S+\)\s+(\S+)/.exec(fields.get("installed") ?? "");
  details.version = installed?.[1] ?? null;
  details.installedSize = installed?.[2] ?? null;
  details.repository = clean(fields.get("tracking"));
  return details;
}

/** Turn lookup output into display fields. Unknown formats return empty fields; the raw text is always shown too. */
export function parsePackageInfo(pkgManager: string, stdout: string): PackageInfoDetails {
  const text = stdout.replace(/\r\n?/g, "\n");
  switch (pkgManager) {
    case "apt":
    case "deb-get":
      return parseDebianControl(text);
    case "dnf":
    case "yum":
      return parseAlignedDetails(text, { descriptionRunsToEnd: /^Install Date\s*:/m.test(text) });
    case "pacman":
      return parseAlignedDetails(text);
    case "pkg":
      return parseAlignedDetails(text, { descriptionRunsToEnd: true });
    case "apk":
      return parseApk(text);
    case "flatpak":
      return parseFlatpak(text);
    case "snap":
      return parseSnap(text);
    default:
      return emptyDetails();
  }
}

export function hasPackageInfoDetails(details: PackageInfoDetails): boolean {
  return Object.values(details).some((value) => value !== null);
}
