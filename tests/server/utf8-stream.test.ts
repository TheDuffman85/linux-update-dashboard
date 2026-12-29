import { describe, expect, test } from "vitest";
import { Utf8StreamDecoder } from "../../server/utils/utf8-stream";

describe("Utf8StreamDecoder", () => {
  const text = "Größe ✓ 更新 📦 ok";
  const bytes = Buffer.from(text);

  test("decodes the same text wherever a chunk ends", () => {
    for (let cut = 0; cut <= bytes.length; cut++) {
      const decoder = new Utf8StreamDecoder();
      expect(decoder.push(bytes.subarray(0, cut)) + decoder.push(bytes.subarray(cut)) + decoder.flush()).toBe(text);
    }
  });

  test("decodes text that arrives byte by byte", () => {
    const decoder = new Utf8StreamDecoder();
    expect([...bytes].map((byte) => decoder.push(Buffer.from([byte]))).join("")).toBe(text);
    expect(decoder.heldBytes).toBe(0);
  });

  test("tells how many bytes of a cut-off character it holds back", () => {
    const decoder = new Utf8StreamDecoder();
    expect(decoder.push(Buffer.from("a📦").subarray(0, 4))).toBe("a");
    expect(decoder.heldBytes).toBe(3);
    expect(decoder.flush()).toBe("\ufffd");
    expect(decoder.heldBytes).toBe(0);
  });

  test("decodes bytes that are not UTF-8 like Buffer does", () => {
    const invalid = Buffer.from([0x66, 0xfc, 0x72, 0x20, 0xe9, 0x0a, 0x80, 0xc0, 0x80, 0xf5, 0x41, 0xe2, 0x28]);
    for (let cut = 0; cut <= invalid.length; cut++) {
      const decoder = new Utf8StreamDecoder();
      expect(decoder.push(invalid.subarray(0, cut)) + decoder.push(invalid.subarray(cut)) + decoder.flush())
        .toBe(invalid.toString("utf8"));
    }
  });
});
