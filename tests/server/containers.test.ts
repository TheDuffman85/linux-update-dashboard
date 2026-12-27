import { spawnSync } from "node:child_process";
import { watchtowerCleanup } from "../../server/ssh/parsers/containers";
import { containerDetectionWarning, getPackageManagerDetectionCommands } from "../../server/ssh/detector";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getBuiltinInstalledPackageCommand, parseBuiltinInstalledPackages } from "../../server/ssh/installed-packages";
import { getParser } from "../../server/ssh/parsers";
import { renderCommandTemplate } from "../../server/services/script-service";
import { getWatchtowerImage } from "../../server/watchtower-image";
import { normalizePackageManagerConfigs, validatePackageManagerConfigsInput } from "../../server/package-manager-configs";
import { normalizePackageManagerConfigs as normalizeClient } from "../../client/lib/package-manager-configs";
import { parseWatchtowerArgs } from "../../shared/containers";

const enabled = { watchtowerEnabled: true };

/** Watchtower prints its report with Go's json.MarshalIndent, which this matches. */
const watchtowerReport = (containers: unknown[]) => JSON.stringify({ containers }, null, 2);

describe("Watchtower image", () => {
  const image = (LUDASH_WATCHTOWER_IMAGE?: string, LUDASH_WATCHTOWER_TAG?: string) =>
    getWatchtowerImage({ LUDASH_WATCHTOWER_IMAGE, LUDASH_WATCHTOWER_TAG } as NodeJS.ProcessEnv);

  test("is pinned, and each part can be overridden", () => {
    expect(image()).toMatch(/^docker\.io\/nickfedor\/watchtower:\d+\.\d+\.\d+$/);
    expect(image(" ", "")).toBe(image());
    expect(image(undefined, "1.24.0")).toBe("docker.io/nickfedor/watchtower:1.24.0");
    expect(image("registry.example.com:5000/mirror/watchtower", "latest"))
      .toBe("registry.example.com:5000/mirror/watchtower:latest");
    expect(image("localhost/watchtower", "1")).toBe("localhost/watchtower:1");
  });

  test("rejects tags in the name and anything the shell could interpret", () => {
    for (const name of ["nickfedor/watchtower:1.0", "a/b@sha256:abc", "a/b; id", "$(id)", "--privileged", "https://a/b", "a/b/", "a b"]) {
      expect(() => image(name), name).toThrow(/LUDASH_WATCHTOWER_IMAGE/);
    }
    for (const version of ["1.0; id", "$(id)", "-x", "a/b", "1 2", "1\n2"]) {
      expect(() => image(undefined, version), version).toThrow(/LUDASH_WATCHTOWER_TAG/);
    }
  });
});

describe("additional Watchtower options", () => {
  test("are split like a command line, and joined with their value", () => {
    expect(parseWatchtowerArgs("")).toEqual([]);
    expect(parseWatchtowerArgs("  --cleanup   --stop-timeout 1m\n--scope=prod ")).toEqual(["--cleanup", "--stop-timeout=1m", "--scope=prod"]);
    expect(parseWatchtowerArgs(`--skip-image-names "a b,c" --scope='it"s' --scope "--x"`))
      .toEqual(["--skip-image-names=a b,c", '--scope=it"s', "--scope=--x"]);
    // Shell syntax is only text.
    expect(parseWatchtowerArgs("--scope $(id);`id`|x")).toEqual(["--scope=$(id);`id`|x"]);
    // Not a container name: Watchtower rejects the value of a switch.
    expect(parseWatchtowerArgs("--cleanup web")).toEqual(["--cleanup=web"]);
    // An option it does not know can only be set with a value.
    expect(parseWatchtowerArgs("--new-switch=true --scope= --scope ''")).toEqual(["--new-switch=true", "--scope=", "--scope="]);
    expect(parseWatchtowerArgs("--log-level debug --notify=x")).toEqual(["--log-level=debug", "--notify=x"]);
  });

  test.each([
    ["web", "unexpected value"], ["--cleanup web db", "unexpected value"], ["--scope=a b", "unexpected value"],
    ["-c", "long form"], ["-cR", "long form"], ["--", "long form"], ["--Cleanup", "long form"],
    ['--scope "a', "unclosed quote"], ["--scope it's", "unclosed quote"],
    ["--scope {{package}}", "placeholders"],
    ["--run-once=false", "--run-once"], ['--"monitor-only"=false', "--monitor-only"], ["--porcelain v1", "--porcelain"],
    ["--include-stopped", "--include-stopped"], ["--cooldown-delay 1h", "--cooldown-delay"],
    ["--revive-stopped", "--revive-stopped"], ["--revive-stopped=true", "--revive-stopped"],
    // Would take the next argument, such as --monitor-only or the name of a container.
    ["--disable-containers", "needs a value for --disable-containers"], ["--scope --cleanup", "needs a value for --scope"],
    ["--cleanup --stop-timeout", "needs a value for --stop-timeout"], ["--new-switch", "needs a value for --new-switch"],
    ["--label-take-precedence", "--label-take-precedence"], ["--schedule '@daily'", "--schedule"], ["--interval 5", "--interval"],
    ["--host tcp://x", "--host"], ["--http-api-token x", "--http-api-token"], ["--trace", "--trace"],
    ["--log-level TRACE", "--log-level trace"], ['--log-level " trace "', "--log-level trace"], ["--log-level='\ttrace\u0085'", "--log-level trace"], ["--notification-url x://y", "--notification-url"],
    ["--notifications slack", "--notifications"], ["--notifications-level info", "--notifications-level"],
    ["--git-password x", "--git-password"], ["--help", "--help"],
  ])("rejects %s", (value, message) => {
    expect(() => parseWatchtowerArgs(value)).toThrow(message);
  });
});

describe.each(["docker", "podman"])("%s", engine => {
  const parser = getParser(engine)!;
  afterEach(() => vi.unstubAllEnvs());

  test("requires explicit opt-in and validates options", () => {
    expect(parser.getCheckCommands()).toEqual([]);
    expect(parser.getUpgradeAllCommand()).toBe("");
    expect(parser.getUpgradePackageCommand("web", { watchtowerEnabled: false })).toBe("");
    const config = { [engine]: enabled };
    expect(normalizePackageManagerConfigs(config)).toEqual(config);
    expect(normalizeClient(config)).toEqual(config);
    expect(validatePackageManagerConfigsInput(config)).toBeNull();
    for (const invalid of [{ watchtowerEnabled: "true" }, { watchtowerEnabled: 1 }, { watchtowerMode: "existing" }]) {
      expect(validatePackageManagerConfigsInput({ [engine]: invalid })).toBeTruthy();
    }
  });

  test("runs once, with monitor-only restricted to checks", () => {
    const [check] = parser.getCheckCommands(enabled);
    expect(check).toContain(engine + " run --rm");
    expect(check).toContain(engine === "docker" ? "/var/run/docker.sock" : "/podman/podman.sock");
    expect(check).toContain("--run-once --porcelain json --monitor-only");
    expect(parser.getUpgradeAllCommand(enabled)).not.toContain("--monitor-only");
    expect(parser.getUpgradePackagesCommand(["web.1", "db"], enabled)).toContain("'web[.]1' 'db'");
  });

  test("includes stopped containers in every run only when asked to, and never starts them", () => {
    const config = { [engine]: { ...enabled, watchtowerIncludeStopped: true } };
    expect(validatePackageManagerConfigsInput(config)).toBeNull();
    expect(normalizePackageManagerConfigs(config)).toEqual(config);
    expect(normalizeClient(config)).toEqual(config);
    for (const invalid of ["true", 1, null]) {
      expect(validatePackageManagerConfigsInput({ [engine]: { watchtowerIncludeStopped: invalid } }), String(invalid)).toBeTruthy();
      expect(normalizePackageManagerConfigs({ [engine]: { ...enabled, watchtowerIncludeStopped: invalid } })).toEqual({ [engine]: enabled });
    }
    const commands = (options: object) => [
      parser.getCheckCommands({ ...enabled, ...options })[0],
      parser.getUpgradeAllCommand({ ...enabled, ...options }),
      parser.getUpgradePackagesCommand(["web"], { ...enabled, ...options }),
    ];
    for (const command of [...commands({}), ...commands({ watchtowerIncludeStopped: false })]) {
      expect(command).not.toContain("--include-stopped");
    }
    // A minimum image age adds a run that looks for the updates to hold back.
    for (const command of [...commands({ watchtowerIncludeStopped: true }), ...commands({ watchtowerIncludeStopped: true, watchtowerMinImageAgeHours: 72 })]) {
      expect(command.match(/ --include-stopped\b/g)).toHaveLength(command.match(/ --run-once\b/g)!.length);
      expect(command).not.toContain("--revive-stopped");
    }
  });

  test("restarts one at a time only in runs that upgrade", () => {
    for (const watchtowerArgs of ["--cleanup --rolling-restart", "--rolling-restart=true --cleanup"]) {
      const settings = { ...enabled, watchtowerArgs, watchtowerMinImageAgeHours: 72 };
      const runs = [parser.getCheckCommands(settings)[0], parser.getUpgradeAllCommand(settings), parser.getUpgradePackagesCommand(["web"], settings)]
        .flatMap(command => command.split("\n").filter(line => line.includes("--run-once")));
      expect(runs.map(run => [run.includes("--monitor-only"), run.includes("--rolling-restart")]))
        .toEqual([[true, false], [true, false], [false, true], [true, false], [false, true]]);
      for (const run of runs) expect(run).toContain("'--cleanup'");
    }
  });

  test("passes additional options to every run, without the shell reading them", () => {
    const watchtowerArgs = `--cleanup --scope "it's $(id)" --disable-containers=db`;
    const config = { [engine]: { ...enabled, watchtowerArgs } };
    expect(validatePackageManagerConfigsInput(config)).toBeNull();
    expect(normalizePackageManagerConfigs(config)).toEqual(config);
    expect(normalizeClient(config)).toEqual(config);
    for (const invalid of [1, null, "--run-once=false", "web"]) {
      expect(validatePackageManagerConfigsInput({ [engine]: { watchtowerArgs: invalid } }), String(invalid))
        .toContain(`pkgManagerConfigs.${engine}.watchtowerArgs `);
    }

    const stub = `${engine}() { [ "$1" = run ] || return 0; for arg; do printf '<%s>' "$arg"; done >&2; echo >&2; printf '%s\\n' '${watchtowerReport([{ name: "web", state: "Fresh", update_available: false }])}'; }`;
    const settings = { ...enabled, watchtowerArgs, watchtowerIncludeStopped: true, watchtowerMinImageAgeHours: 72 };
    for (const [command, runs] of [
      [parser.getCheckCommands(settings)[0], [/<--monitor-only>$/]],
      [parser.getUpgradeAllCommand(settings), [/<--monitor-only>$/, /<--cooldown-delay><72h>$/]],
      [parser.getUpgradePackagesCommand(["web"], settings), [/<--monitor-only><web>$/, /<--cooldown-delay><72h><web>$/]],
    ] as const) {
      const result = spawnSync("sh", ["-c", `${stub}\n${command.replace(/^test -S .*$/m, "")}`], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const calls = result.stderr.trim().split("\n");
      expect(calls).toHaveLength(runs.length);
      calls.forEach((call, i) => {
        expect(call).toContain("<--porcelain><json><--include-stopped><--cleanup><--scope=it's $(id)><--disable-containers=db><--");
        expect(call).toMatch(runs[i]);
      });
    }
    // Written past the checks, for example by another version.
    const rejected = spawnSync("sh", ["-c", `${stub}\n${parser.getUpgradeAllCommand({ ...enabled, watchtowerArgs: "--trace" })}`], { encoding: "utf8" });
    expect(rejected).toMatchObject({ status: 1, stdout: "", stderr: "watchtowerArgs cannot contain --trace\n" });

    expect(renderCommandTemplate("x {{config.watchtowerArgs}}", { pkgManager: engine, config: { watchtowerArgs: "--scope 'a b' --cleanup" } }))
      .toBe("x '--scope=a b' '--cleanup'");
  });

  test("accepts a minimum image age in whole hours, with 0 meaning none", () => {
    const config = { [engine]: { ...enabled, watchtowerMinImageAgeHours: 72 } };
    expect(validatePackageManagerConfigsInput(config)).toBeNull();
    expect(normalizePackageManagerConfigs(config)).toEqual(config);
    expect(normalizeClient(config)).toEqual(config);
    const none = { [engine]: { ...enabled, watchtowerMinImageAgeHours: 0 } };
    expect(validatePackageManagerConfigsInput(none)).toBeNull();
    expect(normalizePackageManagerConfigs(none)).toEqual({ [engine]: enabled });
    for (const hours of [-1, 1.5, 87_601, "3", "3; id", null]) {
      expect(validatePackageManagerConfigsInput({ [engine]: { watchtowerMinImageAgeHours: hours } }), String(hours)).toBeTruthy();
      expect(normalizePackageManagerConfigs({ [engine]: { ...enabled, watchtowerMinImageAgeHours: hours } })).toEqual({ [engine]: enabled });
    }
  });

  test("reads a minimum image age stored in days as hours", () => {
    const stored = { [engine]: { ...enabled, watchtowerMinImageAgeDays: 3 } };
    const converted = { [engine]: { ...enabled, watchtowerMinImageAgeHours: 72 } };
    expect(normalizePackageManagerConfigs(stored)).toEqual(converted);
    expect(normalizeClient(stored)).toEqual(converted);
    // A value in hours wins, also when it is 0.
    const both = { [engine]: { ...enabled, watchtowerMinImageAgeDays: 3, watchtowerMinImageAgeHours: 0 } };
    expect(normalizePackageManagerConfigs(both)).toEqual({ [engine]: enabled });
  });

  test("has no minimum image age by default", () => {
    for (const command of [parser.getCheckCommands(enabled)[0], parser.getUpgradeAllCommand(enabled)]) {
      expect(command).not.toContain("is too new for the minimum age");
      expect(command).not.toContain("--cooldown-delay");
      expect(command.match(/--name ludash-watchtower-/g)).toHaveLength(1);
    }
  });

  test("holds back images younger than the minimum age", () => {
    const aged = { ...enabled, watchtowerMinImageAgeHours: 72 };
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const row = (name: string, id: string, update_available = true) =>
      ({ name, image: `${name}:latest`, image_id: "0ld", latest_image_id: id, state: update_available ? "Stale" : "Fresh", update_available });
    const pending = watchtowerReport([
      row("web.1", "aaa"), row("db", "bbb"), row("odd", "ccc"), row("gone", "ddd"), row("cache", "aaa", false),
    ]);
    const created = { aaa: daysAgo(2), bbb: daysAgo(4), ccc: "0001-01-01T00:00:00Z" };
    const stub = `${engine}() {
      if [ "$1 $2" = "image inspect" ]; then case "$3" in
        ${Object.entries(created).map(([id, date]) => `${id}) printf '[\\n    {\\n        "Created": "${date}",\\n    }\\n]\\n' ;;`).join("\n")}
        *) return 1 ;;
      esac; return; fi
      case "$*" in
        *--monitor-only*) printf '%s\\n' '${pending}' ;;
        *) echo "args: $*" >&2; printf '%s\\n' '${watchtowerReport([{ name: "db", state: "Updated" }])}' ;;
      esac
    }`;
    const run = (command: string) =>
      spawnSync("sh", ["-c", `${stub}\n${command.replace(/^test -S .*$/m, "")}`], { encoding: "utf8" });

    const check = run(parser.getCheckCommands(aged)[0]);
    expect(check.status, check.stderr).toBe(0);
    expect(parser.getCheckErrorMessage?.(check.stdout, "", 0)).toBeNull();
    expect(parser.parseCheckOutput(check.stdout, "", 0).map(update => update.packageName)).toEqual(["db"]);
    // A held back update is expected, but an unreadable age needs attention.
    const warning = parser.getCheckWarningMessage?.({ stdout: check.stdout, command: "", stderr: "", exitCode: 0 });
    expect(warning).toMatch(/odd: .*gone: /);
    expect(warning).not.toContain("web.1");

    const all = run(parser.getUpgradeAllCommand(aged));
    expect(all.status, all.stderr).toBe(0);
    expect(all.stderr).toContain("--cooldown-delay 72h --disable-containers=web[.]1,odd,gone");
    expect(all.stdout).toContain("Not updated because of the minimum image age: web.1,odd,gone");
    expect(all.stdout).not.toContain("Watchtower skipped");

    const selected = run(parser.getUpgradePackagesCommand(["web.1", "db"], aged));
    expect(selected.status).not.toBe(0);
    expect(selected.stderr).toContain("Not updated or fresh: web.1");
  });

  test("does not upgrade when the minimum age cannot be checked", () => {
    const command = parser.getUpgradeAllCommand({ ...enabled, watchtowerMinImageAgeHours: 72 }).replace(/^test -S .*$/m, "");
    for (const pending of [
      '{\n  "containers": [\n    {"name":"web","state":"Stale","update_available":true}\n  ]\n}',
      watchtowerReport([{ name: "web", state: "Stale", latest_image_id: "aaa" }]),
    ]) {
      const stub = `${engine}() { echo "args: $*" >&2; printf '%s\\n' '${pending}'; }`;
      const result = spawnSync("sh", ["-c", `${stub}\n${command}`], { encoding: "utf8" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Invalid Watchtower report");
      expect(result.stderr.match(/^args: .*/gm)).toEqual([expect.stringContaining("--monitor-only")]);
    }
  });

  // Docker keeps the offset of the build date.
  test.each([
    [71, "Z", true], [71, "-05:00", true], [71, "+05:30", true],
    [73, "Z", false], [73, "-05:00", false], [73, "+05:30", false],
  ])("compares an image built %i hours ago with offset %s as an instant", (hours, offset, held) => {
    const [, sign, h, m] = offset.match(/^([+-])(\d\d):(\d\d)$/) ?? ["", "+", "0", "0"];
    const shift = Number(`${sign}1`) * (Number(h) * 60 + Number(m)) * 60_000;
    const created = new Date(Date.now() - hours * 3_600_000 + shift).toISOString().replace("Z", `456789${offset}`);
    const report = watchtowerReport([
      { name: "web", image: "web:latest", image_id: "0ld", latest_image_id: "aaa", state: "Stale", update_available: true },
    ]);
    const stub = `${engine}() {
      case "$*" in
        "image inspect --format"*) return 1 ;;
        "image inspect"*) printf '[\\n    {\\n        "Created": "${created}",\\n    }\\n]\\n' ;;
        *--monitor-only*) printf '%s\\n' '${report}' ;;
        *) echo "args: $*" >&2; printf '%s\\n' '${watchtowerReport([])}' ;;
      esac
    }`;
    const run = (command: string) =>
      spawnSync("sh", ["-c", `${stub}\n${command.replace(/^test -S .*$/m, "")}`], { encoding: "utf8" });
    const aged = { ...enabled, watchtowerMinImageAgeHours: 72 };
    const check = run(parser.getCheckCommands(aged)[0]);
    expect(check.status, check.stderr).toBe(0);
    expect(parser.parseCheckOutput(check.stdout, "", 0), created).toHaveLength(held ? 0 : 1);
    const upgrade = run(parser.getUpgradeAllCommand(aged));
    expect(upgrade.status, upgrade.stderr).toBe(0);
    expect(upgrade.stderr.includes("--disable-containers=web"), created).toBe(held);
  });

  test("stops every helper of an upgrade with a minimum image age", () => {
    const command = parser.getUpgradeAllCommand({ ...enabled, watchtowerMinImageAgeHours: 72 });
    const names = [...command.matchAll(/--name (\S+)/g)].map(match => match[1]);
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(watchtowerCleanup(engine, command)).toContain(`${engine} stop -t 10 ${name}`);
  });

  test("runs the image set in the environment", () => {
    vi.stubEnv("LUDASH_WATCHTOWER_IMAGE", "registry.example.com/watchtower");
    vi.stubEnv("LUDASH_WATCHTOWER_TAG", "1.2.3");
    for (const command of [parser.getCheckCommands(enabled)[0], parser.getUpgradeAllCommand(enabled)]) {
      expect(command).toContain(" registry.example.com/watchtower:1.2.3 --run-once");
      expect(command).not.toContain("nickfedor");
    }
  });

  test("distinguishes a missing CLI, failed access and a working engine", () => {
    const command = getPackageManagerDetectionCommands().find(entry => entry.name === engine)!.command;
    function probe(body = "") {
      const stub = body ? `${engine}() { [ "$1" = ps ] || return 1; ${body}; }` : "";
      const result = spawnSync("/bin/sh", ["-c", `${stub}\n${command}`], {
        encoding: "utf8", env: { PATH: "/nonexistent" },
      });
      return {
        output: result.stdout.trim(),
        warning: containerDetectionWarning(engine, { exitCode: result.status!, stderr: result.stderr }),
      };
    }
    expect(probe()).toEqual({ output: "", warning: null });
    expect(probe("return 0")).toEqual({ output: "found", warning: null });
    expect(probe("echo 'Permission denied' >&2; return 125")).toEqual({
      output: "", warning: { engine, reason: "permission_denied" },
    });
    expect(probe("echo 'Cannot connect to daemon' >&2; return 1")).toEqual({
      output: "", warning: { engine, reason: "unavailable" },
    });
    expect(containerDetectionWarning(engine, { exitCode: 1, stderr: "Custom script: permission denied" })).toBeNull();
  });

  test("targets only this run when cleaning up", () => {
    const [command] = parser.getCheckCommands(enabled);
    const name = command.match(/--name (\S+)/)![1];
    expect(parser.getCheckCommands(enabled)[0]).not.toContain(name);
    const cleanup = watchtowerCleanup(engine, command);
    expect(cleanup).toContain(`${engine} stop -t 10 ${name}`);
    expect(cleanup).toContain(`${engine} wait ${name}`);
    expect(watchtowerCleanup(engine, "custom script")).toBeNull();
  });

  test("validates actual upgrade reports", () => {
    const all = parser.getUpgradeAllCommand(enabled);
    const selected = parser.getUpgradePackagesCommand(["web.1", "db"], enabled);
    function run(command: string, rows: unknown[] | string) {
      // Feed the helper output directly into the generated shell validation.
      return spawnSync("sh", ["-c", command.slice(command.indexOf("report=$(")).replace(/^report=.*\n/, "")], {
        encoding: "utf8", env: { ...process.env, report: typeof rows === "string" ? rows : watchtowerReport(rows) },
      });
    }
    const web = { name: "/web.1", state: "Updated" };
    const db = { name: "db", state: "Fresh" };
    const skipped = { name: "db", state: "Skipped", error: "pull refused" };
    const partial = run(all, [web, skipped]);
    expect(partial.status, partial.stderr).toBe(0);
    expect(partial.stdout).toContain("Watchtower skipped db: pull refused");
    // Text inside a value cannot pass for another field or the end of a container.
    const quoted = run(all, [{ ...skipped, error: 'denied "x",\n      "state": "Failed"\n    },' }]);
    expect(quoted.status, quoted.stderr).toBe(0);
    expect(quoted.stdout).toContain(String.raw`Watchtower skipped db: denied "x",\n      "state": "Failed"\n    },` + "\n");
    // Go escapes these characters in the JSON. A literal "\\u0026" must survive.
    const escaped = run(all, watchtowerReport([{ ...skipped, error: String.raw`GET /token?a=1&b=<x> C:\dir \u0026 \"` }])
      .replace("a=1&b=<x>", String.raw`a=1\u0026b=\u003cx\u003e`));
    expect(escaped.status, escaped.stderr).toBe(0);
    expect(escaped.stdout.trimEnd().split("\n").at(-1)).toBe(String.raw`Watchtower skipped db: GET /token?a=1&b=<x> C:\dir \u0026 \"`);
    const failed = run(all, [{ ...web, state: "Failed" }, skipped]);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("Watchtower reported a failed container");
    expect(failed.stdout).not.toContain("Watchtower skipped");
    expect(run(all, []).status).toBe(0);
    // Anything but one complete report in the known layout is a failure.
    const report = watchtowerReport([web, db]);
    for (const invalid of [
      "", "garbage", "{}", `${report}\n${report}`, `${report}\ntext`, `text\n${report}`,
      // Cut off after any line, including just before the last brace.
      ...report.split("\n").map((_, index, all) => all.slice(0, index).join("\n")),
      // Rows and values in another layout, which must not be ignored.
      report.replace("    {\n", '    {"name":"cache","state":"Failed"},\n    {\n'),
      '{\n  "containers": [\n    {"name":"db","state":"Failed"}\n  ]\n}',
      '{\n  "containers": [\n    { "name": "db",\n      "state": "Failed" }\n  ]\n}',
      report.replace('"state": "Fresh"', '"state" : "Failed"'),
      report.replace('"state": "Fresh"', '"state": "Fresh", "error": "denied"'),
      report.replace('"state": "Fresh"', '"state": "Fresh",\n      "details": {\n        "state": "Failed"\n      }'),
      JSON.stringify({ containers: [web, db] }), JSON.stringify({ containers: [web, db] }, null, 4),
      watchtowerReport([{ name: "web.1" }]),
    ]) {
      const result = run(all, invalid);
      expect(result.status, invalid).not.toBe(0);
      expect(result.stderr, invalid).toContain("Invalid Watchtower report");
    }
    expect(run(selected, [web, db]).status).toBe(0);
    for (const rows of [[], [web], [web, skipped], [web, { ...db, state: "Stale" }]]) {
      expect(run(selected, rows).status).not.toBe(0);
    }
  });

  test("a custom script cannot miss a failure or lose the output", () => {
    const run = (template: string, body: string) => {
      const command = renderCommandTemplate(template, { pkgManager: engine, config: enabled }).replace(/^test -S .*$/gm, "");
      return spawnSync("sh", ["-c", `${engine}() { ${body}; }\n${command}`], { encoding: "utf8" });
    };
    for (const operation of ["Check", "All"]) {
      const placeholder = `{{config.watchtower${operation}}}`;
      for (const template of [placeholder, `${placeholder}\necho next`, `  ${placeholder}; echo next`, `true &&\n${placeholder} # note\necho next`]) {
        const failed = run(template, "return 17");
        expect(failed.status, template).toBe(17);
        expect(failed.stdout, template).not.toContain("next");
      }
      expect(run(`false &&\n${placeholder}\necho next`, "return 17").stdout).toBe("next\n");
      // Inside an expression the script decides what a failure means.
      const handled = run(`${placeholder} || status=$?\necho "status $status"`, "return 17");
      expect(handled).toMatchObject({ status: 0, stdout: "status 17\n" });
      const captured = run(`out=$(${placeholder})\necho "got $out"`, `printf '%s\\n' '${watchtowerReport([])}'`);
      expect(captured, captured.stderr).toMatchObject({ status: 0, stdout: `got ${watchtowerReport([])}\n` });
    }
  });

  const id = (letter: string) => letter.repeat(64);
  const source = "https://example.com/app";
  /** An engine whose images are known by full or short ID, printing the lines the dashboard asks for. */
  const engineStub = (images: unknown[][], rest = "") => `${engine}() {
      case "$1 $2 $3" in
        "image inspect --format") shift 4; status=0
          for wanted in "$@"; do case "\${wanted#sha256:}" in
            ${images.map(row => `${String(row[0]).replace("sha256:", "").slice(0, 12)}*) printf '%s\\n' '@image ${JSON.stringify(row)}' ;;`).join("\n")}
            *) status=1 ;;
          esac; done; return $status ;;
        ${rest}
      esac
    }`;

  test("lists the version or digest of the image that each container runs", () => {
    const containers = [
      // name, image ID, reference in the container, reference in the list, details of the image
      ["labelled", id("a"), "ghcr.io/acme/app:latest", id("a").slice(0, 12), [["ghcr.io/acme/app@sha256:" + id("1")], "v1.2.3", source]],
      ["plain", id("b"), "nginx:latest", "nginx:latest", [["other/nginx@sha256:" + id("2"), "docker.io/library/nginx@sha256:" + id("3")]]],
      ["inherited", id("c"), "tomcat:11", "tomcat:11", [["tomcat@sha256:" + id("4")], "26.04", null]],
      ["tagged", id("d"), "acme/web:latest", "acme/web:latest", [["acme/web@sha256:" + id("5")], "latest", source]],
      ["pinned", id("9"), `acme/db:1@sha256:${id("7")}`, "acme/db:1", [["acme/db@sha256:" + id("6"), "acme/db@sha256:" + id("7")]]],
      ["pinned-unlisted", id("8"), `acme/db@sha256:${id("7")}`, "acme/db", [["acme/db@sha256:" + id("6")]]],
      ["sha512", "ab".repeat(32), "acme/sha:1", "acme/sha:1", [["acme/sha@sha512:" + id("5").repeat(2)]]],
      ["local", id("e"), "built-here", "built-here", [[]]],
      ["gone", id("f"), "acme/gone:1", "acme/gone:1", null],
    ] as const;
    const containerId = (image: string) => image.slice(0, 2) + "0".repeat(62);
    const images = containers.flatMap(([, image, , , details]) => details ? [["sha256:" + image, ...details]] : []);
    const stub = engineStub(images, `
      "ps -a --format") ${containers.map(([name, image, , listed]) => `printf '${name}\\t${listed}\\t\\t${containerId(image).slice(0, 12)}\\tUp 2 hours\\n'`).join("; ")}
        printf 'removed\\tacme/removed:1\\t\\t000000000000\\tExited (0) 1 hour ago\\n' ;;
      "container inspect --format") echo "inspected: $*" >&2
        ${containers.map(([, image, reference]) => `echo '@container ${containerId(image)} sha256:${image} ${reference}'`).join("; ")}; return 1 ;;`);
    const run = (body: string) =>
      spawnSync("sh", ["-c", `${body}\n${getBuiltinInstalledPackageCommand(engine)}`], { encoding: "utf8" });

    const result = run(stub);
    expect(result.status, result.stderr).toBe(0);
    const inventory = parseBuiltinInstalledPackages(engine, result.stdout)!;
    expect(inventory.every(pkg => pkg.architecture === null)).toBe(true);
    expect(inventory.map(pkg => [pkg.packageName, pkg.currentVersion, pkg.repository, pkg.summary])).toEqual([
      ["labelled", "v1.2.3", "ghcr.io/acme/app:latest", "Running"],
      ["plain", "sha256:333333333333", "nginx:latest", "Running"],
      ["inherited", "sha256:444444444444", "tomcat:11", "Running"],
      ["tagged", "sha256:555555555555", "acme/web:latest", "Running"],
      ["pinned", "sha256:777777777777", `acme/db:1@sha256:${id("7")}`, "Running"],
      ["pinned-unlisted", "sha256:777777777777", `acme/db@sha256:${id("7")}`, "Running"],
      ["sha512", "sha512:555555555555", "acme/sha:1", "Running"],
      ["local", "sha256:eeeeeeeeeeee", "built-here", "Running"],
      // The container still knows the ID of an image that cannot be inspected.
      ["gone", "sha256:ffffffffffff", "acme/gone:1", "Running"],
      // Removed between the two commands, so only the list knows it.
      ["removed", "acme/removed:1", null, "Exited (0)"],
    ]);
    // Edited scripts can still list the containers without their IDs.
    expect(parseBuiltinInstalledPackages(engine, "web\tnginx:1\t\t\tUp 2 hours\ndb\tpostgres:16\tarm64\t\tUp 2 hours\n")).toMatchObject([
      { packageName: "web", currentVersion: "nginx:1", architecture: null, repository: null, summary: "Running" },
      { packageName: "db", currentVersion: "postgres:16", architecture: "arm64", repository: null, summary: "Running" },
    ]);

    const empty = run(`${engine}() { :; }`);
    expect(empty).toMatchObject({ status: 0, stdout: "" });
    const failed = run(`${engine}() { echo "no access" >&2; return 1; }`);
    expect(failed).toMatchObject({ status: 1, stderr: "no access\n" });
  });

  test("shows the versions of an update, and keeps the image ID to identify it", () => {
    const row = (name: string, from: string, to: string) => ({
      name, image: `acme/${name}:latest`, image_id: id(from).slice(0, 12), latest_image_id: id(to).slice(0, 12),
      state: from === to ? "Fresh" : "Stale", update_available: from !== to,
    });
    const image = (letter: string, name: string, ...labels: unknown[]) =>
      ["sha256:" + id(letter), [`acme/${name}@sha256:${id(letter)}`], ...labels];
    const report = watchtowerReport([row("app", "a", "b"), row("rebuilt", "c", "d"), row("plain", "e", "f"), row("fresh", "1", "1"), row("gone", "2", "3")]);
    const stub = engineStub([
      image("a", "app", "1.0", source), image("b", "app", "1.1", source),
      image("c", "rebuilt", "2.0", source), image("d", "rebuilt", "2.0", source),
      image("e", "plain"), image("f", "plain"), image("1", "fresh", "3.0", source),
    ], `run*) printf '%s\\n' '${report}' ;;`);
    const result = spawnSync("sh", ["-c", `${stub}\n${parser.getCheckCommands(enabled)[0].replace(/^test -S .*$/m, "")}`], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("3.0");
    expect(parser.getCheckErrorMessage?.(result.stdout, "", 0)).toBeNull();
    const short = (letter: string) => letter.repeat(12);
    const expected = [
      ["app", "1.0", "1.1", short("a"), short("b")],
      ["rebuilt", `sha256:${short("c")}`, `sha256:${short("d")}`, short("c"), short("d")],
      ["plain", `sha256:${short("e")}`, `sha256:${short("f")}`, short("e"), short("f")],
      ["gone", null, null, short("2"), short("3")],
    ];
    const versions = (stdout: string, stderr: string) => parser.parseCheckOutput(stdout, stderr, 0).map(update =>
      [update.packageName, update.currentVersionLabel, update.newVersionLabel, update.currentVersion, update.newVersion]);
    expect(versions(result.stdout, result.stderr)).toEqual(expected);
    expect(versions(result.stdout + result.stderr, "")).toEqual(expected);

    // A custom script that captures the output gets the report alone, and keeps the versions.
    const template = 'report=$({{config.watchtowerCheck}})\nprintf "%s\\n" "$report"';
    const command = renderCommandTemplate(template, { pkgManager: engine, config: enabled }).replace(/^test -S .*$/gm, "");
    const custom = spawnSync("sh", ["-c", `${stub}\n${command}`], { encoding: "utf8" });
    expect(custom.status, custom.stderr).toBe(0);
    expect(JSON.parse(custom.stdout)).toEqual(JSON.parse(report));
    expect(versions(custom.stdout, custom.stderr)).toEqual(expected);
  });

  test("rejects empty or unsafe selections", () => {
    for (const names of [[], ["--help"], ["web;id"], ["web.*"], ["web,db"]]) {
      expect(() => parser.getUpgradePackagesCommand(names, enabled)).toThrow();
    }
  });

  test("retains healthy results and flags failed checks", () => {
    const stdout = JSON.stringify({ containers: [
      { name: "/web.1", image: "app:latest", image_id: "abc", latest_image_id: "def", update_available: true },
      { name: "db", image: "db:1", image_id: "old", latest_image_id: "new", update_available: true },
      { name: "cache", update_available: false },
      { name: "private", error: "unauthorized" },
    ] });
    expect(parser.parseCheckOutput(stdout, "", 0)).toMatchObject([
      { pkgManager: engine, packageName: "web.1", currentVersion: "abc", newVersion: "def", repository: "app:latest" },
      { pkgManager: engine, packageName: "db", currentVersion: "old", newVersion: "new" },
    ]);
    expect(parser.getCheckWarningMessage?.({ stdout, command: "", stderr: "", exitCode: 0 })).toContain("unauthorized");
    expect(parser.getCheckErrorMessage?.("{}", "", 0)).toBeTruthy();
    expect(parser.getCheckErrorMessage?.("", "", 1)).toBeTruthy();
  });
});
