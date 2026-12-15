import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { initEncryptor, getEncryptor } from "../../server/security";
import { EXIT_CANCELLED, initSSHManager } from "../../server/ssh/connection";
import { detectPackageManagers } from "../../server/ssh/detector";
import { getBuiltinInstalledPackageCommand, parseBuiltinInstalledPackages } from "../../server/ssh/installed-packages";
import { getBuiltinPackageInfoCommand, parsePackageInfo } from "../../server/ssh/package-info";
import { pkgParser } from "../../server/ssh/parsers";
import { parseSystemInfo, SYSTEM_INFO_CMD } from "../../server/ssh/system-info";

test.runIf(process.env.LUDASH_RUN_FREEBSD_INTEGRATION === "1")("upgrades the QEMU fixture over SSH", async () => {
  initEncryptor(randomBytes(32).toString("base64"));
  const encryptor = getEncryptor();
  const ssh = initSSHManager(1, 10, 30, encryptor);
  const conn = await ssh.connect({
    hostname: "127.0.0.1",
    port: Number(process.env.SSH_PORT ?? 2245),
    username: "root",
    authType: "key",
    encryptedPrivateKey: encryptor.encrypt(readFileSync("data/freebsd/id_ed25519", "utf8")),
    hostKeyVerificationEnabled: false, // Each disposable snapshot generates fresh host keys.
  });
  async function run(command: string) {
    const result = await ssh.runCommand(conn, command);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    return result.stdout;
  }
  try {
    expect(await run("echo $SHELL")).toContain("/bin/tcsh");
    const input = await ssh.runPersistentCommand(conn,
      "# sudo -S uses the FIFO\nread value\necho \"$value\"", 15, "fixture-input");
    expect(input).toMatchObject({ exitCode: 0, stdout: "fixture-input\n" });
    const slow = await ssh.runPersistentCommand(conn, "echo before\nsleep 4\necho after");
    expect(slow).toMatchObject({ exitCode: 0, stdout: "before\nafter\n" });

    // The grandchild ignores TERM. Its PID must disappear even if the script
    // leader exits before the monitor escalates to KILL.
    const controller = new AbortController();
    let output = "";
    const stopped = await ssh.runPersistentCommand(conn,
      `sh -c 'trap "" TERM; echo child=$$; exec sleep 45' & wait`, 30, undefined,
      (chunk) => {
        output += chunk;
        if (/child=\d+\n/.test(output)) controller.abort();
      }, { signal: controller.signal });
    expect(stopped.exitCode, stopped.stderr).toBe(EXIT_CANCELLED);
    const child = /child=(\d+)/.exec(output)?.[1];
    expect(child).toBeTruthy();
    expect(await run(`if ps -p ${child} >/dev/null; then echo alive; else echo gone; fi`)).toBe("gone\n");

    expect(await detectPackageManagers(ssh, conn)).toContain("pkg");
    const info = parseSystemInfo(await run(SYSTEM_INFO_CMD));
    expect(info.osId).toBe("freebsd");
    expect(info.uptimeSeconds).toBeGreaterThan(0);
    expect(info.bootId).toMatch(/^[a-f0-9]{32}$/);
    expect(info.memory).toMatch(/Mi$/);
    const inventory = await run(getBuiltinInstalledPackageCommand("pkg")!);
    expect(parseBuiltinInstalledPackages("pkg", inventory)).toContainEqual(
      expect.objectContaining({ packageName: "ludash-demo", currentVersion: "1.0" }),
    );
    const [refresh, check] = pkgParser.getCheckCommands();
    await run(refresh);
    await run("pkg lock -y ludash-demo");
    try {
      expect(pkgParser.parseCheckOutput(await run(check), "", 0)).toMatchObject([
        { packageName: "ludash-demo", currentVersion: "1.0", newVersion: "2.0", isKeptBack: true },
      ]);
    } finally {
      await run("pkg unlock -y ludash-demo");
    }
    expect(pkgParser.parseCheckOutput(await run(check), "", 0)).toMatchObject([
      { packageName: "ludash-demo", currentVersion: "1.0", newVersion: "2.0", repository: "ludash" },
    ]);
    const result = await ssh.runPersistentCommand(conn, pkgParser.getUpgradePackageCommand("ludash-demo"));
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    const details = await run(getBuiltinPackageInfoCommand("pkg", "ludash-demo")!);
    expect(parsePackageInfo("pkg", details).version).toBe("2.0");
    expect(pkgParser.parseCheckOutput(await run(check), "", 0)).toEqual([]);
  } finally {
    ssh.disconnect(conn);
  }
}, 90_000);
