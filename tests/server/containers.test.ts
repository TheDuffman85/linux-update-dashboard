import { spawnSync } from "node:child_process";
import { watchtowerCleanup } from "../../server/ssh/parsers/containers";
import { containerDetectionWarning, getPackageManagerDetectionCommands } from "../../server/ssh/detector";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getParser } from "../../server/ssh/parsers";
import { renderCommandTemplate } from "../../server/services/script-service";
import { getWatchtowerImage } from "../../server/watchtower-image";
import { normalizePackageManagerConfigs, validatePackageManagerConfigsInput } from "../../server/package-manager-configs";
import { normalizePackageManagerConfigs as normalizeClient } from "../../client/lib/package-manager-configs";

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
      expect(command).not.toContain("image inspect");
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
