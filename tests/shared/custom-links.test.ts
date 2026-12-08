import { describe, expect, test } from "vitest";
import {
  CustomLinkValidationError,
  MAX_CUSTOM_LINK_NAME_LENGTH,
  expandCustomLinkUrl,
  getCustomLinkError,
  validateCustomLink,
} from "../../shared/custom-links";

const system = { id: 7, name: "web 1", hostname: "web1.example.com", port: 2222, username: "deploy" };

describe("custom link validation", () => {
  test("trims a link and stores an empty description as null", () => {
    expect(validateCustomLink({ name: " Grafana ", url: " https://g/d?host={{hostname}} ", description: "  " }))
      .toEqual({ name: "Grafana", url: "https://g/d?host={{hostname}}", description: null });
  });

  test("accepts placeholders with spaces inside the braces", () => {
    expect(validateCustomLink({ name: "A", url: "https://nms/{{ hostname }}" }).url).toBe("https://nms/{{ hostname }}");
  });

  test.each([
    [{ name: "", url: "https://x" }, "nameRequired"],
    [{ name: "x".repeat(MAX_CUSTOM_LINK_NAME_LENGTH + 1), url: "https://x" }, "nameTooLong"],
    [{ name: "A", url: "" }, "urlRequired"],
    [{ name: "A", url: "{{hostname}}/x" }, "schemeRequired"],
    [{ name: "A", url: "//host/{{hostname}}" }, "schemeRequired"],
    [{ name: "A", url: "java{{name}}script:alert(1)" }, "schemeRequired"],
    [{ name: "A", url: "javascript:alert(1)" }, "schemeNotAllowed"],
    [{ name: "A", url: " JavaScript:alert(1)" }, "schemeNotAllowed"],
    [{ name: "A", url: "data:text/html,x" }, "schemeNotAllowed"],
    [{ name: "A", url: "vbscript:x" }, "schemeNotAllowed"],
    [{ name: "A", url: "https://x/{{password}}" }, "unknownPlaceholder"],
    [{ name: "A", url: "https://x/{{}}" }, "unknownPlaceholder"],
    [{ name: "A", url: "https://exa mple.com/" }, "invalidUrl"],
    [{ name: "A", url: "https://x", description: "d".repeat(201) }, "descriptionTooLong"],
  ])("rejects %j as %s", (link, code) => {
    const error = getCustomLinkError(link);
    expect(error).toBeInstanceOf(CustomLinkValidationError);
    expect(error?.code).toBe(code);
  });

  test("names the unknown placeholder and the refused scheme", () => {
    expect(getCustomLinkError({ name: "A", url: "https://x/{{password}}" })?.values).toEqual({ placeholder: "password" });
    expect(getCustomLinkError({ name: "A", url: "javascript:x" })?.message).toBe("javascript: links are not allowed");
  });
});

describe("custom link URLs", () => {
  test("fills placeholders, URL-encoded", () => {
    expect(expandCustomLinkUrl("https://nms/{{hostname}}/{{name}}?id={{id}}&p={{port}}&u={{username}}", system))
      .toBe("https://nms/web1.example.com/web%201?id=7&p=2222&u=deploy");
    expect(expandCustomLinkUrl("ssh://{{username}}@{{hostname}}:{{port}}", system))
      .toBe("ssh://deploy@web1.example.com:2222");
  });

  test("keeps a system value from adding to the URL's structure", () => {
    expect(expandCustomLinkUrl("https://nms/?q={{name}}", { ...system, name: "a&b=c#d" }))
      .toBe("https://nms/?q=a%26b%3Dc%23d");
  });

  test("brackets an IPv6 hostname in the host part, and encodes it elsewhere", () => {
    const v6 = { ...system, hostname: "fd00::1" };
    expect(expandCustomLinkUrl("ssh://{{username}}@{{hostname}}:{{port}}", v6)).toBe("ssh://deploy@[fd00::1]:2222");
    expect(expandCustomLinkUrl("https://{{hostname}}/", v6)).toBe("https://[fd00::1]/");
    expect(expandCustomLinkUrl("https://[{{hostname}}]/", v6)).toBe("https://[fd00::1]/");
    expect(expandCustomLinkUrl("https://nms/device/{{hostname}}", v6)).toBe("https://nms/device/fd00%3A%3A1");
    // Browsers' URL parser refuses a zone in the host, so such a link is left out.
    expect(expandCustomLinkUrl("https://{{hostname}}/", { ...system, hostname: "fe80::1%eth0" })).toBeNull();
    expect(URL.canParse(expandCustomLinkUrl("https://{{hostname}}:8443/", v6) ?? "")).toBe(true);
  });

  test("refuses a URL whose scheme is not allowed", () => {
    expect(expandCustomLinkUrl("javascript:alert({{id}})", system)).toBeNull();
    expect(expandCustomLinkUrl("{{name}}", { ...system, name: "javascript:alert(1)" })).toBeNull();
  });

  test("refuses a URL that a system's values make unparsable", () => {
    expect(expandCustomLinkUrl("https://{{name}}/logs", { ...system, name: "Web Server" })).toBeNull();
    expect(expandCustomLinkUrl("https://{{name}}/logs", { ...system, name: "web" })).toBe("https://web/logs");
  });
});
