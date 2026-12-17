import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, AUTH_STATUS_PATH, apiFetch, onSessionHint, pollJob } from "../../client/lib/client";
import { SESSION_ROLE_HEADER } from "../../shared/session-role";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("pollJob", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("continues polling after a transient network failure", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("backend unavailable");
      return jsonResponse({ status: "done", result: { ok: true } });
    }));

    await expect(pollJob("job-1", 0, 3)).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  test("continues polling after a transient server error", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ error: "warming up" }, 503);
      return jsonResponse({ status: "done", result: { ok: true } });
    }));

    await expect(pollJob("job-1", 0, 3)).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  test("uses recoverMissingJob when the backend forgot an in-memory job", async () => {
    const recoverMissingJob = vi.fn(async () => ({ status: "warning" }));
    vi.stubGlobal("fetch", vi.fn(async () =>
      jsonResponse({ error: "Job not found" }, 404)
    ));

    await expect(
      pollJob("job-1", 0, 3, { recoverMissingJob }),
    ).resolves.toEqual({ status: "warning" });
    expect(recoverMissingJob).toHaveBeenCalledOnce();
  });

  test("fails immediately on auth errors", async () => {
    const recoverMissingJob = vi.fn(async () => ({ status: "warning" }));
    vi.stubGlobal("fetch", vi.fn(async () =>
      jsonResponse({ error: "Unauthorized" }, 401)
    ));

    await expect(
      pollJob("job-1", 0, 3, { recoverMissingJob }),
    ).rejects.toMatchObject({ status: 401 } satisfies Partial<ApiError>);
    expect(recoverMissingJob).not.toHaveBeenCalled();
  });
});

describe("apiFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("surfaces conflict response messages", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      jsonResponse({ error: "Reboot blocked: Proxmox backup task is running." }, 409)
    ));

    await expect(apiFetch("/systems/1/reboot", { method: "POST" })).rejects.toMatchObject({
      status: 409,
      message: "Reboot blocked: Proxmox backup task is running.",
    } satisfies Partial<ApiError>);
  });

  test("surfaces message-only error responses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      jsonResponse({ success: false, message: "Reboot failed: Failed to talk to init daemon." }, 500)
    ));

    await expect(apiFetch("/systems/1/reboot", { method: "POST" })).rejects.toMatchObject({
      status: 500,
      message: "Reboot failed: Failed to talk to init daemon.",
    } satisfies Partial<ApiError>);
  });
});

describe("onSessionHint", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubResponse(status: number, role?: string) {
    vi.stubGlobal("fetch", vi.fn(async () => {
      const res = jsonResponse({}, status);
      if (role) res.headers.set(SESSION_ROLE_HEADER, role);
      return res;
    }));
  }

  test("reports the session role of successful and denied responses", async () => {
    const listener = vi.fn();
    const unsubscribe = onSessionHint(listener);

    stubResponse(200, "admin");
    await apiFetch("/systems");
    expect(listener).toHaveBeenLastCalledWith({ unauthorized: false, role: "admin" });

    stubResponse(403, "read-only");
    await expect(apiFetch("/credentials")).rejects.toMatchObject({ status: 403 });
    expect(listener).toHaveBeenLastCalledWith({ unauthorized: false, role: "read-only" });
    unsubscribe();
  });

  test("reports 401 responses until unsubscribed", async () => {
    stubResponse(401);
    const listener = vi.fn();
    const unsubscribe = onSessionHint(listener);

    await expect(apiFetch("/systems")).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledExactlyOnceWith({ unauthorized: true, role: null });

    unsubscribe();
    await expect(apiFetch("/systems")).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledOnce();
  });

  test("does not report the sign-in status check itself", async () => {
    stubResponse(401);
    const listener = vi.fn();
    const unsubscribe = onSessionHint(listener);
    await expect(apiFetch(AUTH_STATUS_PATH)).rejects.toMatchObject({ status: 401 });
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});
