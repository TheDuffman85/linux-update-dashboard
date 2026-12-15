import { spawnSync } from "node:child_process";
import { watchtowerCleanup } from "../../server/ssh/parsers/containers";
import { containerDetectionWarning, getPackageManagerDetectionCommands } from "../../server/ssh/detector";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getParser } from "../../server/ssh/parsers";
import { getWatchtowerImage } from "../../server/watchtower-image";
import { normalizePackageManagerConfigs, validatePackageManagerConfigsInput } from "../../server/package-manager-configs";
import { normalizePackageManagerConfigs as normalizeClient } from "../../client/lib/package-manager-configs";

const enabled = { watchtowerEnabled: true };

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

  test.skipIf(spawnSync("jq", ["--version"]).status !== 0)("validates actual upgrade reports with jq", () => {
    const all = parser.getUpgradeAllCommand(enabled);
    const selected = parser.getUpgradePackagesCommand(["web.1", "db"], enabled);
    function run(command: string, containers: unknown[]) {
      // Feed the helper output directly into the generated shell validation.
      return spawnSync("sh", ["-c", command.slice(command.indexOf("report=$(")).replace(/^report=.*\n/, "")], {
        encoding: "utf8", env: { ...process.env, report: JSON.stringify({ containers }) },
      });
    }
    const web = { name: "/web.1", state: "Updated" };
    const db = { name: "db", state: "Fresh" };
    const skipped = { name: "db", state: "Skipped", error: "pull refused" };
    const partial = run(all, [web, skipped]);
    expect(partial.status, partial.stderr).toBe(0);
    expect(partial.stdout).toContain("Watchtower skipped db: pull refused");
    expect(run(all, [{ ...web, state: "Failed" }]).status).not.toBe(0);
    expect(run(selected, [web, db]).status).toBe(0);
    for (const rows of [[], [web], [web, skipped], [web, { ...db, state: "Stale" }]]) {
      expect(run(selected, rows).status).not.toBe(0);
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
