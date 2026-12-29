const ESCAPED: Readonly<Record<string, string>> = { "<": "\\u003c", ">": "\\u003e", "\u2028": "\\u2028", "\u2029": "\\u2029" }

/** A value written as JavaScript source: nothing in it can end the script tag or the line it stands on. */
export function scriptLiteral(value: unknown): string {
  return String(JSON.stringify(value)).replace(/[<>\u2028\u2029]/gu, character => ESCAPED[character] ?? "")
}
