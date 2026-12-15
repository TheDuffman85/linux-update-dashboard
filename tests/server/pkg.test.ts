import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { parsePackageManagerConfigs, serializePackageManagerConfigs, validatePackageManagerConfigsInput } from "../../server/package-manager-configs";
import { buildCommandReference } from "../../server/services/command-reference";
import { getBuiltinScripts, renderCommandTemplate } from "../../server/services/script-service";
import { parseBuiltinInstalledPackages } from "../../server/ssh/installed-packages";
import { parsePackageInfo } from "../../server/ssh/package-info";
import { getParser, pkgParser } from "../../server/ssh/parsers";
import { PFSENSE_TEST, PKG } from "../../server/ssh/parsers/pkg";
import { parseSystemInfo, SYSTEM_INFO_CMD } from "../../server/ssh/system-info";

describe("FreeBSD pkg", () => {
  test("registers the manager and its scripts", () => {
    expect(getParser("pkg")).toBe(pkgParser);
    const scripts = getBuiltinScripts().filter((script) => script.pkgManager === "pkg");
    expect(scripts.map((script) => script.operation)).toEqual([
      "detect", "check_updates", "list_installed_packages", "package_info", "upgrade_all", "upgrade_selected",
    ]);
    expect(scripts[0].steps[0].command).toContain("-x /usr/local/sbin/pkg");
    expect(scripts[1].steps[1].command).toContain("upgrade -n -U");
  });

  test("only lists upgrades the solver intends to install", () => {
    const output = `New packages to be INSTALLED:
    libfoo: 1.0 [FreeBSD]
Installed packages to be UPGRADED:
    pfSense-pkg-acme: 0.9_1 -> 0.10_2 [pfSense]
    python311: 3.11.9,1 -> 3.11.10,1
Installed packages to be DOWNGRADED:
    old: 3 -> 2 [FreeBSD]`;
    expect(pkgParser.parseCheckOutput(output, "", 0)).toMatchObject([
      { packageName: "pfSense-pkg-acme", currentVersion: "0.9_1", newVersion: "0.10_2", repository: "pfSense" },
      { packageName: "python311", newVersion: "3.11.10,1", repository: null },
    ]);
    expect(pkgParser.parseCheckOutput("Your packages are up to date.", "", 0)).toEqual([]);
  });

  test("matches only outdated locked packages by exact name and installed version", () => {
    const listing = `Your packages are up to date.
LUDASH_LOCK foo-bar 1.0_2,1
LUDASH_LOCK current 2
foo-bar-1.0_2,1    <   needs updating (remote has 2.0,1)
other-1.0          <   needs updating (remote has 3.0)`;
    expect(pkgParser.parseCheckOutput(listing, "", 0)).toMatchObject([
      { packageName: "foo-bar", currentVersion: "1.0_2,1", newVersion: "2.0,1", isKeptBack: true },
    ]);
  });

  test("parses installed packages and local details", () => {
    expect(parseBuiltinInstalledPackages("pkg", "curl\t8.1\tFreeBSD:14:amd64\tFreeBSD\tTransfer files")).toMatchObject([
      { packageName: "curl", currentVersion: "8.1", repository: "FreeBSD", summary: "Transfer files" },
    ]);
    expect(parsePackageInfo("pkg", "curl-8.1\nName : curl\nVersion : 8.1\nWWW : https://curl.se/\nComment : Transfer files\nDescription :\nMore text")).toMatchObject({
      name: "curl", homepage: "https://curl.se/", summary: "Transfer files", description: "More text",
    });
  });

  test("validates selections and protects pfSense on both upgrade paths", () => {
    expect(pkgParser.getUpgradePackagesCommand(["foo", "bar"])).toContain("pkg upgrade -y foo bar");
    expect(() => pkgParser.getUpgradePackagesCommand([])).toThrow();
    expect(() => pkgParser.getUpgradePackageCommand("a;id")).toThrow();
    for (const command of [pkgParser.getUpgradeAllCommand(), pkgParser.getUpgradePackageCommand("foo")]) {
      const result = spawnSync("sh", ["-c", command.replace(PFSENSE_TEST, "true").replaceAll(PKG, "false")], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("pfSense");
    }
  });

  test("only accepts explicit boolean firmware permission and preserves it across saves", () => {
    for (const allowPfSenseFirmwareUpgrade of [true, false]) {
      const configs = { pkg: { allowPfSenseFirmwareUpgrade } };
      expect(validatePackageManagerConfigsInput(configs)).toBeNull();
      expect(parsePackageManagerConfigs(serializePackageManagerConfigs(configs))).toEqual(configs);
    }
    const invalid = { pkg: { allowPfSenseFirmwareUpgrade: "true" } };
    expect(validatePackageManagerConfigsInput(invalid)).toMatch(/boolean/);
    expect(parsePackageManagerConfigs(JSON.stringify(invalid))).toBeNull();
    expect(validatePackageManagerConfigsInput({ pkg: { pfSenseUpgradeAction: "true" } })).toMatch(/not supported/);
  });

  test("only requests the native sudoers rule when enabled", () => {
    for (const enabled of [false, true]) {
      const reference = buildCommandReference({
        pkgManager: "pkg", detectedPkgManagers: '["pkg"]', disabledPkgManagers: null,
        pkgManagerConfigs: enabled ? '{"pkg":{"allowPfSenseFirmwareUpgrade":true}}' : null,
      });
      expect(reference.sudoers.some((entry) => entry.command === "/usr/local/sbin/pfSense-upgrade -y")).toBe(enabled);
    }
  });

  test("routes only opted-in pfSense Upgrade all to native firmware management", () => {
    const scripts = getBuiltinScripts().filter((script) => script.pkgManager === "pkg");
    const run = (enabled: boolean | undefined, firewall: boolean, selected = false, tool = "/bin/echo") => {
      const operation = selected ? "upgrade_selected" : "upgrade_all";
      const command = renderCommandTemplate(scripts.find((s) => s.operation === operation)!.steps[0].command, {
        pkgManager: "pkg", config: { allowPfSenseFirmwareUpgrade: enabled }, packages: selected ? ["foo"] : [],
      });
      // Substitute harmless commands for both tools and simulate the remote root account.
      const simulated = command.replace(PFSENSE_TEST, String(firewall))
        .replaceAll("/usr/local/sbin/pfSense-upgrade", tool)
        .replaceAll(PKG, "/bin/echo pkg")
        .replaceAll("$(id -u)", "0");
      return spawnSync("sh", ["-c", simulated], { encoding: "utf8" });
    };
    expect(run(undefined, true).status).toBe(1);
    expect(run(false, true).status).toBe(1);
    expect(run(true, true, true).status).toBe(1);
    expect(run(true, true)).toMatchObject({ status: 0, stdout: "-y\n" });
    expect(run(true, true, false, "/bin/false")).toMatchObject({ status: 1, stdout: "" });
    expect(run(true, true, false, "/nonexistent/pfSense-upgrade").stderr).toContain("unavailable");
    expect(run(true, false)).toMatchObject({ status: 0, stdout: "pkg upgrade -y\n" });
    expect(run(true, false, true).stdout).toBe("pkg upgrade -y foo\n");
  });

  test("identifies pfSense separately from its FreeBSD kernel", () => {
    const script = SYSTEM_INFO_CMD.split('echo "===RPI_ISSUE==="')[0]
      .replace("$(uname -s)", "FreeBSD")
      .replace(PFSENSE_TEST, "true")
      .replace("head -n 1 /etc/version", "echo 2.8.1");
    const os = execFileSync("sh", ["-c", "sysctl() { :; }\n" + script], { encoding: "utf8" });
    expect(parseSystemInfo(os)).toMatchObject({
      osId: "pfsense", osIdLike: "freebsd", osName: "pfSense 2.8.1", osVersion: "2.8.1",
    });
  });
});
