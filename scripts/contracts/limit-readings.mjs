#!/usr/bin/env node
// Freeze how Rust counts every text and every limit it holds something to.
//   node scripts/contracts/limit-readings.mjs           compare with the frozen list
//   node scripts/contracts/limit-readings.mjs --write   record a reviewed change
//
// wire-facts.mjs freezes the value of a limit and the generated contracts its
// name and unit. Neither says that the reader counts that way: bytes in place
// of UTF-16, or a count doubled on its way, refuse a person's text with every
// name and number still in place. The list holds each comparison, each cut and
// each small counting function as written, so such a change is always read.
// --write takes added readings. It refuses one that is gone or written another
// way until the change names the limit: --write --changed=LIMIT_NAME,other
// It also refuses a unit that contradicts the limit's own name, always.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { cereTest, delimitatoriRust, sfarsitTest } from "../disciplina/structura-rust.mjs"
import { trackedSources } from "./inventory.mjs"
import { inTestModule, isRust, noteTestModules, rustTokens } from "./wire-facts.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const target = "contracts/limit-readings.json"
const word = token => /^\w/u.test(token ?? "")
const isCounter = token => /^(?:len|count|encode_utf16|len_utf16|len_utf8|\w*(?:utf16|scalars?|chars|bytes|units)\w*_(?:len|count|length)|\w*(?:len|count|length)_\w*(?:utf16|scalars?|chars|bytes|units)|(?:utf16|scalar|char|byte)s?_\w+)$/u.test(token ?? "")
const print = tokens => tokens.reduce((text, token, index) => text + (index && word(token) && word(tokens[index - 1]) ? " " : "") + token, "")

/** The tokens of production code, and the modules that exist for tests only. */
function production(text) {
  const code = rustTokens(text), { sfarsituri: ends } = delimitatoriRust(code), kept = [], testModules = []
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "#" && (code[i + 1] === "[" || code[i + 1] === "!")) {
      const inner = code[i + 1] === "!", start = i + (inner ? 3 : 2), end = ends.get(start - 1) ?? i
      if ((code[start] === "cfg" && cereTest(code, ends, start + 2)) || (code[start] === "test" && end === start + 1)) {
        if (inner) break
        i = sfarsitTest(code, ends, end + 1)
        const item = code.slice(end + 1, i + 1), module = item.indexOf("mod")
        if (module >= 0 && item[module + 2] === ";") {
          const path = item.slice(0, module).join("").match(/#\[path="([^"]+)\.rs"\]/u)
          testModules.push(path ? { path: path[1] } : { name: item[module + 1] })
        }
      } else i = end
      continue
    }
    kept.push(code[i])
  }
  return { code: kept, testModules }
}

const statement = new Set([";", "{", "}", ",", "return", "if", "while", "match", "let", "else", "in"])
function readings(code, numeric) {
  const isLimit = token => numeric.has(token)
  const { sfarsituri: ends, inceputuri: starts } = delimitatoriRust(code), found = []
  const logical = (i, step) => (code[i] === "&" || code[i] === "|") && code[i + step] === code[i]
  const arrow = i => code[i] === ">" && (code[i - 1] === "=" || code[i - 1] === "-")
  const left = at => {
    let i = at
    while (i > 0) {
      const token = code[i - 1]
      if (statement.has(token) && token !== "}" || token === "}" && !starts.has(i - 1) || ["(", "[", "|"].includes(token) || logical(i - 1, -1) || arrow(i - 1)) break
      if (token === "=" && !["=", "!", "<", ">"].includes(code[i - 2])) break
      if (token === "}") break
      i = [")", "]"].includes(token) ? starts.get(i - 1) ?? i - 1 : i - 1
    }
    return i
  }
  const right = at => {
    let i = at
    while (i < code.length) {
      const token = code[i]
      if (statement.has(token) || [")", "]", "|", "?"].includes(token) || logical(i, 1) || token === "=") break
      i = (["(", "["].includes(token) ? ends.get(i) ?? i : i) + 1
    }
    return i
  }
  const receiver = at => {
    let from = at
    while (from > 1 && [".", "::"].includes(code[from - 1])) {
      from -= 2
      while (from > 0 && [")", "]", "?"].includes(code[from])) from = (starts.get(from) ?? from) - 1
    }
    return Math.max(from, 0)
  }
  // `Vec<Value>` compares nothing.
  const generic = new Set()
  for (let i = 1; i < code.length; i++) if (code[i] === "<" && /^(?:[A-Z]\w*[a-z]\w*|::|impl|fn)$/u.test(code[i - 1]) || code[i] === "<" && code[i - 2] === "fn") {
    for (let j = i, depth = 0; j < code.length && !["{", "}", ";"].includes(code[j]); j++) {
      if (arrow(j)) continue
      if (code[j] === "<") depth++
      if (code[j] === ">") depth--
      if (code[j] === "<" || code[j] === ">") generic.add(j)
      if (!depth) break
    }
  }
  const counted = new Set()
  for (let i = 1; i < code.length; i++) {
    if ((code[i] !== "<" && code[i] !== ">") || generic.has(i) || arrow(i) || code[i - 1] === code[i] || code[i + 1] === code[i]) continue
    const from = left(i), after = i + (code[i + 1] === "=" ? 2 : 1), to = right(after), side = code.slice(from, i), other = code.slice(after, to)
    if (!side.length || !other.length || ![...side, ...other].some(token => isLimit(token) || isCounter(token))) continue
    found.push(print(code.slice(from, to)))
    for (const token of [side, other]) if (token.length === 1 && /^[a-z_]\w*$/u.test(token[0])) counted.add(token[0])
  }
  // A range up to a limit: `(1..=LIMIT).contains(&text.len())`.
  for (let i = 1; i < code.length; i++) {
    if (code[i] !== "." || code[i + 1] !== "." || code[i - 1] === ".") continue
    const from = left(i), to = right(i + (code[i + 2] === "=" ? 3 : 2)), inside = code[from - 1] === "(" && code[to] === ")"
    const row = inside ? code.slice(from - 1, right(to + 1)) : code.slice(from, to)
    if (row.some(token => isLimit(token) || isCounter(token))) found.push(print(row))
  }
  // Something is given to a function together with its limit: a cut, a check, a bound.
  for (let i = 1; i < code.length; i++) {
    if (code[i] !== "(" || !/^[a-z_]\w*$/u.test(code[i - 1])) continue
    const end = ends.get(i) ?? i
    let limit = false
    for (let j = i + 1; j < end; j++) {
      if (isLimit(code[j]) && ["(", ",", "::"].includes(code[j - 1]) && [")", ",", "+", "-", "*", "/"].includes(code[j + 1])) limit = true
      j = ends.get(j) ?? j
    }
    if (!limit) continue
    const from = receiver(i - 1)
    found.push(print(code.slice(from, end + 1)))
  }
  for (let i = 0; i < code.length; i++) {
    // Text counted in characters or UTF-16, wherever the count goes from there.
    if (code[i] === "count" && (code[i - 4] === "chars" || code[i - 4] === "encode_utf16")) found.push(print(code.slice(receiver(i), i + 3)))
    // The count behind a compared name.
    if (code[i] === "let" && counted.has(code[code[i + 1] === "mut" ? i + 2 : i + 1])) {
      let end = i
      while (end < code.length && code[end] !== ";") end = (ends.get(end) ?? end) + 1
      const row = code.slice(i, end)
      if (row.length < 60 && row.some(isCounter)) found.push(print(row))
    }
    // The small functions the comparisons count with.
    if (code[i] === "fn" && isCounter(code[i + 1])) {
      let body = i
      while (body < code.length && !["{", ";"].includes(code[body])) body = (ends.get(body) ?? body) + 1
      const row = code.slice(i, (ends.get(body) ?? body) + 1)
      if (row.length < 80) found.push(print(row))
    }
  }
  return found
}

// CHARS and BYTES are used loosely in names here; these two are not.
const units = [
  { name: /_UTF16(?:_|$)/u, counts: /encode_utf16|utf16/u, not: "UTF-16" },
  { name: /_SCALARS(?:_|$)/u, counts: /chars\(\)|scalars?/u, not: "characters" },
]
// JSON strings kept as UTF-16 units, where len() is already that count.
const utf16Strings = new Set(["cid.len()>wire::CHAT_UTF16", "value.len()>wire::CURSOR_UTF16"])
/** A comparison that counts in another unit than the one its limit is named for. */
export function wrongUnit(reading) {
  const sides = /^(.+?)[<>]=?(.+)$/u.exec(reading)
  if (!sides || utf16Strings.has(reading) || reading.startsWith("fn ") || reading.startsWith("let ")) return null
  for (const [count, limit] of [[sides[1], sides[2]], [sides[2], sides[1]]]) {
    const named = /^(?:\w+::)*([A-Z][A-Z0-9_]*)$/u.exec(limit)?.[1], unit = named && units.find(({ name }) => name.test(named))
    if (unit && /\blen\(\)|\bcount\(\)|encode_utf16/u.test(count) && !unit.counts.test(count)) return { reading, unit: unit.not }
  }
  return null
}

export function collect(sources) {
  const rows = new Map(), parsed = new Map(), testOnly = new Set(), numeric = new Set()
  for (const { file, text } of sources) if (isRust(file)) {
    const { code, testModules } = production(text)
    noteTestModules(testOnly, file, testModules)
    parsed.set(file, code)
    for (const [i, token] of code.entries()) if (token === "const" && code[i + 2] === ":" && /^[A-Z]/u.test(code[i + 1])) {
      const equals = code.indexOf("=", i), type = code.slice(i + 3, equals).at(-1)
      if (/^(?:[ui](?:8|16|32|64|128|size)|f32|f64|Duration)$/u.test(type)) numeric.add(code[i + 1])
    }
  }
  for (const [file, code] of parsed) {
    const found = readings(code, numeric)
    if (found.length) rows.set(file, found.sort())
  }
  return Object.fromEntries([...rows].filter(([file]) => !inTestModule(testOnly, file)).sort(([a], [b]) => a < b ? -1 : 1))
}

const totals = list => {
  const counts = new Map()
  for (const reading of Object.values(list).flat()) counts.set(reading, (counts.get(reading) ?? 0) + 1)
  return counts
}
/** Readings that are gone everywhere: moved to another file they are still there. */
export function gone(before, after) {
  const now = totals(after)
  return [...totals(before)].filter(([reading, count]) => (now.get(reading) ?? 0) < count).map(([reading]) => reading)
}
export function compare(before, after) {
  const changes = []
  for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = totals({ file: before[file] ?? [] }), now = totals({ file: after[file] ?? [] })
    for (const reading of new Set([...old.keys(), ...now.keys()])) {
      const change = (now.get(reading) ?? 0) - (old.get(reading) ?? 0)
      if (change) changes.push({ file, reading, change })
    }
  }
  return changes
}
export function unnamed(lost, names) {
  return lost.filter(reading => !(reading.match(/\w+/gu) ?? []).some(token => names.has(token)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const write = process.argv.includes("--write"), list = collect(trackedSources(root))
  let saved = {}
  try { saved = JSON.parse(readFileSync(resolve(root, target), "utf8")) } catch (error) { if (!write || error.code !== "ENOENT") throw error }
  const changes = compare(saved, list), names = new Set((process.argv.find(value => value.startsWith("--changed=")) ?? "").slice(10).split(",").filter(Boolean))
  const lost = unnamed(gone(saved, list), names), wrong = Object.entries(list).flatMap(([file, rows]) => rows.map(wrongUnit).filter(Boolean).map(row => ({ file, ...row })))
  for (const { file, reading, unit } of wrong) console.error(file + " | the limit is named in " + unit + ": " + reading)
  if (write) for (const reading of lost) console.error("No longer read this way, name the limit with --changed=: " + reading)
  else for (const { file, reading, change } of changes.slice(0, 40)) console.error(file + " | " + (change > 0 ? "+" : "") + change + " " + reading)
  const ok = !wrong.length && (write ? !lost.length : !changes.length)
  if (write && ok) writeFileSync(resolve(root, target), JSON.stringify(list, null, 1) + "\n")
  console.log(JSON.stringify({ ok, check: "limit-readings", files: Object.keys(list).length, readings: Object.values(list).flat().length, changes: changes.length, wrongUnit: wrong.length }))
  if (!ok) process.exitCode = 1
}
