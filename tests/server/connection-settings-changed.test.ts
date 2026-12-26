/** What operations make of a connection that was not tried, as the system was edited while it waited. */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { and, eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems, updateHistory } from "../../server/db/schema";
import { initEncryptor } from "../../server/security";
import { ConnectionSettingsChangedError, EXIT_FILES_GONE, EXIT_MONITORING_LOST, getSSHManager } from "../../server/ssh/connection";
import { connectionRouteKey, deleteSystem, getSystem } from "../../server/services/system-service";
import { UNKNOWN_BOOT_MARKER, applyUpgradeAll, cancelActiveOperation, checkUpdates, waitForReboot } from "../../server/services/update-service";
import {
  HEALTHY_APK_SIMULATION,
  PERSISTENT_INFO,
  apkCheckReplies,
  cacheUpdate,
  insertSystem,
  installSsh,
  resetSystemCounter,
} from "../helpers/script-harness";

describe("connection settings changed while waiting", () => {
  beforeEach(() => {
    resetSystemCounter();
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(":memory:");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    closeDatabase();
  });

  function setReachable(systemId: number): void {
    getDb().update(systems).set({ isReachable: 1 }).where(eq(systems.id, systemId)).run();
  }

  test.each([
    ["changed settings", () => new ConnectionSettingsChangedError(), 0],
    ["a failed connection", () => new Error("refused"), -1],
  ])("a check stopped by %s stores whether the system is reachable", async (_case, createError, expected) => {
    installSsh();
    const systemId = insertSystem("apk");
    setReachable(systemId);
    vi.spyOn(getSSHManager(), "connect").mockRejectedValue(createError());
    await checkUpdates(systemId);
    expect(getSystem(systemId)?.isReachable).toBe(expected);
  });

  test.each([
    ["changed settings", () => new ConnectionSettingsChangedError(), false],
    ["a failed connection", () => new Error("refused"), true],
  ])("a reboot probe stopped by %s tells whether the system was offline", async (_case, createError, expected) => {
    const harness = installSsh();
    // The host hides its boot ID, so only being offline in between shows the restart.
    harness.run = () => ({ stdout: "ludash-boot ? ?\n" });
    const systemId = insertSystem("apk");
    vi.spyOn(getSSHManager(), "connect").mockRejectedValueOnce(createError());
    expect(await waitForReboot(systemId, {
      route: connectionRouteKey(getSystem(systemId)!), bootMarker: UNKNOWN_BOOT_MARKER, intervalMs: 5, timeoutMs: 60,
    })).toBe(expected);
  });

  test("an upgrade that lost its connection stops reconnecting and keeps its result unknown", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const harness = installSsh();
    harness.persistent = () => ({ stderr: "lost", exitCode: EXIT_MONITORING_LOST, persistentInfo: PERSISTENT_INFO });
    const systemId = insertSystem("apk");
    cacheUpdate(systemId, "apk", "zlib");
    const manager = getSSHManager();
    const connect = vi.spyOn(manager, "connect")
      .mockResolvedValueOnce({} as never)
      .mockRejectedValue(new ConnectionSettingsChangedError());

    let result: Awaited<ReturnType<typeof applyUpgradeAll>> | undefined;
    void applyUpgradeAll(systemId).then((value) => { result = value; });
    await vi.advanceTimersByTimeAsync(20_000);

    // An unknown state keeps post-upgrade scripts and the recheck from running.
    expect(result).toMatchObject({ success: false, stateUnknown: true });
    expect(connect).toHaveBeenCalledTimes(2);
    const entry = getDb().select().from(updateHistory)
      .where(and(eq(updateHistory.systemId, systemId), eq(updateHistory.action, "upgrade_all"))).get();
    expect(`${entry?.output}${entry?.error}`).toContain("can no longer be followed");
  });

  test.each([
    ["the address stayed the same", {}, { success: true }],
    ["the address changed", { hostname: "replacement.local" }, { success: false, stateUnknown: true }],
  ])("a missing result is judged by the updates that are left only if %s", async (_case, change, expected) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const harness = installSsh();
    harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
    harness.persistent = () => ({ stderr: "lost", exitCode: EXIT_MONITORING_LOST, persistentInfo: PERSISTENT_INFO });
    const systemId = insertSystem("apk");
    // The check finds three updates left of these four, on either machine.
    for (const name of ["zlib", "musl", "busybox", "openssl"]) cacheUpdate(systemId, "apk", name);
    // Edited after the files were looked for, so only the check reaches the other machine.
    harness.resume = () => {
      if (Object.keys(change).length) getDb().update(systems).set(change).where(eq(systems.id, systemId)).run();
      return { exitCode: EXIT_FILES_GONE };
    };
    let result: Awaited<ReturnType<typeof applyUpgradeAll>> | undefined;
    void applyUpgradeAll(systemId).then((value) => { result = value; });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(result).toMatchObject(expected);
  });

  /** Loses the connection during an upgrade and waits for what reconnecting makes of it. */
  async function upgradeAfterLostConnection(systemId: number) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let result: Awaited<ReturnType<typeof applyUpgradeAll>> | undefined;
    void applyUpgradeAll(systemId).then((value) => { result = value; });
    await vi.advanceTimersByTimeAsync(60_000);
    return result;
  }

  function installLostUpgrade(replies = apkCheckReplies(HEALTHY_APK_SIMULATION)) {
    const harness = installSsh();
    harness.run = replies;
    harness.persistent = () => ({ stderr: "lost", exitCode: EXIT_MONITORING_LOST, persistentInfo: PERSISTENT_INFO });
    harness.resume = () => ({ exitCode: EXIT_FILES_GONE });
    return harness;
  }

  test("other settings found while looking for the files end the reconnecting", async () => {
    const harness = installLostUpgrade();
    const resume = vi.fn(() => { throw new ConnectionSettingsChangedError(); });
    harness.resume = resume;
    const systemId = insertSystem("apk");
    cacheUpdate(systemId, "apk", "zlib");
    expect(await upgradeAfterLostConnection(systemId)).toMatchObject({ success: false, stateUnknown: true });
    expect(resume).toHaveBeenCalledTimes(1);
  });

  test("a missing result is not judged by a check that asked another machine in between", async () => {
    const harness = installLostUpgrade();
    const systemId = insertSystem("apk");
    for (const name of ["zlib", "musl", "busybox", "openssl"]) cacheUpdate(systemId, "apk", name);
    const { hostname } = getSystem(systemId)!;
    const setHostname = (value: string) => getDb().update(systems).set({ hostname: value }).where(eq(systems.id, systemId)).run();
    harness.resume = () => {
      setHostname("replacement.local");
      return { exitCode: EXIT_FILES_GONE };
    };
    const asked: unknown[] = [];
    vi.spyOn(getSSHManager(), "connect").mockImplementation(async (system, context) => {
      context?.beforeConnect?.();
      asked.push(system.hostname);
      setHostname(hostname);
      return {} as never;
    });
    expect(await upgradeAfterLostConnection(systemId)).toMatchObject({ success: false, stateUnknown: true });
    expect(asked).toEqual([hostname, hostname, "replacement.local"]);
    expect(getSystem(systemId)?.hostname).toBe(hostname);
  });

  test.each([
    ["stays known if the address stayed the same", {}, undefined],
    ["becomes unknown if the address changed", { hostname: "replacement.local" }, true],
  ])("the state after cancelling the check for a missing result %s", async (_case, change, stateUnknown) => {
    const replies = apkCheckReplies(HEALTHY_APK_SIMULATION);
    let systemId = 0;
    installLostUpgrade((command) => {
      if (command.includes("apk update")) {
        if (Object.keys(change).length) getDb().update(systems).set(change).where(eq(systems.id, systemId)).run();
        cancelActiveOperation(systemId);
      }
      return replies(command);
    });
    systemId = insertSystem("apk");
    cacheUpdate(systemId, "apk", "zlib");
    const result = await upgradeAfterLostConnection(systemId);
    expect(result).toMatchObject({ success: false, cancelled: true });
    expect(result?.stateUnknown || undefined).toBe(stateUnknown);
  });

  test.each([
    ["never works", 3, false],
    ["works when it is repeated", 1, true],
  ])("a missing result counts as success only once the updates were listed: the listing %s", async (_case, failures, success) => {
    const replies = apkCheckReplies(HEALTHY_APK_SIMULATION);
    let checks = 0;
    installLostUpgrade((command) => {
      if (command.includes("apk update")) checks += 1;
      if (checks <= failures && command.includes("apk list -u")) return { stderr: "ERROR: unable to read database", exitCode: 1 };
      return replies(command);
    });
    const systemId = insertSystem("apk");
    for (const name of ["zlib", "musl", "busybox", "openssl"]) cacheUpdate(systemId, "apk", name);
    expect(await upgradeAfterLostConnection(systemId)).toMatchObject({ success });
    // The last failure is followed by the usual check after an upgrade.
    expect(checks).toBeGreaterThan(failures);
  });

  test("updates of another manager that could not be checked do not count as installed", async () => {
    const replies = apkCheckReplies(HEALTHY_APK_SIMULATION);
    installLostUpgrade((command) =>
      command.includes("snap") ? { stderr: "error: cannot communicate with server", exitCode: 1 } : replies(command));
    const systemId = insertSystem("apk", ["apk", "snap"]);
    // The check finds the same number of apk updates as before.
    for (const name of ["zlib", "musl", "busybox"]) cacheUpdate(systemId, "apk", name);
    for (const name of ["firefox", "core22"]) cacheUpdate(systemId, "snap", name);
    const result = await upgradeAfterLostConnection(systemId);
    expect(result).toMatchObject({ success: false });
    expect(result?.output).toContain("5 updates before, 5 after");
  });

  test("a check that waited for its turn tells that its system was deleted", async () => {
    installSsh();
    const systemId = insertSystem("apk");
    deleteSystem(systemId);
    await expect(checkUpdates(systemId)).rejects.toThrow("deleted before it could be checked");
  });

  test.each([
    ["fails", () => { throw new Error("refused"); }],
    ["is not tried", () => { throw new ConnectionSettingsChangedError(); }],
    ["works", () => ({})],
  ])("a check tells that its system was deleted when the connection %s", async (_case, connect) => {
    const harness = installSsh();
    harness.run = apkCheckReplies(HEALTHY_APK_SIMULATION);
    const systemId = insertSystem("apk");
    vi.spyOn(getSSHManager(), "connect").mockImplementation(async () => {
      deleteSystem(systemId);
      return connect() as never;
    });
    await expect(checkUpdates(systemId)).rejects.toThrow("deleted while it was being checked");
  });
});
