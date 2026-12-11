import { spawnSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, describe, expect, test } from "vitest";

const dockerDir = path.resolve(import.meta.dirname, "../../docker");
const entrypoint = path.join(dockerDir, "entrypoint.sh");

// Root can read and write anything, so the checks that a file is not usable
// cannot be exercised when the tests run as root, as they do in the Docker
// build.
const runsAsRoot = process.getuid?.() === 0;
const canRunEntrypoint = process.platform === "linux";

// The uid and gid the stubbed `id` reports for 'node'. They differ from the
// user running the tests, so every test file counts as not owned by 'node'.
const NODE_UID = "4242";
const NODE_GID = "4243";

function readStages(): Map<string, string> {
  const dockerfile = readFileSync(path.join(dockerDir, "Dockerfile"), "utf8");
  return new Map(
    dockerfile
      .split(/^(?=FROM )/m)
      .filter((chunk) => chunk.startsWith("FROM "))
      .map((chunk) => [
        chunk.match(/^FROM \S+(?: \S+)* AS (\S+)/)?.[1] ?? "",
        chunk
          .split("\n")
          .filter((line) => !line.trimStart().startsWith("#"))
          .join("\n"),
      ]),
  );
}

let tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ludash-entrypoint-"));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(file: string, content: string): void {
  writeFileSync(file, content);
  chmodSync(file, 0o755);
}

interface RootSetup {
  env: Record<string, string>;
  log: string;
  proc: string;
}

/**
 * Lets the entrypoint take the path of the regular image started as root:
 * `id` reports root, `gosu` runs the command as the current user, and `chown`
 * only records what it was asked to change.
 */
function setUpRootStart(): RootSetup {
  const dir = makeTempDir();
  const bin = path.join(dir, "bin");
  const proc = path.join(dir, "proc");
  const log = path.join(dir, "calls.log");
  mkdirSync(bin);
  mkdirSync(path.join(proc, "sys/net/ipv4"), { recursive: true });
  writeFileSync(path.join(proc, "sys/net/ipv4/ip_unprivileged_port_start"), "0\n");
  writeFileSync(log, "");

  const realId = spawnSync("bash", ["-c", "command -v id"], { encoding: "utf8" }).stdout.trim();
  writeExecutable(path.join(bin, "id"), `#!/bin/bash
case "$*" in
  "-u") echo 0 ;;
  "-g") echo 0 ;;
  "-u node") echo ${NODE_UID} ;;
  "-g node") echo ${NODE_GID} ;;
  *) exec ${realId} "$@" ;;
esac
`);
  writeExecutable(path.join(bin, "gosu"), `#!/bin/bash
[ -n "$FAKE_GOSU_FAIL" ] && exit 1
[ "$2" != "test" ] && [ "$2" != "true" ] && echo "gosu $*" >> "${log}"
shift
exec "$@"
`);
  writeExecutable(path.join(bin, "chown"), `#!/bin/bash
echo "chown $*" >> "${log}"
`);

  return {
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      _LUDASH_TEST_PROC_DIR: proc,
    },
    log,
    proc,
  };
}

function runEntrypoint(env: Record<string, string>) {
  const result = spawnSync("bash", [entrypoint, "echo", "app-started"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterEach(() => {
  for (const dir of tempDirs) {
    try { chmodSync(dir, 0o700); } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("Docker image", () => {
  test("has a rootless variant and keeps the regular image as the default target", () => {
    const stages = readStages();
    const stageNames = [...stages.keys()];

    expect(stageNames.at(-1)).toBe("production");
    expect(stages.get("production")).toMatch(/^FROM runner AS production/);
    expect(stages.get("production")).toContain("gosu");
    // The regular image starts as root so it can fix the data's ownership.
    expect(stages.get("production")).not.toMatch(/^USER /m);

    const rootless = stages.get("rootless");
    expect(rootless).toMatch(/^FROM runner AS rootless/);
    expect(rootless).toMatch(/^USER 1000:1000$/m);
    expect(rootless).toContain("ENV LUDASH_IMAGE_VARIANT=rootless");
    expect(rootless).toContain("chown 1000:0 /data");
    expect(rootless).not.toContain("gosu");
    expect(stages.get("runner")).not.toContain("gosu");

    // Only the rootless image changes the user.
    expect([...stages.values()].filter((stage) => /^USER /m.test(stage))).toHaveLength(1);
    expect(stages.get("runner")).toContain("ENTRYPOINT");
  });
});

describe.skipIf(!canRunEntrypoint)("entrypoint of the regular image started as root", () => {
  test("gives the data to node and runs the app as node", () => {
    const setup = setUpRootStart();
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "dashboard.db");
    writeFileSync(dbPath, "");
    writeFileSync(path.join(dataDir, ".secret_key"), "key");

    const result = runEntrypoint({ ...setup.env, LUDASH_DB_PATH: dbPath });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("app-started");
    expect(result.stdout).not.toContain("WARNING");
    const calls = readFileSync(setup.log, "utf8");
    expect(calls).toContain(`chown -h ${NODE_UID}:${NODE_GID}`);
    expect(calls).toContain(dataDir);
    expect(calls).toContain(dbPath);
    expect(calls).toContain(path.join(dataDir, ".secret_key"));
    expect(calls).toContain("gosu node echo app-started");
  });

  test("creates a missing data directory before giving it to node", () => {
    const setup = setUpRootStart();
    const dataDir = path.join(makeTempDir(), "nested", "data");

    const result = runEntrypoint({ ...setup.env, LUDASH_DB_PATH: path.join(dataDir, "dashboard.db") });

    expect(result.status).toBe(0);
    expect(readFileSync(setup.log, "utf8")).toContain(`chown -h ${NODE_UID}:${NODE_GID} ${dataDir}`);
    expect(readFileSync(setup.log, "utf8")).toContain("gosu node echo app-started");
  });

  test("leaves mounts below the data directory alone", () => {
    const setup = setUpRootStart();
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "dashboard.db");
    writeFileSync(dbPath, "");
    // A shared backup directory, and one whose name needs escaping.
    mkdirSync(path.join(dataDir, "backups", "host"), { recursive: true });
    writeFileSync(path.join(dataDir, "backups", "host", "other-service.tar"), "");
    mkdirSync(path.join(dataDir, "shared [*] dir"));
    writeFileSync(path.join(dataDir, "shared [*] dir", "file"), "");
    // A plain directory next to them is still given to node.
    mkdirSync(path.join(dataDir, "restore-pending"));
    writeFileSync(path.join(dataDir, "restore-pending", "dashboard.db"), "");
    mkdirSync(path.join(setup.proc, "self"));
    const escape = (p: string) => p.replace(/\\/g, "\\134").replace(/ /g, "\\040");
    writeFileSync(path.join(setup.proc, "self/mountinfo"), [
      "1 0 0:1 / / rw - overlay overlay rw",
      `2 1 0:2 /ludash ${escape(dataDir)} rw - ext4 /dev/sda1 rw`,
      `3 2 0:2 /backups ${escape(path.join(dataDir, "backups"))} rw - ext4 /dev/sda1 rw`,
      `4 2 0:2 /shared ${escape(path.join(dataDir, "shared [*] dir"))} rw - ext4 /dev/sda1 rw`,
      `5 1 0:2 /data-other ${escape(`${dataDir}-other`)} rw - ext4 /dev/sda1 rw`,
      "",
    ].join("\n"));

    const result = runEntrypoint({ ...setup.env, LUDASH_DB_PATH: dbPath });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("app-started");
    const calls = readFileSync(setup.log, "utf8");
    expect(calls).toContain(`chown -h ${NODE_UID}:${NODE_GID}`);
    expect(calls).toContain(dbPath);
    expect(calls).toContain(path.join(dataDir, "restore-pending", "dashboard.db"));
    expect(calls).not.toContain("backups");
    expect(calls).not.toContain("shared");
    // Contents come before their directory.
    const chownedPaths = calls.split(/\s+/);
    expect(chownedPaths.indexOf(path.join(dataDir, "restore-pending", "dashboard.db")))
      .toBeLessThan(chownedPaths.indexOf(path.join(dataDir, "restore-pending")));
    expect(chownedPaths.indexOf(path.join(dataDir, "restore-pending")))
      .toBeLessThan(chownedPaths.lastIndexOf(dataDir));
  });

  /** Runs the entrypoint as root and expects it to stop without starting the app. */
  function expectStop(env: Record<string, string>, setup = setUpRootStart()) {
    const dataDir = makeTempDir();
    writeFileSync(path.join(dataDir, "dashboard.db"), "");
    const result = runEntrypoint({ ...setup.env, LUDASH_DB_PATH: path.join(dataDir, "dashboard.db"), ...env });

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("app-started");
    const calls = readFileSync(setup.log, "utf8");
    expect(calls).not.toContain("gosu node");
    return { ...result, calls, dataDir };
  }

  test("stops with the capabilities to add when it cannot switch users", () => {
    const result = expectStop({ FAKE_GOSU_FAIL: "1" });

    expect(result.stderr).toContain(`cannot switch from root to user node (${NODE_UID}:${NODE_GID})`);
    expect(result.stderr).toContain("cap_drop: ALL");
    expect(result.stderr).toContain("cap_add: [CHOWN, SETUID, SETGID]");
    expect(result.stderr).toContain("latest-rootless");
    // Nothing is changed before the container stops.
    expect(result.calls).toBe("");
  });

  test("stops without changing anything when the database is in a system directory", () => {
    const setup = setUpRootStart();

    for (const dir of [
      "/", "/tmp", "/var", "/var/lib", "/var/log", "/srv", "/opt", "/mnt", "/home", "/root", "/run",
      "/app", "/app/dist", "/app/node_modules/.pnpm", "/etc", "/etc/ludash", "/usr/local/ludash",
      "/proc/1", "/run/secrets",
    ]) {
      const result = runEntrypoint({ ...setup.env, LUDASH_DB_PATH: path.posix.join(dir, "dashboard.db") });
      expect(result.status, dir).toBe(1);
      expect(result.stderr, dir).toContain(`the database directory ${dir} is a system directory`);
    }
    expect(readFileSync(setup.log, "utf8")).toBe("");
  });

  // Run as a regular user, the entrypoint cannot create these directories and
  // stops later; as root it would create them on this machine.
  test.skipIf(runsAsRoot)("accepts a directory of its own below a shared directory", () => {
    const setup = setUpRootStart();

    for (const dir of [
      "/data", "/app/data", "/var/lib/ludash", "/var/lib/linux-update-dashboard/data", "/srv/ludash",
      "/opt/ludash/data", "/mnt/nas/ludash", "/home/node/data", "/run/ludash",
    ]) {
      const result = runEntrypoint({ ...setup.env, LUDASH_DB_PATH: path.posix.join(dir, "dashboard.db") });
      expect(result.stderr, dir).not.toContain("system directory");
      // It got past that check to the access check.
      if (result.status !== 0) expect(result.stderr, dir).toContain(`is not writable by user ${NODE_UID}:${NODE_GID}`);
    }
  });

  test("stops when the port is privileged", () => {
    const setup = setUpRootStart();
    writeFileSync(path.join(setup.proc, "sys/net/ipv4/ip_unprivileged_port_start"), "1024\n");

    const result = expectStop({ LUDASH_PORT: "80" }, setup);

    expect(result.stderr).toContain("LUDASH_PORT 80 is a privileged port");
    expect(result.stderr).toContain("-p 80:3001");
  });

  test.skipIf(runsAsRoot)("stops when node cannot use the data after all", () => {
    const setup = setUpRootStart();
    const dataDir = makeTempDir();
    // The stubbed chown changes nothing, like a read-only mount.
    chmodSync(dataDir, 0o500);

    const result = runEntrypoint({ ...setup.env, LUDASH_DB_PATH: path.join(dataDir, "dashboard.db") });

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("app-started");
    expect(result.stderr).toContain(`ERROR: ${dataDir} is not writable by user ${NODE_UID}:${NODE_GID}`);
    expect(result.stderr).toContain("read-only mount");
  });

  test.skipIf(runsAsRoot)("stops when node cannot read a secret file", () => {
    const secretDir = makeTempDir();
    const keyFile = path.join(secretDir, "key");
    writeFileSync(keyFile, "secret");
    chmodSync(keyFile, 0o000);

    const result = expectStop({ LUDASH_ENCRYPTION_KEY_FILE: keyFile });

    expect(result.stderr).toContain(`LUDASH_ENCRYPTION_KEY_FILE (${keyFile}) is not readable by user ${NODE_UID}:${NODE_GID}`);
  });
});

describe.skipIf(!canRunEntrypoint)("entrypoint started as a non-root user", () => {
  test.skipIf(runsAsRoot)("starts the app when the data directory is usable", () => {
    const dataDir = makeTempDir();
    writeFileSync(path.join(dataDir, "dashboard.db"), "");
    writeFileSync(path.join(dataDir, ".secret_key"), "key");

    const result = runEntrypoint({ LUDASH_DB_PATH: path.join(dataDir, "dashboard.db") });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("app-started");
  });

  test.skipIf(runsAsRoot)("stops with a fix when the data directory is not writable", () => {
    const dataDir = makeTempDir();
    chmodSync(dataDir, 0o500);

    const result = runEntrypoint({
      LUDASH_DB_PATH: path.join(dataDir, "dashboard.db"),
      LUDASH_IMAGE_VARIANT: "rootless",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("app-started");
    expect(result.stderr).toContain(`ERROR: ${dataDir} is not writable`);
    expect(result.stderr).toContain("sudo chown -R");
    expect(result.stderr).toContain("securityContext.fsGroup");
  });

  test.skipIf(runsAsRoot)("stops when the database, key files or a pending restore cannot be used", () => {
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "dashboard.db");
    writeFileSync(dbPath, "");
    chmodSync(dbPath, 0o400);

    let result = runEntrypoint({ LUDASH_DB_PATH: dbPath });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`ERROR: ${dbPath} is not writable`);
    // The regular image only starts as non-root when 'user:' is set.
    expect(result.stderr).toContain("'user:'");

    chmodSync(dbPath, 0o600);
    const keyPath = path.join(dataDir, ".encryption_salt");
    writeFileSync(keyPath, "salt");
    chmodSync(keyPath, 0o000);

    result = runEntrypoint({ LUDASH_DB_PATH: dbPath });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`ERROR: ${keyPath} is not readable`);

    chmodSync(keyPath, 0o600);
    const pendingDir = path.join(dataDir, "restore-pending");
    mkdirSync(pendingDir);
    chmodSync(pendingDir, 0o500);

    result = runEntrypoint({ LUDASH_DB_PATH: dbPath });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`ERROR: ${pendingDir} is not writable`);

    chmodSync(pendingDir, 0o700);
    result = runEntrypoint({ LUDASH_DB_PATH: dbPath });
    expect(result.status).toBe(0);
  });
});
