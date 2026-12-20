/** Data-only TOML reader. It never evaluates configuration or starts a harness. */
export type TomlData = string | number | boolean | TomlData[] | TomlTable | TomlDate
export type TomlTable = { [key: string]: TomlData }
export class TomlDate { readonly raw: string; constructor(raw: string) { this.raw = raw } }
export type TomlImportDiagnostic = { keyPath: readonly string[]; line: number; reason: string }

export function readTomlData(input: string): { root: TomlTable; diagnostics: TomlImportDiagnostic[]; headerTables: Set<string> } {
  const text = input.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n")
  const root: TomlTable = Object.create(null)
  const diagnostics: TomlImportDiagnostic[] = []
  const headerTables = new Set<string>()
  const starts = [0]
  for (let n = 0; n < text.length; n++) if (text[n] === "\n") starts.push(n + 1)
  const lineAt = (pos: number) => { let lo = 0, hi = starts.length; while (lo + 1 < hi) { const mid = (lo + hi) >>> 1; if (starts[mid]! <= pos) lo = mid; else hi = mid } return lo + 1 }
  let i = 0
  let section: string[] = []
  const fail = (reason: string): never => { throw new Error(reason) }
  const skip = (lines: boolean) => {
    while (i < text.length) {
      if (text[i] === " " || text[i] === "\t" || (lines && text[i] === "\n")) { i++; continue }
      if (lines && text[i] === "#") { while (i < text.length && text[i] !== "\n") i++; continue }
      break
    }
  }
  const string = (key = false): string => {
    const quote = text[i]!
    const triple = !key && text.slice(i, i + 3) === quote.repeat(3)
    i += triple ? 3 : 1
    if (triple && text[i] === "\n") i++
    const parts: string[] = []
    while (i < text.length) {
      if (text[i] === quote) {
        let count = 1
        while (text[i + count] === quote) count++
        if (!triple) { i++; return parts.join("") }
        if (count >= 3) { if (count > 5) fail("invalid_string_quotes"); i += count; return parts.join("") + quote.repeat(count - 3) }
        parts.push(quote.repeat(count)); i += count; continue
      }
      const c = text[i++]!
      if (!triple && c === "\n") fail("newline_in_single_line_string")
      if ((c.charCodeAt(0) < 32 && c !== "\t" && !(triple && c === "\n")) || c === "\u007f") fail("invalid_string_control")
      if (quote === '"' && c === "\\") {
        if (triple && /[ \t\n]/u.test(text[i] ?? "")) {
          while (text[i] === " " || text[i] === "\t") i++
          if (text[i] !== "\n") fail("invalid_string_escape")
          while (/[ \t\n]/u.test(text[i] ?? "")) i++
          continue
        }
        const escape = text[i++]!
        const escapes: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\u001b", '"': '"', "\\": "\\" }
        if (Object.hasOwn(escapes, escape)) { parts.push(escapes[escape]!); continue }
        if (escape === "u" || escape === "U" || escape === "x") {
          const length = escape === "x" ? 2 : escape === "u" ? 4 : 8
          const hex = text.slice(i, i + length)
          if (!new RegExp(`^[0-9a-fA-F]{${length}}$`, "u").test(hex)) fail("invalid_unicode_escape")
          const cp = Number.parseInt(hex, 16)
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail("invalid_unicode_scalar")
          parts.push(String.fromCodePoint(cp)); i += length; continue
        }
        fail("invalid_string_escape")
      }
      parts.push(c)
    }
    return fail("unterminated_string")
  }
  const keys = (): string[] => {
    const result: string[] = []
    while (true) {
      skip(false)
      if (text[i] === '"' || text[i] === "'") result.push(string(true))
      else { const match = /^[A-Za-z0-9_-]+/u.exec(text.slice(i)); if (!match) fail("invalid_key"); result.push(match![0]); i += match![0].length }
      skip(false)
      if (text[i] !== ".") return result
      i++
    }
  }
  const tableAt = (table: TomlTable, path: readonly string[]): TomlTable => {
    let current = table
    for (const key of path) {
      if (!Object.hasOwn(current, key)) current[key] = Object.create(null) as TomlTable
      const value = current[key]
      if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof TomlDate) fail("key_table_conflict")
      current = value as TomlTable
    }
    return current
  }
  const assign = (table: TomlTable, path: readonly string[], value: TomlData) => {
    const parent = tableAt(table, path.slice(0, -1))
    const key = path.at(-1)!
    if (Object.hasOwn(parent, key)) fail("duplicate_key")
    parent[key] = value
  }
  const value = (): TomlData => {
    skip(true)
    if (text[i] === '"' || text[i] === "'") return string()
    if (text[i] === "[") {
      i++; const items: TomlData[] = []; skip(true)
      while (text[i] !== "]") {
        if (i >= text.length) fail("unterminated_array")
        items.push(value()); skip(true)
        if (text[i] === "]") break
        if (text[i] !== ",") fail("invalid_array_separator")
        i++; skip(true)
      }
      i++; return items
    }
    if (text[i] === "{") {
      i++; const table: TomlTable = Object.create(null); skip(true)
      while (text[i] !== "}") {
        if (i >= text.length) fail("unterminated_inline_table")
        const path = keys(); if (text[i++] !== "=") fail("missing_equals")
        assign(table, path, value()); skip(true)
        if (text[i] === "}") break
        if (text[i] !== ",") fail("invalid_inline_table_separator")
        i++; skip(true)
      }
      i++; return table
    }
    const date = /^\d{4}-\d\d-\d\d(?:[Tt ]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)?)?(?=$|[\s,#\]}])/u.exec(text.slice(i))?.[0]
    if (date) { i += date.length; return new TomlDate(date) }
    const token = /^[^\s,#\]}]+/u.exec(text.slice(i))?.[0] ?? ""
    if (!token) return fail("missing_value")
    i += token.length
    if (token === "true" || token === "false") return token === "true"
    if (/^[+-]?(?:inf|nan)$/u.test(token)) return token.endsWith("nan") ? Number.NaN : token.startsWith("-") ? -Infinity : Infinity
    if (/^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/u.test(token)) return Number(token.replaceAll("_", ""))
    if (/^0[xob][0-9a-fA-F](?:_?[0-9a-fA-F])*$/u.test(token)) { const n = Number(token.replaceAll("_", "")); if (!Number.isNaN(n)) return n }
    if (/^\d{4}-\d\d-\d\d(?:[Tt]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)?)?$/u.test(token)
      || /^\d\d:\d\d:\d\d(?:\.\d+)?$/u.test(token)) return new TomlDate(token)
    return fail("unsupported_or_invalid_value")
  }
  while (i < text.length) {
    skip(true); if (i >= text.length) break
    const start = i
    let path = section
    try {
      if (text[i] === "[") {
        i++
        if (text[i] === "[") { i++; path = keys(); fail("array_tables_not_supported") }
        path = keys(); if (text[i++] !== "]") fail("invalid_table_header")
        section = path; tableAt(root, section)
        for (let length = 1; length <= path.length; length++) headerTables.add(JSON.stringify(path.slice(0, length)))
      } else {
        path = [...section, ...keys()]
        if (text[i++] !== "=") fail("missing_equals")
        assign(root, path, value())
      }
      skip(false)
      if (text[i] === "#") while (i < text.length && text[i] !== "\n") i++
      if (i < text.length && text[i] !== "\n") fail("unexpected_trailing_value")
    } catch (error) {
      diagnostics.push({ keyPath: path, line: lineAt(start), reason: error instanceof Error ? error.message : "invalid_toml" })
      // Recover at the next statement/header, never inside a valid triple string.
      const recovery = text.indexOf("\n", start)
      i = recovery < 0 ? text.length : recovery + 1
    }
  }
  return { root, diagnostics, headerTables }
}
