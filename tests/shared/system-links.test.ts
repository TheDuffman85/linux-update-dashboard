import { describe, expect, test } from "vitest";
import {
  expandSystemLinkUrl,
  normalizeSystemLinksDraft,
  parseSystemLinks,
  SystemLinksValidationError,
  validateSystemLinks,
} from "../../shared/system-links";

const system = { id: 7, name: "web 1", hostname: "web1.example.com", port: 22, username: "deploy" };

describe("system links", () => {
  test("validates and trims links", () => {
    expect(validateSystemLinks([{ label: " Grafana ", url: " https://g/d?host={hostname} " }]))
      .toEqual([{ label: "Grafana", url: "https://g/d?host={hostname}" }]);
  });

  test.each([
    [{ label: "", url: "https://x" }],
    [{ label: "A", url: "" }],
    [{ label: "A", url: "javascript:alert(1)" }],
    [{ label: "A", url: " JavaScript:alert(1)" }],
    [{ label: "A", url: "data:text/html,x" }],
    [{ label: "A", url: "{hostname}" }],
    [{ label: "A", url: "//host/{hostname}" }],
    [{ label: "A", url: "https://x/{password}" }],
  ])("rejects %j", (link) => {
    expect(() => validateSystemLinks([link])).toThrow(SystemLinksValidationError);
  });

  test("rejects non-lists", () => {
    expect(() => validateSystemLinks("x")).toThrow(SystemLinksValidationError);
  });

  test("expands placeholders, URL-encoded", () => {
    expect(expandSystemLinkUrl("https://nms/{hostname}/{name}?id={id}&p={port}&u={username}", system))
      .toBe("https://nms/web1.example.com/web%201?id=7&p=22&u=deploy");
    expect(expandSystemLinkUrl("ssh://{username}@{hostname}:{port}", system))
      .toBe("ssh://deploy@web1.example.com:22");
  });

  test("parses stored links, skipping invalid ones", () => {
    const stored = JSON.stringify([
      { label: "Ok", url: "https://ok/{id}" },
      { label: "Bad", url: "javascript:x" },
      "nope",
    ]);
    expect(parseSystemLinks(stored)).toEqual([{ label: "Ok", url: "https://ok/{id}" }]);
    expect(parseSystemLinks("not json")).toEqual([]);
    expect(parseSystemLinks(undefined)).toEqual([]);
  });

  test("drops blank draft rows before saving", () => {
    expect(normalizeSystemLinksDraft(JSON.stringify([
      { label: " ", url: "" },
      { label: "A ", url: " https://a" },
    ]))).toBe(JSON.stringify([{ label: "A", url: "https://a" }]));
    expect(normalizeSystemLinksDraft("")).toBe("[]");
  });
});
