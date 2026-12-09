/** Quotes a value as one shell word: single quotes, with embedded ones closed and reopened. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
