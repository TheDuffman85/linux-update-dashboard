import { describe, expect, test } from "vitest";
import { Hono } from "hono";
import { rateLimit } from "../../server/middleware/rate-limit";

function incoming(remoteAddress: string) {
  return { incoming: { socket: { remoteAddress, remotePort: 1, remoteFamily: "IPv4" } } };
}

describe("rate limit middleware", () => {
  test("refuses a client past its budget for one path", async () => {
    const app = new Hono();
    app.get("/limited/:id", rateLimit(3, 60_000), (c) => c.text("ok"));

    for (let i = 0; i < 3; i++) {
      expect((await app.request("/limited/1", {}, incoming("192.0.2.1"))).status).toBe(200);
    }
    const refused = await app.request("/limited/1", {}, incoming("192.0.2.1"));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBeTruthy();

    // Other clients and other paths have their own budget.
    expect((await app.request("/limited/1", {}, incoming("192.0.2.2"))).status).toBe(200);
    expect((await app.request("/limited/2", {}, incoming("192.0.2.1"))).status).toBe(200);
  });

  test("keeps serving new clients when every bucket is taken", async () => {
    const app = new Hono();
    app.get("/flood/:id", rateLimit(5, 60_000), (c) => c.text("ok"));

    // More buckets than the limiter keeps (10,000): it drops the oldest instead of
    // answering 429 to everyone who comes after.
    for (let i = 0; i < 10_050; i++) {
      await app.request(`/flood/${i}`, {}, incoming("192.0.2.10"));
    }
    const newcomer = await app.request("/flood/new", {}, incoming("192.0.2.11"));
    expect(newcomer.status).toBe(200);
  });
});
