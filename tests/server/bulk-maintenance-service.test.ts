import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { dashboardGroups, systems, updateCache } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { EXIT_CANCELLED, getSSHManager, initSSHManager } from "../../server/ssh/connection";
import { clearActiveOperation, getActiveOperation, setActiveOperation } from "../../server/services/active-operation-store";
import { autoremoveSystems, getNextReboots, rebootSystems, type RebootPlanEntry } from "../../server/services/bulk-maintenance-service";
import { getConnectionKey, getSystem } from "../../server/services/system-service";
import * as updateService from "../../server/services/update-service";
import { rebootSystem } from "../../server/services/update-service";
import { createUpgradeBatch, getQueuedOrRunningOperation } from "../../server/services/upgrade-batch-service";

describe("getNextReboots", () => {
  const entry = (id: number, options: Partial<RebootPlanEntry> = {}): RebootPlanEntry =>
    ({ id, groupId: null, groupPriority: 1, priority: 1, jumpHosts: [], ...options });
  const next = (pending: RebootPlanEntry[], sending: RebootPlanEntry[] = [], restarting: RebootPlanEntry[] = []) =>
    getNextReboots({ pending, sending, restarting }).map(({ id }) => id);
  /** The steps when every reboot finishes before the next one is looked for. */
  const steps = (pending: RebootPlanEntry[]) => {
    const result: number[][] = [];
    while (pending.length > 0) {
      const ids = next(pending);
      result.push(ids);
      pending = pending.filter(({ id }) => !ids.includes(id));
    }
    return result;
  };

  test("follows the group priorities, then the system priorities within a group", () => {
    expect(steps([
      entry(1, { groupId: 10, groupPriority: 2, priority: 1 }),
      entry(2, { groupId: 20, groupPriority: 1, priority: 5 }),
      entry(3, { groupId: 20, groupPriority: 1, priority: 0 }),
      entry(4, { groupId: 20, groupPriority: 1, priority: 0 }),
    ])).toEqual([[3, 4], [2], [1]]);
  });

  test("lets groups with the same priority go on without each other", () => {
    const slow = entry(1, { groupId: 10, priority: 1 });
    const afterSlow = entry(2, { groupId: 10, priority: 2 });
    const otherGroup = entry(3, { groupId: 20, priority: 2 });
    const laterGroup = entry(4, { groupId: 30, groupPriority: 2 });
    expect(next([afterSlow, otherGroup, laterGroup], [], [slow])).toEqual([3]);
    expect(next([afterSlow, laterGroup], [], [slow])).toEqual([]);
  });

  test("reboots jump hosts after the systems behind them when the priorities allow it", () => {
    // 3 is reached through 2, which is reached through 1.
    expect(steps([entry(1), entry(2, { jumpHosts: [1] }), entry(3, { jumpHosts: [2, 1] }), entry(4)]))
      .toEqual([[3, 4], [2], [1]]);
    // The priorities put the jump host first.
    expect(steps([entry(1, { priority: 0 }), entry(2, { jumpHosts: [1] })])).toEqual([[1], [2]]);
  });

  test("never takes a jump host down while a system of another group is connected through it", () => {
    const host = entry(1, { groupId: 10 });
    const behind = entry(2, { groupId: 20, priority: 2, jumpHosts: [1] });
    expect(next([host], [behind])).toEqual([]);
    expect(next([behind], [host])).toEqual([]);
    expect(next([behind], [], [host])).toEqual([]);
    expect(next([behind])).toEqual([2]);
  });

  test("still reboots hosts that jump through each other", () => {
    expect(steps([entry(1, { jumpHosts: [2] }), entry(2, { jumpHosts: [1] })])).toEqual([[1, 2]]);
  });
});

describe("rebootSystems", () => {
  const WAIT = { intervalMs: 5, timeoutMs: 2000 };
  const BUSY = "An operation is already queued or running on this system";
  let tempDir: string;
  let outerJumpHost: number;
  let jumpHost: number;
  let behind: number;
  /** The systems that got a reboot command, in order. */
  let reboots: number[];
  /** The addresses that were connected to, jump hosts included. */
  let connected: string[];
  /** The boot ID and the start of the init process, with `?` for a hidden one. */
  let getBootMarker: (systemId: number) => string;
  /** What the probe for the boot marker returns. */
  let answerProbe: (marker: string) => { stdout: string; exitCode: number };
  let respond: (systemId: number) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-bulk-maintenance-test-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    const insert = (name: string, proxyJumpSystemId?: number) => getDb().insert(systems).values({
      name, hostname: `${name}.local`, username: "root", pkgManager: "apt", proxyJumpSystemId,
    }).returning({ id: systems.id }).get().id;
    outerJumpHost = insert("outer");
    jumpHost = insert("jump");
    behind = insert("behind", jumpHost);

    reboots = [];
    connected = [];
    getBootMarker = (id) => reboots.includes(id) ? "boot-2 16" : "boot-1 16";
    answerProbe = (marker) => ({ stdout: `ludash-boot ${marker}\n`, exitCode: 0 });
    respond = async () => ({ stdout: "", stderr: "", exitCode: 0 });
    useSsh(5);
  });

  /** Keeps the real connection queue and jump host lookup; only the connections are fake. */
  function useSsh(maxConcurrent: number) {
    const ssh = initSSHManager(maxConcurrent, 1, 1, getEncryptor()) as any;
    ssh.openForwardStream = async () => ({});
    ssh.connectSingleHop = async (hop: { systemId: number; hostname: string }) => {
      connected.push(hop.hostname);
      return { id: hop.systemId, end: () => {} };
    };
    ssh.runCommand = async (system: { id: number }, command: string) => {
      if (command.includes("/cluster/tasks")) return { stdout: "[]", stderr: "", exitCode: 0 };
      if (command.includes("boot_id")) return { stderr: "", ...answerProbe(getBootMarker(system.id)) };
      reboots.push(system.id);
      return respond(system.id);
    };
  }

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Keeps the system behind the jump host rebooting until the returned function is called. */
  function holdFirstWave(): () => void {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    respond = async (id) => {
      if (id === behind) await held;
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    return release;
  }

  test("a waiting jump host cannot be rebooted by another request", async () => {
    const release = holdFirstWave();
    const first = rebootSystems([jumpHost, behind], { wait: WAIT });
    await vi.waitFor(() => expect(reboots).toEqual([behind]));

    expect(getQueuedOrRunningOperation(jumpHost)).toMatchObject({ type: "reboot", phase: "queued" });
    expect(await rebootSystems([jumpHost], { wait: WAIT })).toEqual([{ systemId: jumpHost, status: "failed", output: BUSY }]);
    expect(await rebootSystem(jumpHost)).toEqual({ success: false, message: BUSY, busy: true });
    expect(reboots).toEqual([behind]);

    release();
    expect(await first).toMatchObject([
      { systemId: jumpHost, status: "success" },
      { systemId: behind, status: "success" },
    ]);
    expect(reboots).toEqual([behind, jumpHost]);

    // Nothing stays reserved afterwards.
    expect(getQueuedOrRunningOperation(jumpHost)).toBeNull();
    expect(await rebootSystem(jumpHost)).toMatchObject({ success: true });
  });

  test("a jump host that is busy at first is left out, even when it becomes idle", async () => {
    const release = holdFirstWave();
    setActiveOperation(jumpHost, { type: "check", startedAt: "2026-01-01 00:00:00" });
    const run = rebootSystems([jumpHost, behind], { wait: WAIT });
    clearActiveOperation(jumpHost);
    release();

    expect(await run).toEqual([
      { systemId: jumpHost, status: "failed", output: BUSY },
      { systemId: behind, status: "success", output: "Reboot command sent" },
    ]);
    expect(reboots).toEqual([behind]);
  });

  test("a read-only jump host is left out, even when read-only mode is turned off meanwhile", async () => {
    const setReadOnly = (readOnly: number) =>
      getDb().update(systems).set({ readOnly }).where(eq(systems.id, jumpHost)).run();
    const release = holdFirstWave();
    setReadOnly(1);
    const run = rebootSystems([jumpHost, behind], { wait: WAIT });
    expect(getQueuedOrRunningOperation(jumpHost)).toBeNull();
    setReadOnly(0);
    release();

    expect(await run).toMatchObject([
      { systemId: jumpHost, status: "failed", output: expect.stringContaining("read-only") },
      { systemId: behind, status: "success" },
    ]);
    expect(reboots).toEqual([behind]);
  });

  test("a jump host made read-only while it waits is not rebooted", async () => {
    const release = holdFirstWave();
    const run = rebootSystems([jumpHost, behind], { wait: WAIT });
    getDb().update(systems).set({ readOnly: 1 }).where(eq(systems.id, jumpHost)).run();
    release();

    expect((await run)[0]).toMatchObject({ status: "failed", output: expect.stringContaining("read-only") });
    expect(reboots).toEqual([behind]);
  });

  test.each([
    ["the system", () => jumpHost],
    ["a jump host it is reached through", () => outerJumpHost],
  ])("does not reboot a waiting system once %s points to another machine", async (_label, getChangedId) => {
    getDb().update(systems).set({ proxyJumpSystemId: outerJumpHost }).where(eq(systems.id, jumpHost)).run();
    const release = holdFirstWave();
    const run = rebootSystems([jumpHost, behind], { wait: WAIT });
    await vi.waitFor(() => expect(reboots).toEqual([behind]));
    getDb().update(systems).set({ hostname: "replacement.local" }).where(eq(systems.id, getChangedId())).run();
    release();

    expect(await run).toMatchObject([
      { systemId: jumpHost, status: "failed", output: expect.stringContaining("connection settings") },
      // It is reached through the changed host, so nothing tells that it is back.
      { systemId: behind, status: "warning" },
    ]);
    expect(reboots).toEqual([behind]);
    expect(getQueuedOrRunningOperation(jumpHost)).toBeNull();
  });

  test.each([
    ["the system", () => jumpHost],
    ["its jump host", () => outerJumpHost],
  ])("does not reboot a system when %s changes while it waits for an SSH connection slot", async (_label, getChangedId) => {
    useSsh(1);
    const db = getDb();
    db.update(systems).set({ proxyJumpSystemId: null }).where(eq(systems.id, behind)).run();
    db.update(systems).set({ proxyJumpSystemId: outerJumpHost }).where(eq(systems.id, jumpHost)).run();
    const release = holdFirstWave();
    const bulk = rebootSystems([behind, jumpHost], { wait: WAIT });
    // Both run at once, so this one is past everything but the connection queue.
    await vi.waitFor(() => expect(reboots).toEqual([behind]));
    await vi.waitFor(() => expect(getActiveOperation(jumpHost)?.type).toBe("reboot"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    db.update(systems).set({ hostname: "replacement.local" }).where(eq(systems.id, getChangedId())).run();
    release();

    expect(await bulk).toMatchObject([
      { systemId: behind, status: "success" },
      { systemId: jumpHost, status: "failed", output: expect.stringMatching(/^Not rebooted: the connection settings/) },
    ]);
    expect(reboots).toEqual([behind]);
    expect(new Set(connected)).toEqual(new Set(["behind.local"]));

    // The refused connection gave its slot back.
    expect(await rebootSystem(jumpHost)).toMatchObject({ success: true });
  });

  test("does not reboot another machine when a single reboot waits for a slot either", async () => {
    useSsh(1);
    const release = holdFirstWave();
    const first = rebootSystem(behind);
    await vi.waitFor(() => expect(reboots).toEqual([behind]));
    const second = rebootSystem(outerJumpHost);
    getDb().update(systems).set({ hostname: "replacement.local" }).where(eq(systems.id, outerJumpHost)).run();
    release();

    expect(await first).toMatchObject({ success: true });
    expect(await second).toMatchObject({ success: false, message: expect.stringContaining("connection settings") });
    expect(reboots).toEqual([behind]);
  });

  test("still reboots a waiting system when an unrelated setting changes", async () => {
    const release = holdFirstWave();
    const run = rebootSystems([jumpHost, behind], { wait: WAIT });
    getDb().update(systems).set({ name: "renamed" }).where(eq(systems.id, jumpHost)).run();
    release();
    expect((await run)[0]).toMatchObject({ status: "success" });
  });

  test("does not reboot a jump host that something else works on when its turn comes", async () => {
    const release = holdFirstWave();
    const run = rebootSystems([jumpHost, behind], { wait: WAIT });
    await vi.waitFor(() => expect(reboots).toEqual([behind]));
    setActiveOperation(jumpHost, { type: "upgrade_all", startedAt: "2026-01-01 00:00:00" });
    release();

    expect((await run)[0]).toEqual({ systemId: jumpHost, status: "failed", output: BUSY });
    expect(reboots).toEqual([behind]);
    expect(getQueuedOrRunningOperation(jumpHost)).toBeNull();
    clearActiveOperation(jumpHost);
  });

  test("a waiting reboot refuses Upgrade All but not a scheduled upgrade", async () => {
    const release = holdFirstWave();
    getDb().insert(updateCache).values({ systemId: jumpHost, pkgManager: "apt", packageName: "curl", newVersion: "2" }).run();
    const run = rebootSystems([jumpHost, behind], { wait: WAIT });
    await vi.waitFor(() => expect(reboots).toEqual([behind]));

    expect(() => createUpgradeBatch([{ systemId: jumpHost }], { autoRun: false })).toThrow("queued or running");
    expect(() => createUpgradeBatch([{ systemId: jumpHost }], { autoRun: false, scheduled: true })).not.toThrow();

    release();
    expect((await run)[0]).toMatchObject({ status: "failed", output: BUSY });
  });

  describe("with priorities", () => {
    let first: number;
    let second: number;
    let otherGroup: number;
    let laterGroup: number;
    /** The systems that have restarted. */
    let restarted: Set<number>;

    beforeEach(() => {
      const db = getDb();
      const addGroup = (name: string, updatePriority: number) =>
        db.insert(dashboardGroups).values({ name, updatePriority }).returning({ id: dashboardGroups.id }).get().id;
      const addSystem = (name: string, dashboardGroupId: number, updatePriority: number) =>
        db.insert(systems).values({
          name, hostname: `${name}.local`, username: "root", pkgManager: "apt", dashboardGroupId, updatePriority,
        }).returning({ id: systems.id }).get().id;
      const cluster = addGroup("cluster", 1);
      second = addSystem("second", cluster, 2);
      first = addSystem("first", cluster, 1);
      otherGroup = addSystem("other", addGroup("other", 1), 9);
      laterGroup = addSystem("later", addGroup("later", 2), 1);
      restarted = new Set();
      getBootMarker = (id) => restarted.has(id) ? "boot-2 16" : "boot-1 16";
    });

    const ids = () => [laterGroup, second, first, otherGroup];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

    test("waits until the systems before are back, not just until they got the command", async () => {
      const run = rebootSystems(ids(), { wait: WAIT });
      await vi.waitFor(() => expect(reboots).toHaveLength(2));
      await settle();
      // It still answers, but has not restarted yet.
      expect(new Set(reboots)).toEqual(new Set([first, otherGroup]));
      expect(getQueuedOrRunningOperation(first)).toMatchObject({ type: "reboot", phase: "reconnecting" });
      expect(getQueuedOrRunningOperation(second)).toMatchObject({ type: "reboot", phase: "queued" });
      expect(await rebootSystem(first)).toMatchObject({ busy: true });

      restarted.add(first);
      await vi.waitFor(() => expect(reboots[2]).toBe(second));
      restarted.add(second);
      await settle();
      // The other group of the same priority is not back yet.
      expect(reboots).toHaveLength(3);
      restarted.add(otherGroup);
      await vi.waitFor(() => expect(reboots).toHaveLength(4));
      restarted.add(laterGroup);

      expect((await run).map(({ status }) => status)).toEqual(["success", "success", "success", "success"]);
      expect(reboots[3]).toBe(laterGroup);
      for (const id of ids()) expect(getQueuedOrRunningOperation(id)).toBeNull();
    });

    test("leaves the rest of a group alone when a system does not come back", async () => {
      getBootMarker = (id) => id !== first && reboots.includes(id) ? "boot-2 16" : "boot-1 16";
      expect(await rebootSystems(ids(), { wait: { intervalMs: 5, timeoutMs: 60 } })).toMatchObject([
        { systemId: laterGroup, status: "success" },
        { systemId: second, status: "cancelled", output: expect.stringContaining("first") },
        { systemId: first, status: "warning", output: expect.stringContaining("did not come back online") },
        { systemId: otherGroup, status: "success" },
      ]);
      expect(reboots).not.toContain(second);
      expect(getQueuedOrRunningOperation(second)).toBeNull();
    });

    test("treats a system whose state cannot be checked as not back", async () => {
      const waitForReboot = vi.spyOn(updateService, "waitForReboot").mockRejectedValue(new Error("database is locked"));
      expect(await rebootSystems([second, first], { wait: WAIT })).toMatchObject([
        { systemId: second, status: "cancelled" },
        { systemId: first, status: "warning" },
      ]);
      waitForReboot.mockRestore();
    });

    test("goes on after a reboot that was refused, as the system is still up", async () => {
      getBootMarker = (id) => reboots.includes(id) ? "boot-2 16" : "boot-1 16";
      respond = async (id) => id === first
        ? { stdout: "", stderr: "not allowed", exitCode: 1 }
        : { stdout: "", stderr: "", exitCode: 0 };
      expect(await rebootSystems([second, first], { wait: WAIT })).toMatchObject([
        { systemId: second, status: "success" },
        { systemId: first, status: "failed" },
      ]);
    });

    test.each([
      ["no boot marker", "? ?"],
      ["only the boot ID, which a container keeps", "boot-1 ?"],
    ])("with %s, a system is back once it answers after it was offline", async (_label, marker) => {
      getBootMarker = () => marker;
      const run = rebootSystems([first], { wait: WAIT });
      await vi.waitFor(() => expect(reboots).toEqual([first]));
      await settle();
      expect(getQueuedOrRunningOperation(first)?.phase).toBe("reconnecting");

      const ssh = getSSHManager() as any;
      const connect = ssh.connectSingleHop;
      ssh.connectSingleHop = async () => { throw new Error("connect ECONNREFUSED"); };
      await settle();
      ssh.connectSingleHop = connect;

      expect(await run).toMatchObject([{ status: "success" }]);
    });

    test.each([
      ["without an exit code", { stdout: "ludash-boot boot-1 16", exitCode: 0 }],
      ["within a number", { stdout: "ludash-boot boot-1 1", exitCode: 0 }],
      ["after the boot ID", { stdout: "boot-1", exitCode: -1 }],
      ["after a line that looks complete", { stdout: "ludash-boot boot-2 1\n", exitCode: -1 }],
      ["before any output", { stdout: "", exitCode: -1 }],
    ])("does not take a probe that was cut off %s for a restart", async (_label, answer) => {
      const answerFully = answerProbe;
      const run = rebootSystems([second, first], { wait: WAIT });
      await vi.waitFor(() => expect(reboots).toEqual([first]));
      answerProbe = () => answer;
      await settle();
      expect(reboots).toEqual([first]);

      answerProbe = answerFully;
      await settle();
      expect(reboots).toEqual([first]);
      restarted.add(first);
      await vi.waitFor(() => expect(reboots).toEqual([first, second]));
      restarted.add(second);
      expect(await run).toMatchObject([{ status: "success" }, { status: "success" }]);
    });

    test("compares only the parts of the boot marker that are known both times", async () => {
      const run = rebootSystems([first], { wait: WAIT });
      await vi.waitFor(() => expect(reboots).toEqual([first]));
      for (const marker of ["boot-1 ?", "? 16", "? ?"]) {
        getBootMarker = () => marker;
        await settle();
        expect(getQueuedOrRunningOperation(first)?.phase).toBe("reconnecting");
      }
      // A container restarted: only its init process is new.
      getBootMarker = () => "boot-1 99";
      expect(await run).toMatchObject([{ status: "success" }]);
    });

    test("another run never takes a system down while a different priority of its group restarts", async () => {
      const run = rebootSystems([first, second], { wait: WAIT });
      await vi.waitFor(() => expect(reboots).toEqual([first]));
      restarted.add(first);
      await vi.waitFor(() => expect(reboots).toEqual([first, second]));

      const overlapping = rebootSystems([first, otherGroup], { scheduled: true, wait: WAIT });
      await vi.waitFor(() => expect(reboots).toContain(otherGroup));
      restarted.add(otherGroup);
      await settle();
      // The other group goes on, while this one waits for `second`.
      expect(reboots).toEqual([first, second, otherGroup]);
      expect(getQueuedOrRunningOperation(first)).toMatchObject({ type: "reboot", phase: "queued" });

      restarted.add(second);
      expect(await run).toMatchObject([{ status: "success" }, { status: "success" }]);
      await vi.waitFor(() => expect(reboots).toHaveLength(4));
      getBootMarker = () => "boot-3 16";
      expect(await overlapping).toMatchObject([{ status: "success" }, { status: "success" }]);
      expect(reboots).toEqual([first, second, otherGroup, first]);
      expect(getQueuedOrRunningOperation(first)).toBeNull();
    });

    test("another run leaves the group alone too when a system does not come back", async () => {
      const run = rebootSystems([second], { wait: { intervalMs: 5, timeoutMs: 80 } });
      await vi.waitFor(() => expect(reboots).toEqual([second]));
      const waiting = rebootSystems([first], { wait: WAIT });

      expect(await run).toMatchObject([{ status: "warning" }]);
      expect(await waiting).toEqual([
        { systemId: first, status: "cancelled", output: expect.stringContaining("second") },
      ]);
      expect(reboots).toEqual([second]);
      expect(getQueuedOrRunningOperation(first)).toBeNull();
    });

    test("another run waits until the jump host of its system is back", async () => {
      getDb().update(systems).set({ proxyJumpSystemId: otherGroup }).where(eq(systems.id, first)).run();
      const run = rebootSystems([otherGroup], { wait: WAIT });
      await vi.waitFor(() => expect(reboots).toEqual([otherGroup]));
      const behindIt = rebootSystems([first], { wait: WAIT });
      await settle();
      expect(reboots).toEqual([otherGroup]);
      restarted.add(otherGroup);
      await vi.waitFor(() => expect(reboots).toEqual([otherGroup, first]));
      restarted.add(first);
      await Promise.all([run, behindIt]);
    });

    test("does not take another machine for the restarted one", async () => {
      const run = rebootSystems([second, first], { wait: WAIT });
      await vi.waitFor(() => expect(getQueuedOrRunningOperation(first)?.phase).toBe("reconnecting"));
      getDb().update(systems).set({ hostname: "replacement.local" }).where(eq(systems.id, first)).run();
      restarted.add(first);
      expect(await run).toMatchObject([{ status: "cancelled" }, { status: "warning" }]);
      expect(connected).not.toContain("replacement.local");
    });

    test("holds a system that nothing comes after until it is back as well", async () => {
      const run = rebootSystems([laterGroup], { wait: WAIT });
      await vi.waitFor(() => expect(reboots).toEqual([laterGroup]));
      await settle();
      expect(getQueuedOrRunningOperation(laterGroup)).toMatchObject({ phase: "reconnecting" });
      restarted.add(laterGroup);
      expect(await run).toMatchObject([{ status: "success" }]);
      expect(getQueuedOrRunningOperation(laterGroup)).toBeNull();
    });
  });

  test("a schedule waits for a busy system, but leaves one to another bulk reboot", async () => {
    const release = holdFirstWave();
    setActiveOperation(outerJumpHost, { type: "check", startedAt: "2026-01-01 00:00:00" });
    const bulk = rebootSystems([jumpHost, behind], { wait: WAIT });
    await vi.waitFor(() => expect(reboots).toEqual([behind]));

    expect(await rebootSystems([outerJumpHost, jumpHost], { scheduled: true, wait: WAIT })).toEqual([
      { systemId: outerJumpHost, status: "success", output: "Reboot command sent" },
      { systemId: jumpHost, status: "failed", output: BUSY },
    ]);
    release();
    expect(await bulk).toMatchObject([{ status: "success" }, { status: "success" }]);
    expect(reboots).toEqual([behind, outerJumpHost, jumpHost]);
  });

  test.each([
    ["the system", () => jumpHost],
    ["its jump host", () => outerJumpHost],
  ])("leaves out a selected system once %s points to another machine", async (_label, getChangedId) => {
    getDb().update(systems).set({ proxyJumpSystemId: outerJumpHost }).where(eq(systems.id, jumpHost)).run();
    getDb().update(systems).set({ proxyJumpSystemId: null }).where(eq(systems.id, behind)).run();
    const connectionKeys = new Map([jumpHost, behind].map((id) => [id, getConnectionKey(getSystem(id)!)]));
    getDb().update(systems).set({ hostname: "replacement.local" }).where(eq(systems.id, getChangedId())).run();
    const applyAutoremove = vi.spyOn(updateService, "applyAutoremove").mockResolvedValue({ success: true, output: "" });

    const expected = [
      { systemId: jumpHost, status: "failed", output: expect.stringContaining("after it was selected") },
      { systemId: behind, status: "success" },
    ];
    expect(await rebootSystems([jumpHost, behind], { connectionKeys, wait: WAIT })).toMatchObject(expected);
    expect(reboots).toEqual([behind]);
    expect(await autoremoveSystems([jumpHost, behind], { connectionKeys })).toMatchObject(expected);
    expect(applyAutoremove.mock.calls).toEqual([[behind]]);
    applyAutoremove.mockRestore();
  });

  test("reports a cancelled reboot as cancelled", async () => {
    respond = async () => ({ stdout: "", stderr: "Operation cancelled", exitCode: EXIT_CANCELLED });
    expect(await rebootSystems([behind], { wait: WAIT })).toEqual([
      { systemId: behind, status: "cancelled", output: "Operation cancelled" },
    ]);
  });
});
