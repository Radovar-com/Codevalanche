#!/usr/bin/env node
// Freeze every name, code and limit that Rust writes and Studio spells.
//   node scripts/contracts/wire-facts.mjs           compare with the frozen list
//   node scripts/contracts/wire-facts.mjs --write   record a reviewed change
//
// Generated contracts cover the declared replies. Many replies are still built
// key by key in Rust, so nothing notices when one side changes alone. The list
// holds what each Rust file writes, limited to words that Studio also spells.
// --write refuses to drop a word that handwritten Studio code still reads: the
// screen is the frozen expectation, so refreshing the list cannot hide a break.
// A deliberate removal names the word: --write --removed=word,other_word
//
// The list proves names, codes and limits. It does not prove which route
// returns them, and it does not replace a declared reply type.
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import { cereTest, delimitatoriRust, sfarsitTest } from "../disciplina/structura-rust.mjs"
import { tokenuriRust } from "../disciplina/scrieri-directe.mjs"
import { trackedSources } from "./inventory.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const target = "contracts/wire-facts.json"
const testFile = /(?:^|[/_])(?:tests?|benches|examples|fixtures?|__tests__)\/|(?:^|[/._-])tests?\.\w+$|\.d\.\w+$/u
export const isRust = file => file.startsWith("desktop/") && file.endsWith(".rs") && !testFile.test(file)
const isStudio = file => /^(?:app|components|lib|desktop\/bridge)\//u.test(file) && !file.endsWith(".rs") && !testFile.test(file)
const isCode = word => /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/u.test(word)
// The spellings serde can give to a field or a variant through rename_all.
const parts = name => name.replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase().split("_").filter(Boolean)
const capital = part => part[0].toUpperCase() + part.slice(1)
const casings = {
  lowercase: name => name.toLowerCase(), UPPERCASE: name => name.toUpperCase(),
  PascalCase: name => parts(name).map(capital).join(""),
  camelCase: name => parts(name).map((part, index) => index ? capital(part) : part).join(""),
  snake_case: name => parts(name).join("_"), SCREAMING_SNAKE_CASE: name => parts(name).join("_").toUpperCase(),
  "kebab-case": name => parts(name).join("-"), "SCREAMING-KEBAB-CASE": name => parts(name).join("-").toUpperCase(),
}
const number = text => /^\d[\d_]*(?:\.\d+)?/u.exec(text)?.[0].replaceAll("_", "")
// The shared Rust reader gives a number digit by digit; "413" has to stay one fact.
export function rustTokens(text) {
  const joined = []
  let end = -1
  for (const { text: token, inceput: start } of tokenuriRust(text)) {
    const last = joined.at(-1)
    if (start === end && /^\d/u.test(last) && (/^\w/u.test(token) || (token === "." && !last.includes(".") && /\d/u.test(text[start + 1])))) joined[joined.length - 1] += token
    else joined.push(token)
    end = start + token.length
  }
  return joined
}
const digest = tokens => createHash("sha256").update(tokens.join(" ")).digest("hex").slice(0, 8)
const sentence = value => "text:" + digest([value])
const add = (counts, key, amount = 1) => counts.set(key, (counts.get(key) ?? 0) + amount)

// Words, whole string values and numbers in one Studio file, without comments.
function studioWords(text) {
  const words = new Set(), strings = []
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.JSX, text)
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    const token = scanner.getTokenText()
    if (kind === ts.SyntaxKind.StringLiteral) strings.push(scanner.getTokenValue())
    for (const [word] of token.matchAll(/[A-Za-z_$][\w$]*(?:-[\w$]+)*|\d[\d_]*(?:\.\d+)?/gu)) words.add(/^\d/u.test(word) ? number(word) : word)
  }
  for (const value of strings) words.add(/\s/u.test(value) ? sentence(value) : value)
  return { words, strings }
}

// Production facts in one Rust file. Test-only items never reach the wire.
function rustFacts(text) {
  const code = rustTokens(text), { sfarsituri: ends } = delimitatoriRust(code)
  const facts = { words: new Map(), numbers: new Map(), limits: new Map(), types: new Map(), testModules: [] }
  let serde = false, casing = name => name
  const wordsOf = token => {
    const value = token.replace(/^b?r?#*"/u, "").replace(/"#*$/u, "")
    if (!/\s|\\"/u.test(value)) return value ? [value] : []
    return [sentence(value), ...[...value.matchAll(/\\?"([\w$./:-]+)\\?"/gu)].map(match => match[1])]
  }
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "#" && (code[i + 1] === "[" || code[i + 1] === "!")) {
      const inner = code[i + 1] === "!", start = i + (inner ? 3 : 2), end = ends.get(start - 1) ?? i
      if ((code[start] === "cfg" && cereTest(code, ends, start + 2)) || (code[start] === "test" && end === start + 1)) {
        if (inner) return facts
        i = sfarsitTest(code, ends, end + 1)
        // `#[cfg(test)] mod probe;` makes the whole file probe.rs test-only.
        const item = code.slice(end + 1, i + 1), module = item.indexOf("mod")
        if (module >= 0 && item[module + 2] === ";") {
          const path = item.slice(0, module).join("").match(/#\[path="([^"]+)\.rs"\]/u)
          facts.testModules.push(path ? { path: path[1] } : { name: item[module + 1] })
        }
        continue
      }
      if (inner) continue
      const rename = code.indexOf("rename_all", start)
      if (rename > 0 && rename < end) casing = casings[code[rename + 2]?.slice(1, -1)] ?? casing
      if (code[start] === "derive") serde = code.slice(start, end).some(token => token === "Serialize" || token === "Deserialize")
    }
    if (serde && (code[i] === "struct" || code[i] === "enum")) {
      let body = i
      while (body < code.length && !["{", "(", ";"].includes(code[body])) body++
      const end = ends.get(body) ?? body
      facts.types.set(code[i + 1], digest(code.slice(i, end + 1)))
      for (let j = body + 1; j < end; j++) {
        if (code[j] === "#") { j = ends.get(j + 1) ?? j; continue }
        const field = code[j + 1] === ":" && /^[a-z_]\w*$/u.test(code[j])
        const variant = code[i] === "enum" && /^[A-Z]\w*$/u.test(code[j]) && ["{", "}", ",", "]"].includes(code[j - 1]) && ["{", "}", ",", "("].includes(code[j + 1])
        if (variant || (field && code[i] === "struct")) add(facts.words, casing(code[j]))
        // Fields inside a variant follow rename_all_fields or the variant itself.
        else if (field) for (const name of new Set([code[j], casings.camelCase(code[j])])) add(facts.words, name)
      }
    }
    if (["struct", "enum", "fn", "impl"].includes(code[i])) { serde = false; casing = name => name }
    if (code[i] === "const" && /^[A-Z]/u.test(code[i + 1] ?? "") && code[i + 2] === ":") {
      const equals = code.indexOf("=", i), end = code.indexOf(";", equals), value = code.slice(equals + 1, end)
      if (equals > 0 && value.some(token => /^\d/u.test(token))) {
        add(facts.limits, code[i + 1] + "=" + (value.length < 40 ? value.join("").replaceAll(/\s/gu, "") : "~" + digest(value)))
      }
    }
    if (/^b?r?#*"/u.test(code[i])) for (const word of wordsOf(code[i])) add(facts.words, word)
    else if (/^\d/u.test(code[i])) add(facts.numbers, number(code[i]))
  }
  return facts
}

// The files that only `#[cfg(test)] mod name;` brings in.
export function noteTestModules(testOnly, file, modules) {
  const folder = file.slice(0, file.lastIndexOf("/")), own = /\/(?:lib|main|mod)\.rs$/u.test(file) ? folder : file.slice(0, -3)
  for (const { name, path } of modules) testOnly.add(path ? folder + "/" + path : own + "/" + name)
}
export function inTestModule(testOnly, file) {
  for (let path = file.replace(/(?:\/mod)?\.rs$/u, ""); path.includes("/"); path = path.slice(0, path.lastIndexOf("/"))) if (testOnly.has(path)) return true
  return false
}

export function collect(sources) {
  const spelled = new Set(), handwritten = new Map(), strings = []
  for (const { file, text } of sources) if (isStudio(file)) {
    const found = studioWords(text), generated = file.startsWith("lib/generated/")
    for (const word of found.words) {
      spelled.add(word)
      if (!generated && !handwritten.has(word)) handwritten.set(word, file)
    }
    if (!generated) strings.push([file, found.strings])
  }
  const rust = {}, studio = {}, emitted = new Set(), parsed = new Map(), testOnly = new Set()
  for (const { file, text } of sources) if (isRust(file)) {
    const facts = rustFacts(text)
    parsed.set(file, facts)
    noteTestModules(testOnly, file, facts.testModules)
  }
  const isTestOnly = file => inTestModule(testOnly, file)
  const row = counts => [...counts].sort(([a], [b]) => a < b ? -1 : 1).map(([name, count]) => count === 1 ? name : name + "*" + count).join(" ")
  for (const [file, { words, numbers, limits, types }] of parsed) if (!isTestOnly(file)) {
    const facts = new Map()
    for (const [word, count] of words) if (spelled.has(word)) {
      facts.set(word, count)
      if (isCode(word)) emitted.add(word)
    }
    // Small numbers are mostly indexes. Named limits are kept at any size.
    for (const [value, count] of numbers) if (Number(value) >= 10 && spelled.has(value)) facts.set("#" + value, count)
    for (const [limit, count] of limits) facts.set(limit, count)
    for (const [name, shape] of types) facts.set("type:" + name + ":" + shape, 1)
    if (facts.size) rust[file] = row(facts)
  }
  for (const [file, values] of strings) {
    const counts = new Map()
    for (const value of values) if (emitted.has(value)) add(counts, value)
    if (counts.size) studio[file] = row(counts)
  }
  return { list: { rust, studio }, handwritten }
}

const read = row => new Map((row ?? "").split(" ").filter(Boolean).map(entry => {
  const [, name, count] = /^(.+?)(?:\*(\d+))?$/u.exec(entry)
  return [name, Number(count ?? 1)]
}))

// One line per file and fact, so a review sees exactly what moved.
export function compare(before, after) {
  const changes = []
  for (const side of ["rust", "studio"]) for (const file of new Set([...Object.keys(before[side]), ...Object.keys(after[side])])) {
    if (before[side][file] === after[side][file]) continue
    const old = read(before[side][file]), now = read(after[side][file])
    for (const name of new Set([...old.keys(), ...now.keys()])) {
      const change = (now.get(name) ?? 0) - (old.get(name) ?? 0)
      if (change) changes.push({ side, file, name, change })
    }
  }
  return changes
}

// What Rust stopped writing while handwritten Studio code still spells it.
export function broken(changes, handwritten) {
  const totals = new Map()
  for (const { side, name, change } of changes) if (side === "rust") add(totals, name, change)
  return [...totals].filter(([, change]) => change < 0).flatMap(([name]) => {
    // A bare number or a digest of a long table does not name its reader.
    if (/^(?:type:|#)|=~/u.test(name)) return []
    const words = name.includes("=") ? [...name.split("=")[1].matchAll(/\d[\d_]*/gu)].map(([value]) => number(value)).filter(value => Number(value) >= 10)
      : [name]
    const reader = words.find(word => handwritten.has(word))
    return reader ? [{ name, reader: handwritten.get(reader) }] : []
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { list, handwritten } = collect(trackedSources(root))
  const saved = JSON.parse(readFileSync(resolve(root, target), "utf8")), changes = compare(saved, list)
  const removed = new Set((process.argv.find(value => value.startsWith("--removed=")) ?? "").slice(10).split(","))
  const lost = broken(changes, handwritten).filter(({ name }) => !removed.has(name) && !removed.has(name.split("=")[0]))
  for (const { name, reader } of lost) console.error("Rust no longer writes " + name + ", still read in " + reader)
  if (process.argv.includes("--write")) {
    if (!lost.length) writeFileSync(resolve(root, target), JSON.stringify(list, null, 1) + "\n")
  } else for (const { file, name, change } of changes.slice(0, 40)) console.error(file + " | " + (change > 0 ? "+" : "") + change + " " + name)
  const ok = process.argv.includes("--write") ? !lost.length : !changes.length
  const files = Object.keys(list.rust).length, facts = Object.values(list.rust).reduce((sum, value) => sum + value.split(" ").length, 0)
  console.log(JSON.stringify({ ok, check: "wire-facts", files, facts, studioFiles: Object.keys(list.studio).length, changes: changes.length, stillRead: lost.length }))
  if (!ok) process.exitCode = 1
}
