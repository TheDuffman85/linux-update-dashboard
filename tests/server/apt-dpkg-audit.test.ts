import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectPackageManagerIssue } from "../../server/services/package-manager-issue-service";
import { APT_DPKG_AUDIT_SCRIPT } from "../../server/ssh/parsers/apt";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runAudit(audit: string, states: string[], auditExitCode = 0) {
  const dir = mkdtempSync(join(tmpdir(), "ludash-dpkg-audit-"));
  tempDirs.push(dir);
  const stub = (name: string, body: string) =>
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  writeFileSync(join(dir, "audit.txt"), audit);
  writeFileSync(join(dir, "states.txt"), states.map((state) => `${state}\n`).join(""));
  stub("id", "echo 0");
  stub("sudo", 'while [ "${1#-}" != "$1" ]; do shift; done; exec "$@"');
  stub("dpkg", `cat "${dir}/audit.txt"; exit ${auditExitCode}`);
  stub("dpkg-query", `cat "${dir}/states.txt"`);
  const result = spawnSync("sh", ["-c", APT_DPKG_AUDIT_SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
  });
  return { ...result, issue: detectPackageManagerIssue("apt", result.stdout) };
}

const MISSING_MD5SUMS = `The following packages are missing the md5sums control file in the
database, they need to be reinstalled:
 tar                  GNU version of the tar archiving utility
`;
const UNKNOWN_FOREIGN_ARCH = `The following packages have an unknown foreign architecture, which will
cause dependency issues on front-ends. This can be fixed by registering
the foreign architecture with dpkg --add-architecture:
 libc6:i386           GNU C Library: Shared libraries
`;
const HALF_CONFIGURED = `The following packages are only half configured, probably due to problems
configuring them the first time.  The configuration should be retried using
dpkg --configure <package> or the configure menu option in dselect:
 demo                 demo
`;

describe("APT dpkg audit step", () => {
  test("stays silent on a clean system", () => {
    const result = runAudit("", ["ii "]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  test.each([
    ["a missing md5sums file", MISSING_MD5SUMS],
    ["an unknown foreign architecture", UNKNOWN_FOREIGN_ARCH],
  ])("does not report %s as an interrupted dpkg", (_name, audit) => {
    // Installed, on hold, and removed with its configuration files left behind.
    const result = runAudit(audit, ["ii ", "hi ", "rc "]);
    expect(result.status).toBe(0);
    expect(result.issue).toBeNull();
  });

  test.each([
    ["unpacked", "iU "],
    ["half-configured", "iF "],
    ["half-installed", "iH "],
    ["awaiting triggers", "iW "],
    ["with pending triggers", "it "],
    ["that must be reinstalled", "iiR"],
  ])("reports a package %s", (_name, state) => {
    const result = runAudit(HALF_CONFIGURED, ["ii ", state]);
    expect(result.status).toBe(0);
    expect(result.issue?.issueKey).toBe("apt_dpkg_interrupted");
    expect(result.stdout).toContain(HALF_CONFIGURED.trim());
  });

  test("passes on a failed audit", () => {
    const result = runAudit("dpkg: error: requested operation requires superuser privilege\n", ["ii "], 2);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("superuser privilege");
  });
});
