import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "child_process";
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { credentials } from "../../server/db/schema";
import { getEncryptor, initEncryptor } from "../../server/security";
import { getSSHManager, initSSHManager } from "../../server/ssh/connection";
import * as systemService from "../../server/services/system-service";
import { restartServices } from "../../server/services/update-service";

// Runs against docker/test-systems (service "service-restart"):
//   docker compose -f docker/test-systems/docker-compose.yml up -d --build service-restart
const runIntegration = process.env.LUDASH_RUN_DOCKER_INTEGRATION === "1";
const integrationTest = runIntegration ? test : test.skip;
const host = process.env.LUDASH_SERVICE_RESTART_TEST_HOST ?? "127.0.0.1";
const port = Number(process.env.LUDASH_SERVICE_RESTART_TEST_PORT ?? "2019");
const container = process.env.LUDASH_SERVICE_RESTART_TEST_CONTAINER ?? "ludash-test-service-restart";

const FLAGGED = ["ludash-demo-a.service", "ludash-demo-b.service", "lxc-ludash-demo.service", "nginx.service"];

describe("service restart integration", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-service-restart-integration-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    initSSHManager(1, 10, 120, getEncryptor());
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function addSystem(username: string): number {
    const credentialId = getDb().insert(credentials).values({
      name: username,
      kind: "usernamePassword",
      payload: JSON.stringify({ username, password: getEncryptor().encrypt("testpass") }),
    }).returning({ id: credentials.id }).get().id;
    const systemId = systemService.createSystem({
      name: `Service restart (${username})`,
      hostname: host,
      port,
      credentialId,
      hostKeyVerificationEnabled: false,
      serviceRestartEnabled: true,
    });
    return systemId;
  }

  async function scan(systemId: number) {
    const sshManager = getSSHManager();
    const conn = await sshManager.connect(systemService.getSystem(systemId)! as Record<string, unknown>);
    try {
      await systemService.updateSystemInfo(systemId, sshManager, conn);
    } finally {
      sshManager.disconnect(conn);
    }
    const system = systemService.getSystem(systemId)!;
    return { system, info: systemService.parseServiceRestartInfo(system.serviceRestartInfo) };
  }

  integrationTest.each(["root", "testuser"])("finds every flagged service as %s", async (username) => {
    const { system, info } = await scan(addSystem(username));

    expect(info?.status).toBe("ok");
    expect(info?.init).toBe("systemd");
    expect(info?.services.map((service) => service.unit)).toEqual(FLAGGED);
    expect(info?.services.find((service) => service.unit === "nginx.service")?.files).toContain("/usr/sbin/nginx");
    expect(info?.otherProcesses.map((process) => process.comm)).toContain("ludash-demo-dae");
    // lxc-ludash-demo matches the default skip list, so it is listed but not counted.
    // The daemon started outside a service counts by its name.
    expect(system.serviceRestartCount).toBe(4);
  });

  integrationTest.each([
    ["denied", "denied"],
    ["partial", "partial"],
    ["unsupported", "unsupported"],
  ] as const)("reports %s scans", async (username, status) => {
    const { info } = await scan(addSystem(username));

    expect(info?.status).toBe(status);
    // Only a partial scan returns results, and these users run no flagged services.
    expect(info?.services).toEqual([]);
  });

  integrationTest("restarts allowed services and reports the one sudo refuses", async () => {
    const systemId = addSystem("testuser");
    await scan(systemId);

    try {
      const result = await restartServices(systemId, ["ludash-demo-a.service", "ludash-demo-b.service"]);

      expect(result).toMatchObject({
        status: "warning",
        restarted: ["ludash-demo-a.service"],
        failed: ["ludash-demo-b.service"],
      });
      // The scan after the restart no longer flags the restarted service.
      const info = systemService.parseServiceRestartInfo(systemService.getSystem(systemId)?.serviceRestartInfo);
      expect(info?.stale).toBeUndefined();
      expect(info?.services.map((service) => service.unit)).toEqual(
        FLAGGED.filter((unit) => unit !== "ludash-demo-a.service"),
      );
    } finally {
      // Flag the restarted service again, so the fixture is ready for the next run.
      execFileSync("docker", ["exec", container, "ludash-simulate-upgrade"]);
    }
  });
});
