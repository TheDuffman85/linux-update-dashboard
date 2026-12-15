import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { randomBytes } from "crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import { closeDatabase, initDatabase } from "../../server/db";
import { initEncryptor } from "../../server/security";
import {
  importCustomPackageManagerBundle,
  parseCustomInstalledPackages,
  parseCustomUpdates,
  renderCommandTemplate,
  type CustomPackageManagerBundle,
} from "../../server/services/script-service";

const bundle = JSON.parse(readFileSync(
  fileURLToPath(new URL("../../examples/mailcow-package-manager.json", import.meta.url)),
  "utf8",
)) as CustomPackageManagerBundle;

// The image build runs the tests without git and jq.
const hasTools = ["git", "jq"].every((tool) => spawnSync(tool, ["--version"]).status === 0);

// Stands in for mailcow's update.sh with the same arguments and exit codes.
const UPDATE_SH = `#!/bin/sh
echo "$*" >> "$CALLS"
[ -f mailcow.conf ] || exit 1
if [ -n "$SELF_UPDATE" ] && [ ! -f "$CALLS.restarted" ]; then touch "$CALLS.restarted"; exit 2; fi
case "$1" in
  --check)
    [ -z "$CHECK_EXIT" ] || exit "$CHECK_EXIT"
    git fetch --quiet origin
    if git merge-base --is-ancestor origin/master HEAD; then echo "No updates available."; exit 3; fi
    echo "Updated code is available."
    ;;
  --force)
    [ -z "$FORCE_EXIT" ] || exit "$FORCE_EXIT"
    [ -n "$SKIP_MERGE" ] || git merge --quiet --no-ff -m "After update" origin/master
    ;;
esac
`;

// Compose services nginx and postfix, plus two that are switched off. A service in
// STOPPED has an exited container; one in NOT_CREATED has no container at all.
const DOCKER = `#!/bin/sh
[ -z "$DOCKER_DENIED" ] || exit 1
case "$*" in
  "compose version") exit 0 ;;
  "compose "*"config "*"--format json")
    [ -z "$COMPOSE_BROKEN" ] || exit 1
    case "$*" in
      *--no-interpolate*) profiles='"sogo":{"profiles":["webmail"]},' ;;
      *) [ -r .env ] || exit 1; profiles= ;;
    esac
    printf '{"services":{%s"nginx":{},"postfix":{},"clamd":{"scale":0},"olefy":{"deploy":{"replicas":0}}}}\\n' "$profiles"
    ;;
  ps*)
    for service in nginx postfix; do
      [ "$service" != "$NOT_CREATED" ] || continue
      case "$*" in
        *status=running*) [ "$service" = "$STOPPED" ] || echo "$service" ;;
        *status=exited*) [ "$service" != "$STOPPED" ] || echo "$service" ;;
      esac
    done
    ;;
esac
`;

const SUDO = `#!/bin/sh
while :; do
  case "$1" in -S|-n) shift ;; -p) shift 2 ;; *) break ;; esac
done
exec "$@"
`;

describe.skipIf(!hasTools)("Mailcow package manager example", () => {
  let tempDir: string;
  let origin: string;
  let install: string;
  let calls: string;

  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=moo", "-c", "user.email=moo@cow.moo", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false",
    ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  function release(version: string, majors: string[] = ["2026-01"]) {
    mkdirSync(join(origin, "_modules/scripts"), { recursive: true });
    writeFileSync(join(origin, "_modules/scripts/core.sh"), [
      "detect_major_update() {",
      "    MAJOR_VERSIONS=(",
      ...majors.map((major) => `      "${major}"`),
      "    )",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(origin, "version"), version);
    writeFileSync(join(origin, "update.sh"), UPDATE_SH, { mode: 0o755 });
    git(origin, "add", "-A");
    git(origin, "commit", "--quiet", "-m", `Release ${version}`);
    git(origin, "tag", version);
  }

  function run(operation: string, env: Record<string, string> = {}, config: Record<string, string> = {}) {
    const step = bundle.scripts.find((script) => script.operation === operation)!.steps[0];
    const command = renderCommandTemplate(step.command, {
      pkgManager: "mailcow",
      packages: ["mailcow"],
      config: { installPath: install, ...config },
    });
    const result = spawnSync("sh", ["-c", command], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(tempDir, "bin")}:${process.env.PATH}`,
        GIT_AUTHOR_NAME: "moo",
        GIT_AUTHOR_EMAIL: "moo@cow.moo",
        GIT_COMMITTER_NAME: "moo",
        GIT_COMMITTER_EMAIL: "moo@cow.moo",
        CALLS: calls,
        ...env,
      },
    });
    return { command, stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? -1 };
  }

  function check(env?: Record<string, string>, config?: Record<string, string>) {
    const result = run("check_updates", env, config);
    const script = bundle.scripts.find((entry) => entry.operation === "check_updates")!;
    return { ...result, updates: parseCustomUpdates("mailcow", script.parserConfig, [result]) };
  }

  const updateShCalls = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];

  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "ludash-mailcow-")));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    importCustomPackageManagerBundle(bundle);

    origin = join(tempDir, "origin");
    install = join(tempDir, "mailcow-dockerized");
    calls = join(tempDir, "calls");
    mkdirSync(join(tempDir, "bin"));
    writeFileSync(join(tempDir, "bin/docker"), DOCKER, { mode: 0o755 });
    writeFileSync(join(tempDir, "bin/sudo"), SUDO, { mode: 0o755 });
    mkdirSync(origin);
    git(origin, "init", "--quiet", "--initial-branch=master");
    release("2026-01");
    git(tempDir, "clone", "--quiet", origin, install);
    writeFileSync(join(install, "mailcow.conf"), "");
    symlinkSync("mailcow.conf", join(install, ".env"));
    // update.sh commits local changes before every update, so HEAD is never an upstream commit.
    git(install, "commit", "--quiet", "--allow-empty", "-m", "Before update");
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("reports no update and leaves the containers alone when Mailcow is current", () => {
    expect(run("detect").stdout).toBe("found\n");
    expect(check()).toMatchObject({ exitCode: 0, updates: [] });
    expect(updateShCalls()).toEqual(["--check"]);

    const upgrade = run("upgrade_all");
    expect(upgrade).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("already up to date") });
    expect(updateShCalls()).toEqual(["--check"]);
  });

  test("checks, shows, and installs an update", () => {
    release("2026-01a");
    expect(check().updates).toEqual([expect.objectContaining({
      packageName: "mailcow",
      currentVersion: "2026-01",
      newVersion: "2026-01a",
      isKeptBack: false,
    })]);

    const info = run("package_info");
    expect(info.stdout).toMatch(/^Version: 2026-01$/m);
    expect(info.stdout).toMatch(/^Available: 2026-01a$/m);
    expect(info.stdout).toMatch(/Release 2026-01a$/m);

    const upgrade = run("upgrade_selected");
    expect(upgrade, upgrade.stderr).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining("All Mailcow services are running."),
    });
    expect(updateShCalls()).toEqual(["--check", "--force"]);
    expect(check().updates).toEqual([]);

    const list = bundle.scripts.find((script) => script.operation === "list_installed_packages")!;
    expect(parseCustomInstalledPackages("mailcow", list.parserConfig, [run("list_installed_packages")]))
      .toEqual([expect.objectContaining({ packageName: "mailcow", currentVersion: "2026-01a" })]);
  });

  test("holds back a major update until its version is approved", () => {
    release("2026-03a", ["2026-01", "2026-03"]);
    const held = check();
    expect(held.updates).toEqual([expect.objectContaining({ newVersion: "2026-03a", isKeptBack: true })]);
    expect(held.stdout).toContain("releases/tag/2026-03,");

    expect(run("upgrade_all")).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("is held back") });
    expect(updateShCalls()).toEqual(["--check"]);

    const approved = { approvedMajorUpdate: "2026-03" };
    expect(check({}, approved).updates).toEqual([expect.objectContaining({ isKeptBack: false })]);
    expect(run("upgrade_all", {}, approved).exitCode).toBe(0);
    expect(updateShCalls()).toContain("--force");
  });

  test("notices a major update that was released after the last check", () => {
    release("2026-01a");
    check();
    release("2026-03", ["2026-01", "2026-03"]);
    expect(run("upgrade_all").stdout).toContain("Major update 2026-03 is held back");
    expect(updateShCalls()).toEqual(["--check"]);
  });

  test("does not trigger pre_update_hook.sh when checking", () => {
    writeFileSync(join(install, "pre_update_hook.sh"), "");
    expect(check().updates).toEqual([]);
    release("2026-01a");
    expect(check().updates).toEqual([expect.objectContaining({ newVersion: "2026-01a" })]);
    expect(updateShCalls()).toEqual([]);
  });

  test.each([["check_updates", "--check"], ["upgrade_all", "--force"]])(
    "starts update.sh again after it updated itself: %s",
    (operation, argument) => {
      release("2026-01a");
      expect(run(operation, { SELF_UPDATE: "1" }).exitCode).toBe(0);
      expect(updateShCalls()).toEqual([argument, argument]);
    },
  );

  test("reports failed checks and updates", () => {
    release("2026-01a");
    expect(check({ CHECK_EXIT: "99" })).toMatchObject({ exitCode: 99, updates: [] });
    check();
    expect(run("upgrade_all", { FORCE_EXIT: "1" })).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("Mailcow may be stopped"),
    });
    expect(run("upgrade_all", { SKIP_MERGE: "1" })).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("the new version is not installed"),
    });
  });

  test.each(["upgrade_all", "upgrade_selected"].flatMap((operation) => [
    [operation, "STOPPED"],
    [operation, "NOT_CREATED"],
  ]))("fails %s when a service has no running container: %s", (operation, state) => {
    release("2026-01a");
    check();
    expect(run(operation, { [state]: "postfix" })).toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(/not running: postfix$/m),
    });
  });

  test.skipIf(process.getuid?.() === 0)("verifies the services without access to mailcow.conf", () => {
    release("2026-01a");
    check();
    chmodSync(join(install, "mailcow.conf"), 0o000);
    expect(run("upgrade_all", { NOT_CREATED: "postfix" })).toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(/not running: postfix$/m),
    });
    git(install, "reset", "--quiet", "--hard", "HEAD~1");
    expect(run("upgrade_all")).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining("All Mailcow services are running."),
    });
  });

  test.each(["DOCKER_DENIED", "COMPOSE_BROKEN"])("says so when the containers cannot be verified: %s", (problem) => {
    release("2026-01a");
    check();
    const upgrade = run("upgrade_all", { [problem]: "1" });
    expect(upgrade.exitCode).toBe(0);
    const rule = bundle.scripts.find((script) => script.operation === "upgrade_all")!.outputRules![0];
    expect(rule.outcome).toBe("warning");
    expect(upgrade.stdout).toMatch(new RegExp(rule.match!, "m"));
  });

  test("rejects an install path that is not a plain absolute path", () => {
    for (const installPath of ["mailcow", "/opt/mail cow", ""]) {
      expect(run("list_installed_packages", {}, { installPath }).exitCode).toBe(2);
    }
  });
});
