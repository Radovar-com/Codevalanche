/**
 * A small Rust tokenizer, just strict enough for the shapes the censuses read:
 * comments are skipped, string and char literals are real tokens, anything it
 * cannot tokenize throws. Shared by the launch-environment censuses
 * (tests/codevalanche-desktop-sidecar-launch-environment-census.test.mts and
 * tests/local-models/codevalanche-desktop-engine-control-launch-environment-census.test.mts).
 */

export type RustTokenKind = "ident" | "string" | "char" | "lifetime" | "number" | "punct"
export type RustToken = { readonly kind: RustTokenKind; readonly text: string; readonly line: number }

const RAW_STRING_START = /b?r(#*)"/uy

export function tokenizeRust(rawSource: string): RustToken[] {
  const source = rawSource.replace(/\r\n/gu, "\n")
  const tokens: RustToken[] = []
  const length = source.length
  let index = 0
  let line = 1
  const fail = (message: string): never => {
    throw new Error(`Rust tokenizer: ${message} (line ${line})`)
  }
  while (index < length) {
    const character = source[index]
    if (character === "\n") { line += 1; index += 1; continue }
    if (character === " " || character === "\t" || character === "\r") { index += 1; continue }
    if (source.startsWith("//", index)) {
      while (index < length && source[index] !== "\n") index += 1
      continue
    }
    if (source.startsWith("/*", index)) {
      let depth = 1
      index += 2
      while (index < length && depth > 0) {
        if (source.startsWith("/*", index)) { depth += 1; index += 2 }
        else if (source.startsWith("*/", index)) { depth -= 1; index += 2 }
        else { if (source[index] === "\n") line += 1; index += 1 }
      }
      if (depth !== 0) fail("unterminated block comment")
      continue
    }
    RAW_STRING_START.lastIndex = index
    const raw = RAW_STRING_START.exec(source)
    if (raw) {
      const closing = `"${raw[1]}`
      const start = index + raw[0].length
      const end = source.indexOf(closing, start)
      if (end < 0) fail("unterminated raw string")
      const value = source.slice(start, end)
      tokens.push({ kind: "string", text: value, line })
      line += value.split("\n").length - 1
      index = end + closing.length
      continue
    }
    if (character === "\"" || (character === "b" && source[index + 1] === "\"")) {
      const startLine = line
      index += character === "b" ? 2 : 1
      let value = ""
      for (;;) {
        if (index >= length) fail("unterminated string literal")
        const current = source[index]
        if (current === "\"") { index += 1; break }
        if (current === "\\") {
          const next = source[index + 1]
          index += 2
          if (next === "\n") {
            line += 1
            while (index < length && /\s/u.test(source[index])) {
              if (source[index] === "\n") line += 1
              index += 1
            }
          } else {
            const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", "\\": "\\", "\"": "\"", "'": "'" }
            value += simple[next] ?? `\\${next}`
          }
          continue
        }
        if (current === "\n") line += 1
        value += current
        index += 1
      }
      tokens.push({ kind: "string", text: value, line: startLine })
      continue
    }
    if (character === "'" || (character === "b" && source[index + 1] === "'")) {
      const quote = character === "b" ? index + 1 : index
      if (source[quote + 1] === "\\") {
        let end = quote + 3
        while (end < length && source[end] !== "'") end += 1
        if (end >= length) fail("unterminated char literal")
        tokens.push({ kind: "char", text: source.slice(index, end + 1), line })
        index = end + 1
        continue
      }
      const codePoint = source.codePointAt(quote + 1)
      const width = codePoint !== undefined && codePoint > 0xffff ? 2 : 1
      if (codePoint !== undefined && source[quote + 1 + width] === "'") {
        tokens.push({ kind: "char", text: source.slice(index, quote + 2 + width), line })
        index = quote + 2 + width
        continue
      }
      if (character === "b") fail("malformed byte literal")
      let end = quote + 1
      while (end < length && /[A-Za-z0-9_]/u.test(source[end])) end += 1
      tokens.push({ kind: "lifetime", text: source.slice(quote, end), line })
      index = end
      continue
    }
    if (/[A-Za-z_]/u.test(character)) {
      let end = index + 1
      while (end < length && /[A-Za-z0-9_]/u.test(source[end])) end += 1
      tokens.push({ kind: "ident", text: source.slice(index, end), line })
      index = end
      continue
    }
    if (/[0-9]/u.test(character)) {
      let end = index + 1
      while (end < length && /[0-9A-Za-z_]/u.test(source[end])) end += 1
      if (source[end] === "." && /[0-9]/u.test(source[end + 1] ?? "")) {
        end += 1
        while (end < length && /[0-9A-Za-z_]/u.test(source[end])) end += 1
      }
      tokens.push({ kind: "number", text: source.slice(index, end), line })
      index = end
      continue
    }
    tokens.push({ kind: "punct", text: character, line })
    index += 1
  }
  return tokens
}

const OPENERS = "([{"
const CLOSERS = ")]}"

export function isPunct(token: RustToken | undefined, text: string): boolean {
  return token !== undefined && token.kind === "punct" && token.text === text
}

export function isIdent(token: RustToken | undefined, text?: string): boolean {
  return token !== undefined && token.kind === "ident" && (text === undefined || token.text === text)
}

/** Index of the bracket that closes the one at `open`. */
export function matchingClose(tokens: readonly RustToken[], open: number): number {
  let depth = 0
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind !== "punct") continue
    if (OPENERS.includes(token.text)) depth += 1
    else if (CLOSERS.includes(token.text)) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  throw new Error(`Rust parser: the bracket opened at line ${tokens[open].line} never closes`)
}

/** Token index ranges `[from, to)` of the top-level comma-separated parts of `(from, to)`. */
export function splitTopLevel(tokens: readonly RustToken[], from: number, to: number): Array<readonly [number, number]> {
  const parts: Array<readonly [number, number]> = []
  let depth = 0
  let start = from
  for (let index = from; index < to; index += 1) {
    const token = tokens[index]
    if (token.kind !== "punct") continue
    if (OPENERS.includes(token.text)) depth += 1
    else if (CLOSERS.includes(token.text)) depth -= 1
    else if (token.text === "," && depth === 0) {
      parts.push([start, index])
      start = index + 1
    }
  }
  if (start < to) parts.push([start, to])
  return parts
}

/** Tokens as one comparable line: every string literal reads as STR. */
export function shape(tokens: readonly RustToken[]): string {
  return tokens
    .map((token) => (token.kind === "string" ? "STR" : token.kind === "ident" || token.kind === "punct" ? token.text : token.kind.toUpperCase()))
    .join(" ")
}
