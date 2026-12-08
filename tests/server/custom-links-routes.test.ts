import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import {
  apiTokens, credentials, settings, systemCustomLinkOrder, systemCustomLinks, systems, users,
} from "../../server/db/schema";
import customLinksRoutes from "../../server/routes/custom-links";
import systemsRoutes from "../../server/routes/systems";
import dashboardRoutes from "../../server/routes/dashboard";
import { authMiddleware } from "../../server/middleware/auth";
import { hashToken } from "../../server/auth/api-token";
import { createSession, initSession } from "../../server/auth/session";
import { initEncryptor } from "../../server/security";
import { createSystem, deleteSystem } from "../../server/services/system-service";
import { createCustomLink } from "../../server/services/custom-link-service";

vi.mock("../../server/generated/distro-lifecycle-data.json", async () => ({
  default: { catalog: (await import("../fixtures/distro-lifecycle-catalog.json")).default },
}));

const incoming = {
  socket: { remoteAddress: "127.0.0.1", remotePort: 12345, remoteFamily: "IPv4" },
};

describe("custom links", () => {
  let tempDir: string;
  let app: Hono;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-custom-links-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    app = new Hono();
    app.route("/api/custom-links", customLinksRoutes);
    app.route("/api/systems", systemsRoutes);
    app.route("/api/dashboard", dashboardRoutes);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function addSystem(name: string, hostname = `${name}.local`) {
    return getDb().insert(systems).values({
      name, hostname, port: 22, authType: "password", username: "deploy",
    }).returning().get();
  }

  function json(method: string, body: unknown): RequestInit {
    return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  }

  async function systemLinks(systemId: number) {
    const res = await app.request(`/api/systems/${systemId}`);
    expect(res.status).toBe(200);
    return (await res.json()).system.customLinks as Array<{ id: number; name: string; url: string }>;
  }

  describe("management routes", () => {
    test("creates, lists, updates and deletes a link", async () => {
      const created = await app.request("/api/custom-links", json("POST", {
        name: " Grafana ", url: "https://grafana/d?host={{hostname}}", description: "",
      }));
      expect(created.status).toBe(201);
      const { link } = await created.json();
      expect(link).toMatchObject({ name: "Grafana", description: null, isDefault: false });

      const updated = await app.request(`/api/custom-links/${link.id}`, json("PUT", { isDefault: true }));
      expect(updated.status).toBe(200);
      expect((await updated.json()).link).toMatchObject({ name: "Grafana", isDefault: true });

      const list = await (await app.request("/api/custom-links")).json();
      expect(list.links).toHaveLength(1);
      expect(list.placeholders).toEqual(["id", "name", "hostname", "port", "username"]);

      expect((await app.request(`/api/custom-links/${link.id}`, { method: "DELETE" })).status).toBe(200);
      expect((await app.request(`/api/custom-links/${link.id}`, { method: "DELETE" })).status).toBe(404);
    });

    test("refuses a link that could run script, with a code the client translates", async () => {
      for (const url of ["javascript:alert(1)", " JavaScript:alert(1)", "data:text/html,x"]) {
        const res = await app.request("/api/custom-links", json("POST", { name: "Bad", url }));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: "schemeNotAllowed" });
      }
      const placeholder = await app.request("/api/custom-links", json("POST", { name: "A", url: "{{hostname}}" }));
      expect(await placeholder.json()).toMatchObject({ code: "schemeRequired" });
      const unknown = await app.request("/api/custom-links", json("POST", { name: "A", url: "https://x/{{password}}" }));
      expect(await unknown.json()).toMatchObject({ code: "unknownPlaceholder", values: { placeholder: "password" } });
    });

    test("keeps links in the order set, for the page and each system's menu", async () => {
      const system = addSystem("a");
      const zabbix = createCustomLink({ name: "Zabbix", url: "https://zabbix/{{id}}", isDefault: true });
      const grafana = createCustomLink({ name: "Grafana", url: "https://grafana/{{id}}", isDefault: true });
      const names = async () =>
        (await (await app.request("/api/custom-links")).json()).links.map((link: { name: string }) => link.name);

      // A new link goes last, whatever its name.
      expect(await names()).toEqual(["Zabbix", "Grafana"]);

      const res = await app.request("/api/custom-links/reorder", json("PUT", { linkIds: [grafana.id, zabbix.id] }));
      expect(res.status).toBe(200);
      expect(await names()).toEqual(["Grafana", "Zabbix"]);
      expect((await systemLinks(system.id)).map((link) => link.name)).toEqual(["Grafana", "Zabbix"]);

      const nms = createCustomLink({ name: "NMS", url: "https://nms/{{id}}" });
      expect(await names()).toEqual(["Grafana", "Zabbix", "NMS"]);

      // The order must name every link once.
      for (const linkIds of [
        [grafana.id, zabbix.id],
        [grafana.id, zabbix.id, nms.id, nms.id],
        [grafana.id, zabbix.id, 999],
        [grafana.id, zabbix.id, "x"],
        "nope",
      ]) {
        expect((await app.request("/api/custom-links/reorder", json("PUT", { linkIds }))).status).toBe(400);
      }
      expect(await names()).toEqual(["Grafana", "Zabbix", "NMS"]);
    });

    test("checks an update against the stored fields it keeps", async () => {
      const link = createCustomLink({ name: "NMS", url: "https://nms/{{id}}" });
      const res = await app.request(`/api/custom-links/${link.id}`, json("PUT", { url: "javascript:x" }));
      expect(res.status).toBe(400);
      expect((await app.request(`/api/custom-links/${link.id}`, json("PUT", { isDefault: "yes" }))).status).toBe(400);
      expect((await app.request("/api/custom-links/999", json("PUT", { name: "X" }))).status).toBe(404);
      expect((await app.request("/api/custom-links/abc", json("PUT", { name: "X" }))).status).toBe(400);
    });
  });

  describe("on systems", () => {
    test("offers a starred link on every system, even one that leaves it out", async () => {
      const a = addSystem("a");
      const b = addSystem("b");
      const starred = createCustomLink({ name: "Grafana", url: "https://grafana/{{hostname}}", isDefault: true });
      const chosen = createCustomLink({ name: "SSH", url: "ssh://{{username}}@{{hostname}}:{{port}}" });

      expect(await systemLinks(a.id)).toEqual([
        { id: starred.id, name: "Grafana", description: null, url: "https://grafana/a.local" },
      ]);

      // a takes the other link too; b tries to leave the starred one out.
      expect((await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [starred.id, chosen.id] }))).status).toBe(200);
      const res = await app.request(`/api/systems/${b.id}/custom-links`, json("PUT", { linkIds: [] }));
      expect((await res.json()).customLinks.map((link: { id: number }) => link.id)).toEqual([starred.id]);

      expect((await systemLinks(a.id)).map((link) => link.url)).toEqual([
        "https://grafana/a.local",
        "ssh://deploy@a.local:22",
      ]);
      expect((await systemLinks(b.id)).map((link) => link.url)).toEqual(["https://grafana/b.local"]);

      // An opt-out stored by an older version no longer hides it.
      getDb().insert(systemCustomLinks).values({ systemId: b.id, linkId: starred.id, enabled: false }).run();
      expect((await systemLinks(b.id)).map((link) => link.id)).toEqual([starred.id]);

      const list = await (await app.request("/api/custom-links")).json();
      const byName = Object.fromEntries(list.links.map((link: { name: string; systems: Array<{ name: string }> }) =>
        [link.name, link.systems.map((system) => system.name)]));
      expect(byName).toEqual({ Grafana: ["a", "b"], SSH: ["a"] });
    });

    test("keeps a system that matches the default following it", async () => {
      const a = addSystem("a");
      const link = createCustomLink({ name: "NMS", url: "https://nms/{{id}}", isDefault: true });
      await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [link.id] }));
      expect(getDb().select().from(systemCustomLinks).all()).toEqual([]);

      await app.request(`/api/custom-links/${link.id}`, json("PUT", { isDefault: false }));
      expect(await systemLinks(a.id)).toEqual([]);
    });

    test("keeps a system's choice of a link while it is starred", async () => {
      const a = addSystem("a");
      const link = createCustomLink({ name: "NMS", url: "https://nms/{{id}}" });
      const other = createCustomLink({ name: "Wiki", url: "https://wiki/{{name}}" });
      await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [link.id] }));

      await app.request(`/api/custom-links/${link.id}`, json("PUT", { isDefault: true }));
      // Saving the chooser, which cannot change a starred link, leaves its choice alone.
      await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [other.id] }));
      await app.request(`/api/custom-links/${link.id}`, json("PUT", { isDefault: false }));

      expect((await systemLinks(a.id)).map((item) => item.id).sort()).toEqual([link.id, other.id].sort());
    });

    test("leaves out a link a system's values make unparsable", async () => {
      const spaced = addSystem("Web Server", "web.local");
      createCustomLink({ name: "Logs", url: "https://{{name}}/logs", isDefault: true });
      createCustomLink({ name: "NMS", url: "https://nms/{{name}}", isDefault: true });
      expect((await systemLinks(spaced.id)).map((item) => item.url)).toEqual(["https://nms/Web%20Server"]);

      // The page tells the assignment from a link the system can open.
      const list = await (await app.request("/api/custom-links")).json();
      const logs = list.links.find((link: { name: string }) => link.name === "Logs");
      expect(logs.systems).toEqual([{ id: spaced.id, name: "Web Server" }]);
      expect(logs.unusableOn).toEqual([{ id: spaced.id, name: "Web Server" }]);
      expect(list.links.find((link: { name: string }) => link.name === "NMS").unusableOn).toEqual([]);
    });

    test("refuses unknown links and malformed lists", async () => {
      const a = addSystem("a");
      expect((await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [99] }))).status).toBe(400);
      expect((await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: ["1"] }))).status).toBe(400);
      expect((await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", {}))).status).toBe(400);
      expect((await app.request("/api/systems/999/custom-links", json("PUT", { linkIds: [] }))).status).toBe(404);
    });

    test("fills an IPv6 hostname into the host part in brackets", async () => {
      const v6 = addSystem("v6", "fd00::10");
      createCustomLink({ name: "Web", url: "https://{{hostname}}:8443/", isDefault: true });
      expect((await systemLinks(v6.id))[0].url).toBe("https://[fd00::10]:8443/");
    });

    test("sends each card's links with the dashboard systems", async () => {
      const a = addSystem("a");
      addSystem("b");
      const link = createCustomLink({ name: "NMS", url: "https://nms/{{name}}" });
      await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [link.id] }));

      const body = await (await app.request("/api/dashboard/systems")).json();
      const links = Object.fromEntries(body.systems.map((system: { name: string; customLinks: unknown }) =>
        [system.name, system.customLinks]));
      expect(links).toEqual({
        a: [{ id: link.id, name: "NMS", description: null, url: "https://nms/a" }],
        b: [],
      });
    });

    test("leaves the links out while custom links are turned off, and keeps the choices", async () => {
      const a = addSystem("a");
      const link = createCustomLink({ name: "NMS", url: "https://nms/{{name}}", isDefault: true });
      const setEnabled = (value: string) => getDb().update(settings)
        .set({ value }).where(eq(settings.key, "custom_links_enabled")).run();
      expect(getDb().select().from(settings).where(eq(settings.key, "custom_links_enabled")).get()?.value).toBe("true");

      setEnabled("false");
      expect(await systemLinks(a.id)).toEqual([]);
      const saved = await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [] }));
      expect(saved.status).toBe(200);
      expect((await saved.json()).customLinks).toEqual([]);
      const body = await (await app.request("/api/dashboard/systems")).json();
      expect(body.systems[0].customLinks).toEqual([]);

      setEnabled("true");
      expect((await systemLinks(a.id)).map((item) => item.id)).toEqual([link.id]);
    });

    test("lets a system keep its own order, until it goes back to the page's", async () => {
      const a = addSystem("a");
      const b = addSystem("b");
      const grafana = createCustomLink({ name: "Grafana", url: "https://grafana/{{id}}", isDefault: true });
      const ssh = createCustomLink({ name: "SSH", url: "ssh://{{hostname}}" });
      const nms = createCustomLink({ name: "NMS", url: "https://nms/{{id}}", isDefault: true });
      const order = async (systemId: number) => (await app.request(`/api/systems/${systemId}/custom-links`)).json();

      expect(await order(a.id)).toEqual({ linkIds: [grafana.id, ssh.id, nms.id], ownOrder: false });

      // The order names links a system does not offer too, so ticking one later keeps its place.
      const res = await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", {
        linkIds: [], order: [nms.id, ssh.id, grafana.id],
      }));
      expect((await res.json()).customLinks.map((link: { name: string }) => link.name)).toEqual(["NMS", "Grafana"]);
      expect(await order(a.id)).toEqual({ linkIds: [nms.id, ssh.id, grafana.id], ownOrder: true });
      await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [ssh.id] }));
      expect((await systemLinks(a.id)).map((link) => link.name)).toEqual(["NMS", "SSH", "Grafana"]);

      // Reordering the page leaves a system with its own order as it is.
      await app.request("/api/custom-links/reorder", json("PUT", { linkIds: [nms.id, grafana.id, ssh.id] }));
      expect((await systemLinks(b.id)).map((link) => link.name)).toEqual(["NMS", "Grafana"]);
      expect((await systemLinks(a.id)).map((link) => link.name)).toEqual(["NMS", "SSH", "Grafana"]);

      // A link added later goes last, and the dashboard lists the same order.
      const later = createCustomLink({ name: "Later", url: "https://later/{{id}}", isDefault: true });
      const dashboard = await (await app.request("/api/dashboard/systems")).json();
      const onA = dashboard.systems.find((system: { id: number }) => system.id === a.id);
      expect(onA.customLinks.map((link: { name: string }) => link.name)).toEqual(["NMS", "SSH", "Grafana", "Later"]);

      // Bad orders change nothing.
      for (const bad of [[nms.id, nms.id], [999], ["x"], "nope"]) {
        const refused = await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [], order: bad }));
        expect(refused.status).toBe(400);
      }
      expect((await order(a.id)).ownOrder).toBe(true);
      expect((await systemLinks(a.id)).map((link) => link.name)).toEqual(["NMS", "SSH", "Grafana", "Later"]);

      await app.request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [ssh.id], order: null }));
      expect(await order(a.id)).toEqual({ linkIds: [nms.id, grafana.id, ssh.id, later.id], ownOrder: false });
      expect((await app.request("/api/systems/999/custom-links")).status).toBe(404);
    });

    test("gives a duplicate its source's choices, and drops them with the system", () => {
      const credential = getDb().insert(credentials).values({
        name: "deploy", kind: "usernamePassword", payload: JSON.stringify({ username: "deploy", password: "x" }),
      }).returning().get();
      const source = addSystem("source");
      getDb().update(systems).set({ credentialId: credential.id }).where(eq(systems.id, source.id)).run();
      const link = createCustomLink({ name: "NMS", url: "https://nms/{{id}}" });
      getDb().insert(systemCustomLinks).values({ systemId: source.id, linkId: link.id, enabled: true }).run();

      const copyId = createSystem({
        name: "copy", hostname: "copy.local", port: 22, credentialId: credential.id, sourceSystemId: source.id,
      });
      const rows = () => getDb().select().from(systemCustomLinks).all().map((row) => row.systemId).sort();
      expect(rows()).toEqual([source.id, copyId].sort());

      deleteSystem(copyId);
      expect(rows()).toEqual([source.id]);
    });

    test("gives a duplicate its source's order", () => {
      const credential = getDb().insert(credentials).values({
        name: "deploy", kind: "usernamePassword", payload: JSON.stringify({ username: "deploy", password: "x" }),
      }).returning().get();
      const source = addSystem("source");
      const first = createCustomLink({ name: "First", url: "https://first/{{id}}", isDefault: true });
      const second = createCustomLink({ name: "Second", url: "https://second/{{id}}", isDefault: true });
      getDb().insert(systemCustomLinkOrder).values([
        { systemId: source.id, linkId: second.id, sortOrder: 0 },
        { systemId: source.id, linkId: first.id, sortOrder: 1 },
      ]).run();

      const copyId = createSystem({
        name: "copy", hostname: "copy.local", port: 22, credentialId: credential.id, sourceSystemId: source.id,
      });
      const copied = getDb().select().from(systemCustomLinkOrder).where(eq(systemCustomLinkOrder.systemId, copyId)).all();
      expect(copied.sort((x, y) => x.sortOrder - y.sortOrder).map((row) => row.linkId)).toEqual([second.id, first.id]);

      deleteSystem(copyId);
      expect(getDb().select().from(systemCustomLinkOrder).where(eq(systemCustomLinkOrder.systemId, copyId)).all()).toEqual([]);
    });
  });

  describe("access", () => {
    function protectedApp() {
      const protectedApp = new Hono();
      protectedApp.use("/api/*", authMiddleware);
      protectedApp.route("/api/custom-links", customLinksRoutes);
      protectedApp.route("/api/systems", systemsRoutes);
      return protectedApp;
    }

    async function bearerToken(permissions: string[]): Promise<string> {
      const token = `ludash_${randomBytes(32).toString("hex")}`;
      const user = getDb().insert(users).values({
        username: `api-${randomBytes(4).toString("hex")}`, passwordHash: "unused", isAdmin: 1,
      }).returning({ id: users.id }).get();
      getDb().insert(apiTokens).values({
        userId: user.id, name: "token", tokenHash: await hashToken(token), permissions: JSON.stringify(permissions),
      }).run();
      return token;
    }

    async function readOnlySessionCookie(): Promise<string> {
      const user = getDb().insert(users).values({
        username: "viewer", passwordHash: "unused", isAdmin: 0, role: "read-only",
      }).returning({ id: users.id, username: users.username }).get();
      initSession("custom-links-test-session-secret");
      const sessionApp = new Hono();
      sessionApp.get("/", async (c) => {
        await createSession(c, user.id, user.username);
        return c.json({ ok: true });
      });
      const cookie = (await sessionApp.request("/")).headers.get("set-cookie")?.split(";")[0];
      if (!cookie) throw new Error("Expected session cookie");
      return cookie;
    }

    test("keeps link management from API tokens", async () => {
      const token = await bearerToken(["systems:edit", "systems:add"]);
      for (const [method, path] of [["GET", "/api/custom-links"], ["POST", "/api/custom-links"], ["PUT", "/api/custom-links/1"], ["DELETE", "/api/custom-links/1"]]) {
        const res = await protectedApp().request(path, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: method === "GET" || method === "DELETE" ? undefined : "{}",
        }, { incoming });
        expect(res.status, `${method} ${path}`).toBe(403);
      }
    });

    test("lets a token choose a system's links only with the edit permission", async () => {
      const a = addSystem("a");
      const link = createCustomLink({ name: "NMS", url: "https://nms/{{id}}" });
      const put = async (token: string) => protectedApp().request(`/api/systems/${a.id}/custom-links`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ linkIds: [link.id] }),
      }, { incoming });
      expect((await put(await bearerToken(["systems:organize"]))).status).toBe(403);
      expect((await put(await bearerToken(["systems:edit"]))).status).toBe(200);
    });

    test("shows a read-only user a system's links but lets them change nothing", async () => {
      const a = addSystem("a");
      const link = createCustomLink({ name: "NMS", url: "https://nms/{{id}}", isDefault: true });
      const cookie = await readOnlySessionCookie();
      const request = (path: string, init: RequestInit = {}) =>
        protectedApp().request(path, { ...init, headers: { ...init.headers, Cookie: cookie } }, { incoming });

      const detail = await request(`/api/systems/${a.id}`);
      expect(detail.status).toBe(200);
      expect((await detail.json()).system.customLinks).toEqual([
        { id: link.id, name: "NMS", description: null, url: `https://nms/${a.id}` },
      ]);
      expect((await request("/api/custom-links")).status).toBe(403);
      expect((await request(`/api/systems/${a.id}/custom-links`, json("PUT", { linkIds: [] }))).status).toBe(403);
    });
  });
});
