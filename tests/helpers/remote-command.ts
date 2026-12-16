/** Reverses encodeForPrintf: the text `printf %b` prints on the host. */
export function decodePrintf(encoded: string): string {
  const bytes: number[] = [];
  for (const [token, octal] of encoded.matchAll(/\\0([0-7]{3})|\\n|[^\\]/g)) {
    bytes.push(octal ? Number.parseInt(octal, 8) : token === "\\n" ? 0x0a : token.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The script a wrapped multi-line command runs, or the command itself when it is one line. */
export function remoteScript(command: string): string {
  const match = /^sh -c 'script=\$\(printf %b "\$1"\)[^']*' sh '([^']*)'$/.exec(command);
  return match ? decodePrintf(match[1]) : command;
}
