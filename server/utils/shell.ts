/** Quotes a value as one shell word: single quotes, with embedded ones closed and reopened. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Encodes a text as one line for the shell's built-in `printf %b`, so a host
 * needs no base64 command (OpenWrt has none). The result is printable ASCII
 * without single quotes, backslash pairs, or `!`, which makes it safe inside
 * single quotes in any login shell, csh and fish included.
 */
export function encodeForPrintf(text: string): string {
  let encoded = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const char = String.fromCharCode(byte);
    if (char === "\n") encoded += "\\n";
    else if (byte < 0x20 || byte > 0x7e || char === "'" || char === "\\" || char === "!") {
      encoded += `\\0${byte.toString(8).padStart(3, "0")}`;
    } else encoded += char;
  }
  return encoded;
}
