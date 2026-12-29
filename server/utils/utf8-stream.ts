/** How many bytes at the end are the start of a character whose rest is missing. */
function incompleteTailLength(bytes: Buffer): number {
  for (let length = 1; length <= Math.min(3, bytes.length); length++) {
    const byte = bytes[bytes.length - length];
    if ((byte & 0xc0) === 0x80) continue; // Continuation byte: its lead byte is further ahead.
    const characterLength = byte >= 0xf0 && byte <= 0xf4 ? 4 : byte >= 0xe0 && byte < 0xf0 ? 3 : byte >= 0xc2 && byte < 0xe0 ? 2 : 1;
    return characterLength > length ? length : 0;
  }
  return 0;
}

/**
 * Decodes UTF-8 that arrives in chunks, which may end in the middle of a
 * character. Unlike Node's StringDecoder it tells how many bytes it holds back,
 * so a reader that continues later can start at that character again.
 */
export class Utf8StreamDecoder {
  #held: Buffer = Buffer.alloc(0);

  get heldBytes(): number {
    return this.#held.length;
  }

  push(chunk: Buffer): string {
    const bytes = this.#held.length > 0 ? Buffer.concat([this.#held, chunk]) : chunk;
    const end = bytes.length - incompleteTailLength(bytes);
    this.#held = Buffer.from(bytes.subarray(end));
    return bytes.toString("utf8", 0, end);
  }

  /** What is left once the stream has ended: a replacement character for a cut-off one. */
  flush(): string {
    const rest = this.#held.toString("utf8");
    this.#held = Buffer.alloc(0);
    return rest;
  }
}
