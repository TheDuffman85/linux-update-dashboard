import { describe, expect, test } from "vitest";
import { validatePassword } from "../../client/lib/form-validation";

describe("validatePassword", () => {
  test("requires at least 8 characters", () => {
    expect(validatePassword("Abc123")).toBe("Password must be at least 8 characters");
  });

  test("requires a lowercase letter", () => {
    expect(validatePassword("ABCDEFG1")).toBe("Password must contain a lowercase letter");
  });

  test("requires an uppercase letter", () => {
    expect(validatePassword("abcdefg1")).toBe("Password must contain an uppercase letter");
  });

  test("requires a digit", () => {
    expect(validatePassword("Abcdefgh")).toBe("Password must contain a digit");
  });

  test("refuses passwords longer than bcrypt reads", () => {
    expect(validatePassword(`Abcdefg1${"x".repeat(64)}`)).toBeNull();
    expect(validatePassword(`Abcdefg1${"x".repeat(65)}`)).toBe("Password must be at most 72 bytes");
    // Counted in UTF-8 bytes, not characters.
    expect(validatePassword(`Abcdefg1${"ä".repeat(33)}`)).toBe("Password must be at most 72 bytes");
  });

  test("accepts a valid password", () => {
    expect(validatePassword("Abcdefg1")).toBeNull();
  });
});
