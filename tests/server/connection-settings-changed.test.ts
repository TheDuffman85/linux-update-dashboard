/** What operations make of a connection that was not tried, as the system was edited while it waited. */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { and, eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { systems, updateHistory } from "../../server/db/schema";
import { initEncryptor } from "../../server/security";
import { ConnectionSettingsChangedError, EXIT_MONITORING_LOST, getSSHManager } from "../../server/ssh/connection";
import { connectionRouteKey, getSystem } from "../../server/services/system-service";
import { UNKNOWN_BOOT_MARKER, applyUpgradeAll, checkUpdates, waitForReboot } from "../../server/services/update-service";
import { PERSISTENT_INFO, cacheUpdate, insertSystem, installSsh, resetSystemCounter } from "../helpers/script-harness";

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
});
