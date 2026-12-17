import { describe, expect, test } from "vitest";
import {
  getRecoverableAuthRefreshState,
  isHardAuthRefreshFailure,
  isSessionOutdated,
  type AuthState,
} from "../../client/context/AuthContext";
import { ApiError } from "../../client/lib/client";

function makeState(overrides: Partial<AuthState> = {}): AuthState {
  return {
    user: null,
    loading: false,
    setupRequired: false,
    oidcEnabled: false,
    oidcAutoLogin: false,
    passwordLoginDisabled: false,
    passkeysEnabled: false,
    passkeysAvailable: false,
    totpEnabled: false,
    hasPassword: false,
    backendUnavailable: false,
    ...overrides,
  };
}

describe("auth refresh recovery", () => {
  test("keeps initial auth loading during a recoverable backend outage", () => {
    expect(getRecoverableAuthRefreshState(makeState({ user: null }))).toMatchObject({
      loading: true,
      backendUnavailable: true,
      user: null,
    });
  });

  test("keeps an existing authenticated user during a recoverable backend outage", () => {
    expect(
      getRecoverableAuthRefreshState(makeState({
        user: { userId: 1, username: "admin" },
      })),
    ).toMatchObject({
      loading: false,
      backendUnavailable: true,
      user: { userId: 1, username: "admin" },
    });
  });

  test("treats unauthenticated responses as hard auth failures", () => {
    expect(isHardAuthRefreshFailure(new ApiError(401, "Unauthorized"))).toBe(true);
    expect(isHardAuthRefreshFailure(new ApiError(403, "Forbidden"))).toBe(true);
    expect(isHardAuthRefreshFailure(new ApiError(503, "Unavailable"))).toBe(false);
    expect(isHardAuthRefreshFailure(new TypeError("network down"))).toBe(false);
  });
});

describe("session hints", () => {
  test("a changed role or a 401 asks for a refresh", () => {
    expect(isSessionOutdated({ unauthorized: false, role: "read-only" }, "admin")).toBe(true);
    expect(isSessionOutdated({ unauthorized: false, role: "admin" }, "read-only")).toBe(true);
    expect(isSessionOutdated({ unauthorized: true, role: null }, "admin")).toBe(true);
  });

  test("the same or an unstated role does not", () => {
    expect(isSessionOutdated({ unauthorized: false, role: "admin" }, "admin")).toBe(false);
    expect(isSessionOutdated({ unauthorized: false, role: null }, "admin")).toBe(false);
  });
});
