import { execFileSync } from "child_process";
import { randomBytes } from "crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems } from "../../server/db/schema";
import credentialsRoutes from "../../server/routes/credentials";
import systemsRoutes from "../../server/routes/systems";
import { getEncryptor, initEncryptor } from "../../server/security";
import { buildCommandReference } from "../../server/services/command-reference";
import { createCredential } from "../../server/services/credential-service";
import { serializePackageManagerConfigs } from "../../server/package-manager-configs";
import {
  clearPackageInfoCache,
  clearPackageInfoCacheForTests,
  invalidatePackageInfoCache,
  listPackageInfoManagers,
} from "../../server/services/package-info-service";
import {
  createCustomPackageManager,
  createScript,
  getBuiltinScripts,
  importCustomPackageManagerBundle,
  listPackageManagerDefinitions,
  renderCommandTemplate,
  setSystemOverrides,
  updateScript,
} from "../../server/services/script-service";
import { initSSHManager } from "../../server/ssh/connection";
import {
  PACKAGE_INFO_MANAGERS,
  getBuiltinPackageInfoCommand,
  getBuiltinPackageInfoScriptCommand,
  parsePackageInfo,
  safeHomepage,
} from "../../server/ssh/package-info";
import { findPrivilegeEscalation } from "../../shared/privilege-escalation";

const APT_OUTPUT = `Package: curl
Version: 8.5.0-2ubuntu10.6
Priority: optional
Section: web
Origin: Ubuntu
Maintainer: Ubuntu Developers <ubuntu-devel-discuss@lists.ubuntu.com>
Installed-Size: 534
Depends: libc6 (>= 2.34), libcurl4t64 (= 8.5.0-2ubuntu10.6), zlib1g (>= 1:1.1.4)
Homepage: https://curl.se/
Size: 226552
Description: command line tool for transferring data with URL syntax
 curl is a command line tool for transferring data with URL syntax,
 supporting DICT, FILE, FTP, FTPS, GOPHER, HTTP, HTTPS.
 .
 curl supports SSL certificates, HTTP POST, HTTP PUT.

Package: curl
Version: 8.5.0-2ubuntu10
Description: an older record that must be ignored
`;

const RPM_OUTPUT = `Name        : curl
Version     : 8.6.0
Release     : 1.fc40
Architecture: x86_64
Install Date: Mon 01 Jan 2024 10:00:00 AM UTC
Group       : Unspecified
Size        : 750361
License     : curl
Signature   : RSA/SHA256, Tue 02 Jan 2024 08:00:00 AM UTC, Key ID 0727707ea15b79cc
Source RPM  : curl-8.6.0-1.fc40.src.rpm
Packager    : Fedora Project
Vendor      : Fedora Project
URL         : https://curl.se/
Summary     : A utility for getting files from remote servers (FTP, HTTP, and others)
Description :
curl is a command line tool for transferring data with URL syntax.

Note: this line has a colon and stays in the description.
`;

const DNF_OUTPUT = `Available Packages
Name         : htop
Version      : 3.3.0
Release      : 1.fc40
Architecture : x86_64
Size         : 182 k
Source       : htop-3.3.0-1.fc40.src.rpm
Repository   : updates
Summary      : Interactive process viewer
URL          : https://htop.dev/
License      : GPL-2.0-or-later
Description  : htop is an interactive text-mode process viewer for Linux, similar to
             : top(1).

`;

const PACMAN_OUTPUT = `Name            : linux
Version         : 6.7.5.arch1-1
Description     : The Linux kernel and modules
Architecture    : x86_64
URL             : https://github.com/archlinux/linux
Licenses        : GPL-2.0-only
Groups          : None
Depends On      : coreutils  kmod  initramfs  mkinitcpio
                  something-else
Installed Size  : 136.81 MiB
Packager        : Jan Alexander Steffens (heftig) <heftig@archlinux.org>
`;

const APK_OUTPUT = `busybox-1.36.1-r7 description:
Size optimized toolbox of many common UNIX utilities

busybox-1.36.1-r7 webpage:
https://busybox.net/

busybox-1.36.1-r7 installed size:
924 KiB

`;

const FLATPAK_OUTPUT = `
GNOME Calculator - Perform arithmetic, scientific or financial calculations

          ID: org.gnome.Calculator
         Ref: app/org.gnome.Calculator/x86_64/stable
        Arch: x86_64
      Branch: stable
     Version: 46.1
     License: GPL-3.0-or-later
      Origin: flathub
  Collection: org.flathub.Stable
Installation: system
   Installed: 6.9 MB
     Runtime: org.gnome.Platform/x86_64/46

      Commit: 0123456789abcdef
     Subject: Update to 46.1 (abc123)
        Date: 2024-05-01 10:00:00 +0000
`;

const SNAP_OUTPUT = `name:      hello-world
summary:   The 'hello-world' of snaps
publisher: Canonical*
store-url: https://snapcraft.io/hello-world
contact:   snaps@canonical.com
license:   unset
description: |
  This is a simple hello world example.

  It has a second paragraph.
commands:
  - hello-world.env
snap-id:      buPKUD3TKqCOgLEjjHx5kSiCpIs5cMuQ
tracking:     latest/stable
refresh-date: today at 10:00 UTC
channels:
  latest/stable:    6.4 2019-04-17 (29) 20kB -
installed:          6.4            (29) 20kB -
`;

describe("package info commands", () => {
  test("never use sudo and always quote the package", () => {
    for (const manager of PACKAGE_INFO_MANAGERS) {
      const command = getBuiltinPackageInfoCommand(manager, "lib.foo+bar")!;
      expect(command, manager).not.toMatch(/\bsudo\b/);
      expect(command, manager).toContain("'lib.foo+bar'");
      expect(getBuiltinPackageInfoScriptCommand(manager), manager).toContain("{{quotedPackage}}");
    }
  });

  test("are the built-in package_info scripts, which render to the same command", () => {
    for (const manager of PACKAGE_INFO_MANAGERS) {
      const script = getBuiltinScripts().find((candidate) => candidate.id === `builtin:${manager}:package_info`);
      expect(script, manager).toMatchObject({ readonly: true, operation: "package_info", pkgManager: manager });
      expect(script!.steps).toHaveLength(1);
      expect(findPrivilegeEscalation(script!.steps[0].command), manager).toBeNull();
      const rendered = renderCommandTemplate(script!.steps[0].command, { pkgManager: manager, packages: ["lib.foo+bar"] });
      expect(rendered.split("\n").filter((line) => !line.startsWith("#")).join("\n"), manager)
        .toBe(getBuiltinPackageInfoCommand(manager, "lib.foo+bar"));
    }
  });

  test("rejects package names that could escape the shell", () => {
    for (const name of ["", "-rf", "a;id", "a b", "$(id)", "a'b", "../etc"]) {
      expect(() => getBuiltinPackageInfoCommand("apt", name), name).toThrow(/Invalid package name/);
    }
  });

  test("returns null for managers without a built-in lookup", () => {
    expect(getBuiltinPackageInfoCommand("pipx", "black")).toBeNull();
    expect(getBuiltinPackageInfoCommand("__proto__", "x")).toBeNull();
  });

  test("falls back from the repository record to the local database", () => {
    const binDir = mkdtempSync(join(tmpdir(), "ludash-package-info-bin-"));
    try {
      writeFileSync(join(binDir, "apt-cache"), "#!/bin/sh\necho 'E: No packages found' >&2\nexit 100\n");
      writeFileSync(join(binDir, "dpkg-query"), "#!/bin/sh\nprintf 'dpkg:%s\\n' \"$@\"\n");
      writeFileSync(join(binDir, "rpm"), "#!/bin/sh\n[ \"$1\" = -q ] && [ \"$2\" = --quiet ] && exit 1\necho rpm\n");
      writeFileSync(join(binDir, "dnf"), "#!/bin/sh\nprintf 'dnf:%s\\n' \"$@\"\n");
      for (const name of ["apt-cache", "dpkg-query", "rpm", "dnf"]) chmodSync(join(binDir, name), 0o755);
      const run = (command: string) => execFileSync("sh", ["-c", command], {
        env: { PATH: `${binDir}:/usr/bin:/bin` },
        encoding: "utf8",
      });

      expect(run(getBuiltinPackageInfoCommand("apt", "local-tool")!)).toBe("dpkg:-s\ndpkg:local-tool\n");
      expect(run(getBuiltinPackageInfoCommand("dnf", "htop")!)).toBe("dnf:-q\ndnf:-C\ndnf:info\ndnf:htop\n");
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe("package info parsers", () => {
  test("parses apt records and keeps only the first version", () => {
    expect(parsePackageInfo("apt", APT_OUTPUT)).toEqual({
      name: "curl",
      version: "8.5.0-2ubuntu10.6",
      architecture: null,
      summary: "command line tool for transferring data with URL syntax",
      description: "curl is a command line tool for transferring data with URL syntax,\nsupporting DICT, FILE, FTP, FTPS, GOPHER, HTTP, HTTPS.\n\ncurl supports SSL certificates, HTTP POST, HTTP PUT.",
      homepage: "https://curl.se/",
      license: null,
      maintainer: "Ubuntu Developers <ubuntu-devel-discuss@lists.ubuntu.com>",
      installedSize: "534 KiB",
      downloadSize: "226552 B",
      // The Debian section ("web") is not a repository, so it is not reported as one.
      repository: null,
    });
  });

  test("reads translated apt descriptions", () => {
    expect(parsePackageInfo("apt", "Package: vim\nVersion: 9.1\nDescription-en: Vi IMproved\n enhanced vi editor\n"))
      .toMatchObject({ summary: "Vi IMproved", description: "enhanced vi editor" });
  });

  test("parses rpm -qi with a free-form description", () => {
    expect(parsePackageInfo("dnf", RPM_OUTPUT)).toMatchObject({
      name: "curl",
      version: "8.6.0-1.fc40",
      architecture: "x86_64",
      summary: "A utility for getting files from remote servers (FTP, HTTP, and others)",
      description: "curl is a command line tool for transferring data with URL syntax.\n\nNote: this line has a colon and stays in the description.",
      homepage: "https://curl.se/",
      license: "curl",
      maintainer: "Fedora Project",
      installedSize: "750361",
    });
  });

  test("parses dnf info continuation lines", () => {
    expect(parsePackageInfo("dnf", DNF_OUTPUT)).toMatchObject({
      name: "htop",
      version: "3.3.0-1.fc40",
      summary: "Interactive process viewer",
      description: "htop is an interactive text-mode process viewer for Linux, similar to\ntop(1).",
      repository: "updates",
      license: "GPL-2.0-or-later",
    });
  });

  test("parses pacman -Qi", () => {
    expect(parsePackageInfo("pacman", PACMAN_OUTPUT)).toMatchObject({
      name: "linux",
      version: "6.7.5.arch1-1",
      summary: "The Linux kernel and modules",
      description: null,
      homepage: "https://github.com/archlinux/linux",
      license: "GPL-2.0-only",
      installedSize: "136.81 MiB",
    });
  });

  test("parses apk info sections", () => {
    expect(parsePackageInfo("apk", APK_OUTPUT)).toMatchObject({
      name: "busybox",
      version: "1.36.1-r7",
      summary: "Size optimized toolbox of many common UNIX utilities",
      homepage: "https://busybox.net/",
      installedSize: "924 KiB",
    });
  });

  test("parses flatpak info", () => {
    expect(parsePackageInfo("flatpak", FLATPAK_OUTPUT)).toMatchObject({
      name: "org.gnome.Calculator",
      version: "46.1",
      summary: "Perform arithmetic, scientific or financial calculations",
      license: "GPL-3.0-or-later",
      repository: "flathub",
      installedSize: "6.9 MB",
    });
  });

  test("joins a wrapped flatpak title", () => {
    const output = "\nCodecs Extra Extension - This extension contains patent-restricted codecs not\nshipped in Platform\n\n          ID: org.freedesktop.Platform.codecs-extra\n";
    expect(parsePackageInfo("flatpak", output)).toMatchObject({
      name: "org.freedesktop.Platform.codecs-extra",
      summary: "This extension contains patent-restricted codecs not shipped in Platform",
    });
  });

  test("parses snap info", () => {
    expect(parsePackageInfo("snap", SNAP_OUTPUT)).toMatchObject({
      name: "hello-world",
      summary: "The 'hello-world' of snaps",
      description: "This is a simple hello world example.\n\nIt has a second paragraph.",
      maintainer: "Canonical*",
      license: null,
      homepage: "https://snapcraft.io/hello-world",
      version: "6.4",
      installedSize: "20kB",
      repository: "latest/stable",
    });
  });

  test("returns empty fields for output it does not understand", () => {
    expect(Object.values(parsePackageInfo("apt", "garbage without fields")).every((value) => value === null)).toBe(true);
  });

  test("only links http(s) homepages", () => {
    expect(safeHomepage("https://example.org/a b")).toBe("https://example.org/a");
    expect(safeHomepage("javascript:alert(1)")).toBeNull();
    expect(safeHomepage("file:///etc/passwd")).toBeNull();
    expect(safeHomepage("not a url")).toBeNull();
    expect(parsePackageInfo("apt", "Package: x\nHomepage: javascript:alert(1)\n").homepage).toBeNull();
  });
});

describe("package info and sudoers", () => {
  test("lists the lookups in the command reference without adding sudoers rules", () => {
    const managers = ["apt", "dnf", "yum", "pacman", "apk", "pkg", "flatpak", "snap", "deb-get"];
    const reference = buildCommandReference({
      pkgManager: null,
      detectedPkgManagers: JSON.stringify(managers),
      disabledPkgManagers: null,
      pkgManagerConfigs: null,
    });

    const lookups = reference.exact.filter((entry) => entry.category === "package_info");
    expect(lookups.map((entry) => entry.pkgManager).sort()).toEqual([...managers].sort());
    expect(reference.sudoers.some((entry) => entry.category === "package_info")).toBe(false);
    expect(reference.warnings.some((warning) => warning.category === "package_info")).toBe(false);
    for (const entry of reference.sudoers) {
      expect(entry.command).not.toMatch(/apt-cache|dpkg-query -s|rpm -qi|pacman -[QS]i|apk info|flatpak info|snap info/);
    }
  });
});

describe("package info route", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-package-info-route-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    clearPackageInfoCacheForTests();
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createSystem(detected: string[], disabled: string[] = []) {
    return getDb().insert(systems).values({
      name: "Info host",
      hostname: "info.local",
      port: 22,
      authType: "password",
      username: "updater",
      encryptedSudoPassword: getEncryptor().encrypt("sudo-password"),
      pkgManager: detected[0] ?? null,
      detectedPkgManagers: JSON.stringify(detected),
      disabledPkgManagers: JSON.stringify(disabled),
    }).returning({ id: systems.id }).get().id;
  }

  function createApp() {
    const app = new Hono();
    app.route("/api/systems", systemsRoutes);
    return app;
  }

  function mockSsh(results: Array<{ stdout?: string; stderr?: string; exitCode?: number }>) {
    const sshManager = initSSHManager(1, 1, 1, getEncryptor());
    (sshManager as any).connect = vi.fn(async () => ({}));
    (sshManager as any).disconnect = vi.fn();
    const queue = [...results];
    (sshManager as any).runCommand = vi.fn(async () => {
      const next = queue.shift() ?? {};
      return { stdout: next.stdout ?? "", stderr: next.stderr ?? "", exitCode: next.exitCode ?? 0 };
    });
    return sshManager as any;
  }

  const get = (app: Hono, systemId: number, query: string) =>
    app.request(`/api/systems/${systemId}/package-info?${query}`);

  test("returns parsed details and runs the lookup without sudo", async () => {
    const systemId = createSystem(["apt"]);
    const sshManager = mockSsh([{ stdout: APT_OUTPUT }]);

    const response = await get(createApp(), systemId, "pkgManager=apt&package=curl");
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      pkgManager: "apt",
      packageName: "curl",
      details: { summary: "command line tool for transferring data with URL syntax", homepage: "https://curl.se/" },
    });
    expect(body.raw).toContain("Package: curl");
    const [, command, timeout, sudoPassword, , , options] = sshManager.runCommand.mock.calls[0];
    expect(command.endsWith(`\n${getBuiltinPackageInfoCommand("apt", "curl")}`)).toBe(true);
    expect(findPrivilegeEscalation(command)).toBeNull();
    expect(timeout).toBe(20);
    expect(sudoPassword).toBeUndefined();
    expect(options).toEqual({ secretInput: null });
    expect(sshManager.disconnect).toHaveBeenCalledTimes(1);
  });

  test("serves repeated lookups from the cache until refreshed or invalidated", async () => {
    const systemId = createSystem(["apt"]);
    const sshManager = mockSsh([{ stdout: APT_OUTPUT }, { stdout: APT_OUTPUT }, { stdout: APT_OUTPUT }]);
    const app = createApp();

    await get(app, systemId, "pkgManager=apt&package=curl");
    await get(app, systemId, "pkgManager=apt&package=curl");
    expect(sshManager.runCommand).toHaveBeenCalledTimes(1);

    await get(app, systemId, "pkgManager=apt&package=curl&refresh=1");
    expect(sshManager.runCommand).toHaveBeenCalledTimes(2);

    invalidatePackageInfoCache(systemId);
    await get(app, systemId, "pkgManager=apt&package=curl");
    expect(sshManager.runCommand).toHaveBeenCalledTimes(3);
  });

  test("does not cache or share a lookup that was running when a check invalidated the cache", async () => {
    const systemId = createSystem(["apt"]);
    const sshManager = mockSsh([]);
    const releases: Array<(stdout: string) => void> = [];
    sshManager.runCommand = vi.fn(() => new Promise((resolve) => {
      releases.push((stdout) => resolve({ stdout, stderr: "", exitCode: 0 }));
    }));
    const app = createApp();
    const oldOutput = APT_OUTPUT;
    const newOutput = APT_OUTPUT.replace("Version: 8.5.0-2ubuntu10.6", "Version: 8.5.0-2ubuntu10.7");

    const before = get(app, systemId, "pkgManager=apt&package=curl");
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    // A check rewrites the inventory while the first lookup is still running.
    invalidatePackageInfoCache(systemId);

    // A request after the invalidation does not join the older lookup.
    const after = get(app, systemId, "pkgManager=apt&package=curl");
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[0](oldOutput);
    releases[1](newOutput);
    expect((await (await before).json()).details.version).toBe("8.5.0-2ubuntu10.6");
    expect((await (await after).json()).details.version).toBe("8.5.0-2ubuntu10.7");

    // Only the post-invalidation result was cached.
    const cached = await (await get(app, systemId, "pkgManager=apt&package=curl")).json();
    expect(cached.details.version).toBe("8.5.0-2ubuntu10.7");
    expect(sshManager.runCommand).toHaveBeenCalledTimes(2);
  });

  test("reads the new host after the system's connection target changes", async () => {
    const systemId = createSystem(["apt"]);
    const sshManager = mockSsh([
      { stdout: APT_OUTPUT },
      { stdout: APT_OUTPUT.replace("Version: 8.5.0-2ubuntu10.6", "Version: 7.88.1") },
      { stdout: APT_OUTPUT },
    ]);
    const app = createApp();

    await get(app, systemId, "pkgManager=apt&package=curl");
    // Changed outside the system routes, so only the cache key can notice.
    getDb().update(systems).set({ hostname: "other-host.local" }).run();
    const moved = await (await get(app, systemId, "pkgManager=apt&package=curl")).json();

    expect(moved.details.version).toBe("7.88.1");
    expect(sshManager.runCommand).toHaveBeenCalledTimes(2);
    expect(sshManager.connect.mock.calls[1][0].hostname).toBe("other-host.local");

    // Connection changes made through the routes (system, jump host, credential) clear everything.
    clearPackageInfoCache();
    await get(app, systemId, "pkgManager=apt&package=curl");
    expect(sshManager.runCommand).toHaveBeenCalledTimes(3);
  });

  test("reads the host again after the system's credential is edited", async () => {
    const credentialId = createCredential({
      name: "Updater login",
      kind: "usernamePassword",
      payload: { username: "updater", password: "first-password" },
    });
    const systemId = createSystem(["apt"]);
    getDb().update(systems).set({ credentialId }).run();
    const sshManager = mockSsh([{ stdout: APT_OUTPUT }, { stdout: APT_OUTPUT }]);
    const app = createApp();
    app.route("/api/credentials", credentialsRoutes);

    await get(app, systemId, "pkgManager=apt&package=curl");
    const update = await app.request(`/api/credentials/${credentialId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Updater login", payload: { username: "other-user", password: "(stored)" } }),
    });
    expect(update.status).toBe(200);
    await get(app, systemId, "pkgManager=apt&package=curl");

    expect(sshManager.runCommand).toHaveBeenCalledTimes(2);
  });

  test("exposes a details version that changes when the cache is dropped", async () => {
    const systemId = createSystem(["apt"]);
    const app = createApp();
    const version = async () => (await (await app.request(`/api/systems/${systemId}`)).json()).system.packageInfoVersion;

    const first = await version();
    expect(typeof first).toBe("string");
    expect(await version()).toBe(first);
    invalidatePackageInfoCache(systemId);
    const afterCheck = await version();
    expect(afterCheck).not.toBe(first);
    clearPackageInfoCache();
    expect(await version()).not.toBe(afterCheck);
  });

  test("shares one SSH lookup between concurrent requests", async () => {
    const systemId = createSystem(["apt"]);
    const sshManager = mockSsh([{ stdout: APT_OUTPUT }]);
    const app = createApp();

    const responses = await Promise.all([
      get(app, systemId, "pkgManager=apt&package=curl"),
      get(app, systemId, "pkgManager=apt&package=curl"),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(sshManager.runCommand).toHaveBeenCalledTimes(1);
  });

  test.each([
    { name: "missing parameters", detected: ["apt"], query: "pkgManager=apt", status: 400 },
    { name: "an invalid package name", detected: ["apt"], query: "pkgManager=apt&package=a%3Bid", status: 400 },
    { name: "an inactive manager", detected: ["apt"], query: "pkgManager=dnf&package=curl", status: 404 },
    { name: "a disabled manager", detected: ["apt", "snap"], disabled: ["snap"], query: "pkgManager=snap&package=core", status: 404 },
    { name: "an unknown manager", detected: ["pipx"], query: "pkgManager=pipx&package=black", status: 422 },
  ])("rejects $name without connecting", async ({ detected, disabled, query, status }) => {
    const systemId = createSystem(detected, disabled);
    const sshManager = mockSsh([]);

    const response = await get(createApp(), systemId, query);

    expect(response.status).toBe(status);
    expect(sshManager.connect).not.toHaveBeenCalled();
  });

  test("reports a failed lookup with the sanitized error output", async () => {
    const systemId = createSystem(["pacman"]);
    mockSsh([{ stderr: "error: package 'nope' was not found\n", exitCode: 1 }]);

    const response = await get(createApp(), systemId, "pkgManager=pacman&package=nope");

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "error: package 'nope' was not found" });
  });

  test("reports an empty successful lookup as not found", async () => {
    const systemId = createSystem(["apk"]);
    mockSsh([{ stdout: "" }]);

    const response = await get(createApp(), systemId, "pkgManager=apk&package=nope");

    expect(response.status).toBe(404);
  });
  test("runs a custom manager's package_info script and returns its output as text", async () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    createScript({
      name: "Show Linuxbrew formula",
      type: "package_manager",
      operation: "package_info",
      pkgManager: "brewlinux",
      steps: [{ label: "Show formula", command: "# Reads Homebrew's cache; no sudo needed.\nbrew info {{quotedPackage}}" }],
    });
    const systemId = createSystem(["apt", "brewlinux"]);
    const sshManager = mockSsh([{ stdout: "==> wget: stable 1.24.5\nInternet file retriever\n" }]);

    const response = await get(createApp(), systemId, "pkgManager=brewlinux&package=wget");
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.raw).toBe("==> wget: stable 1.24.5\nInternet file retriever\n");
    expect(Object.values(body.details).every((value) => value === null)).toBe(true);
    const [, command, , sudoPassword] = sshManager.runCommand.mock.calls[0];
    expect(command).toBe("# Reads Homebrew's cache; no sudo needed.\nbrew info 'wget'");
    expect(sudoPassword).toBeUndefined();
  });

  test("gives a custom script its manager's secrets on stdin, never in the command", async () => {
    const token = "ghp_packageInfoTokenValue123456";
    createCustomPackageManager({
      name: "release-tool",
      label: "release-tool",
      configEntries: [{ key: "githubToken", defaultValue: "", secret: true, envVar: "RELEASE_TOOL_TOKEN", sudoEnvKeep: false }],
    });
    createScript({
      name: "Show release",
      type: "package_manager",
      operation: "package_info",
      pkgManager: "release-tool",
      steps: [{ label: "Show release", command: "release-tool info {{quotedPackage}}" }],
    });
    const systemId = createSystem(["release-tool"]);
    const secretId = createCredential({ name: "token", kind: "secret", payload: { value: token } });
    getDb().update(systems)
      .set({ pkgManagerSecretRefs: JSON.stringify({ "release-tool": { githubToken: secretId } }) })
      .run();
    const sshManager = mockSsh([{ stdout: "obsidian 1.12.7\n" }]);

    const response = await get(createApp(), systemId, "pkgManager=release-tool&package=obsidian");

    expect(response.status).toBe(200);
    const [, command, , sudoPassword, , , options] = sshManager.runCommand.mock.calls[0];
    expect(command).toBe("release-tool info 'obsidian'");
    expect(command).not.toContain(token);
    expect(sudoPassword).toBeUndefined();
    expect(options.secretInput.envVars).toEqual(["RELEASE_TOOL_TOKEN"]);
  });

  test("redacts credentials in the parsed fields as well as the raw output", async () => {
    const systemId = createSystem(["apt"]);
    mockSsh([{
      stdout: [
        "Package: internal-tool",
        "Version: 1.0",
        "Homepage: https://deploy:hunter22@git.example.org/tool",
        "Description: internal tool",
        " Configure it with TOKEN=abcdef123456 in the environment.",
        "",
      ].join("\n"),
    }]);

    const body = await (await get(createApp(), systemId, "pkgManager=apt&package=internal-tool")).json();

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("hunter22");
    expect(serialized).not.toContain("abcdef123456");
    expect(body.details.homepage).toBe("https://git.example.org/tool");
    expect(body.details.description).toContain("TOKEN=***");
    expect(body.raw).toContain("TOKEN=***");
  });

  test("refuses a lookup whose config value adds sudo, without connecting", async () => {
    createCustomPackageManager({
      name: "brewlinux",
      label: "Linuxbrew",
      configEntries: [{ key: "brewCommand", defaultValue: "brew" }],
    });
    createScript({
      name: "Show Linuxbrew formula",
      type: "package_manager",
      operation: "package_info",
      pkgManager: "brewlinux",
      steps: [{ label: "Show formula", command: "{{config.brewCommand}} info {{quotedPackage}}" }],
    });
    const systemId = createSystem(["brewlinux"]);
    getDb().update(systems).set({
      pkgManagerConfigs: serializePackageManagerConfigs(
        { brewlinux: { brewCommand: "sudo brew" } } as never,
        listPackageManagerDefinitions(),
      ),
    }).run();
    const sshManager = mockSsh([]);

    const response = await get(createApp(), systemId, "pkgManager=brewlinux&package=wget");

    expect(response.status).toBe(422);
    expect((await response.json()).error).toContain("must run without sudo");
    expect(sshManager.connect).not.toHaveBeenCalled();
  });

  test("looks up a package that is itself called sudo", async () => {
    const systemId = createSystem(["apt"]);
    const sshManager = mockSsh([{ stdout: "Package: sudo\nVersion: 1.9.15\nDescription: Provide limited super user privileges\n" }]);

    const response = await get(createApp(), systemId, "pkgManager=apt&package=sudo");

    expect(response.status).toBe(200);
    expect(sshManager.runCommand.mock.calls[0][1]).toContain("apt-cache show --no-all-versions 'sudo'");
  });

  test("lists built-in managers and custom managers with a package_info script", () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    createCustomPackageManager({ name: "pipx", label: "pipx" });
    createScript({
      name: "Show Linuxbrew formula",
      type: "package_manager",
      operation: "package_info",
      pkgManager: "brewlinux",
      steps: [{ label: "Show formula", command: "brew info {{quotedPackage}}" }],
    });
    const systemId = createSystem(["apt", "brewlinux", "pipx", "snap"], ["snap"]);
    const system = getDb().select().from(systems).all()[0];

    expect(listPackageInfoManagers(systemId, system)).toEqual(["apt", "brewlinux"]);
  });

  test("reports a custom manager without a package_info script without connecting", async () => {
    createCustomPackageManager({ name: "pipx", label: "pipx" });
    const systemId = createSystem(["pipx"]);
    const sshManager = mockSsh([]);

    const response = await get(createApp(), systemId, "pkgManager=pipx&package=black");

    expect(response.status).toBe(422);
    expect(sshManager.connect).not.toHaveBeenCalled();
  });

  test("uses a system's override for a built-in manager and still parses its output", async () => {
    const override = createScript({
      name: "APT details from dpkg only",
      type: "package_manager",
      operation: "package_info",
      pkgManager: "apt",
      steps: [{ label: "Read dpkg", command: "dpkg-query -s {{quotedPackage}}" }],
    });
    const systemId = createSystem(["apt"]);
    setSystemOverrides(systemId, { "apt/package_info": override.id });
    const sshManager = mockSsh([{ stdout: APT_OUTPUT }, { stdout: APT_OUTPUT }]);
    const app = createApp();

    const body = await (await get(app, systemId, "pkgManager=apt&package=curl")).json();
    expect(sshManager.runCommand.mock.calls[0][1]).toBe("dpkg-query -s 'curl'");
    expect(body.details.homepage).toBe("https://curl.se/");

    // Editing the script changes the cache key, so the next lookup runs the new command.
    updateScript(override.id, { steps: [{ label: "Read dpkg", command: "LC_ALL=C dpkg-query -s {{quotedPackage}}" }] });
    await get(app, systemId, "pkgManager=apt&package=curl");
    expect(sshManager.runCommand.mock.calls[1]?.[1]).toBe("LC_ALL=C dpkg-query -s 'curl'");
  });

  test("lists a custom manager's lookup in the command reference without sudoers rules", () => {
    createCustomPackageManager({ name: "brewlinux", label: "Linuxbrew" });
    createScript({
      name: "Show Linuxbrew formula",
      type: "package_manager",
      operation: "package_info",
      pkgManager: "brewlinux",
      steps: [{ label: "Show formula", command: "brew info {{quotedPackage}}" }],
    });
    const systemId = createSystem(["brewlinux"]);

    const reference = buildCommandReference({
      id: systemId,
      pkgManager: "brewlinux",
      detectedPkgManagers: JSON.stringify(["brewlinux"]),
      disabledPkgManagers: null,
    });

    expect(reference.exact.find((entry) => entry.id === "package-info:brewlinux")?.command).toBe("brew info '<package>'");
    expect(reference.sudoers.filter((entry) => entry.category === "package_info")).toEqual([]);
    expect(reference.warnings.filter((entry) => entry.category === "package_info")).toEqual([]);
  });
});

describe("package_info scripts never escalate privileges", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-package-info-scripts-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const packageInfoScript = (command: string) => ({
    name: "Details",
    type: "package_manager" as const,
    operation: "package_info" as const,
    pkgManager: "apt",
    steps: [{ label: "Details", command }],
  });

  test.each([
    ["the sudo placeholder", "{{sudo:apt-cache show {{quotedPackage}}}}", "{{sudo:COMMAND}}"],
    ["plain sudo", "sudo apt-cache show {{quotedPackage}}", "sudo"],
    ["sudo after a pipe", "echo x | sudo -n tee /dev/null", "sudo"],
    ["sudo by path", "/usr/bin/sudo apt-cache show {{quotedPackage}}", "sudo"],
    ["sudo in a command substitution", "echo \"$(sudo cat /etc/shadow)\"", "sudo"],
    ["doas", "doas apk info {{quotedPackage}}", "doas"],
    ["pkexec", "true && pkexec dnf info {{quotedPackage}}", "pkexec"],
    ["run0", "run0 snap info {{quotedPackage}}", "run0"],
  ])("rejects %s", (_name, command, found) => {
    expect(findPrivilegeEscalation(command)).toBe(found);
    expect(() => createScript(packageInfoScript(command))).toThrow(`remove ${found}`);
  });

  test.each([
    ["double-quoted sudo", '"sudo" apt-cache show {{quotedPackage}}'],
    ["single-quoted sudo by path", "'/usr/bin/sudo' apt-cache show {{quotedPackage}}"],
    ["sudo split by empty quotes", "su''do apt-cache show {{quotedPackage}}"],
    ["backslash-escaped sudo", "\\sudo apt-cache show {{quotedPackage}}"],
    ["sudo stored in a variable", "run=sudo; $run apt-cache show {{quotedPackage}}"],
    ["quoted doas by path", '"/usr/local/bin/doas" apk info {{quotedPackage}}'],
  ])("rejects %s, which the shell still runs", (_name, command) => {
    expect(findPrivilegeEscalation(command)).not.toBeNull();
    expect(() => createScript(packageInfoScript(command))).toThrow(/remove (sudo|doas)/);
  });

  test("allows comments and words that only contain sudo", () => {
    for (const command of [
      "# no sudo here: details are world-readable\napt-cache show {{quotedPackage}}",
      "grep -c pseudo /etc/sudoers.d/README || apt-cache show {{quotedPackage}}",
    ]) {
      expect(findPrivilegeEscalation(command), command).toBeNull();
      expect(createScript(packageInfoScript(command)).operation).toBe("package_info");
    }
  });

  test("example bundles import with their package details scripts", () => {
    const examplesDir = join(__dirname, "../../examples");
    const withDetails: string[] = [];
    for (const file of readdirSync(examplesDir).filter((name) => name.endsWith(".json"))) {
      const result = importCustomPackageManagerBundle(JSON.parse(readFileSync(join(examplesDir, file), "utf8")));
      for (const script of result.scripts.filter((candidate) => candidate.operation === "package_info")) {
        withDetails.push(result.manager.name);
        for (const step of script.steps) {
          const rendered = renderCommandTemplate(step.command, { pkgManager: result.manager.name, packages: ["demo-pkg"] });
          expect(findPrivilegeEscalation(rendered), file).toBeNull();
          expect(rendered, file).toContain("'demo-pkg'");
        }
      }
    }
    expect(withDetails.sort()).toEqual(["docker-compose", "mailcow", "npm-global", "pip-user", "pipx"]);
  });

  test("keeps sudo allowed in other operations", () => {
    expect(createScript({
      ...packageInfoScript("{{sudo:apt-get install --only-upgrade -y {{packages}}}}"),
      operation: "upgrade_selected",
    }).operation).toBe("upgrade_selected");
  });
});
