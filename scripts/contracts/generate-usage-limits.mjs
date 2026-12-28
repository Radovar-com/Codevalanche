// Reads the names the native usage route writes and gives them to the screen as types.
// Values stay unverified on purpose: each reader keeps its own check, so an old or
// damaged reading is still shown as far as it can be read.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

export const usageLimitsOutput = "lib/generated/contracts/workspace-routes/usage-limits.ts"
const folder = "desktop/native/rust/codevalanche-ai-connections/src/usage/"

function need(value, label) {
  if (!value) throw Error("Usage limits contract: " + label)
  return value
}

/** The text between the bracket at `start` and its pair; strings are skipped whole. */
function enclosed(source, start) {
  let depth = 0
  for (const token of source.slice(start).matchAll(/"(?:\\.|[^"\\])*"|[{}()[\]]/gsu)) {
    if (token[0].startsWith('"')) continue
    depth += "{([".includes(token[0]) ? 1 : -1
    if (depth === 0) return source.slice(start + 1, start + token.index)
  }
  throw Error("Usage limits contract: unclosed bracket")
}

function functionBody(source, name) {
  const found = [...source.matchAll(new RegExp("\\bfn " + name + "\\b[^{;]*\\{", "gu"))]
  need(found.length === 1, "function " + name)
  return enclosed(source, found[0].index + found[0][0].length - 1)
}

/** The keys of the one `json!` object written right after `anchor`, in the writer's order. */
function writtenKeys(body, anchor, label) {
  const found = [...body.matchAll(new RegExp(anchor.source + "\\s*json!\\(\\s*\\{", "gu"))]
  need(found.length === 1, label)
  let content = enclosed(body, found[0].index + found[0][0].length - 1)
  const keys = []
  while (content.trim()) {
    const key = need(/^\s*"(\w[\w-]*)"\s*:/u.exec(content), label + " key")
    keys.push(key[1])
    content = content.slice(key[0].length)
    let depth = 0
    let end = content.length
    for (const token of content.matchAll(/"(?:\\.|[^"\\])*"|[{}()[\],]/gsu)) {
      if (token[0].startsWith('"')) continue
      if (token[0] === "," && depth === 0) { end = token.index + 1; break }
      if (token[0] !== ",") depth += "{([".includes(token[0]) ? 1 : -1
    }
    content = content.slice(end)
  }
  need(keys.length > 0 && new Set(keys).size === keys.length, label + " keys")
  return keys
}

const allNames = (body, expression, label) => {
  const names = [...body.matchAll(expression)].map(match => match[1])
  need(names.length > 0 && new Set(names).size === names.length, label)
  return names
}
const declare = (name, fields) => ["export type " + name + " = {",
  ...fields.map(([key, type]) => "  readonly " + (/^\w+$/u.test(key) ? key : JSON.stringify(key)) + ": " + type), "}"]
const unverified = keys => keys.map(key => [key, "unknown"])

export function renderUsageLimits(read) {
  const rust = name => stripRustComments(read(folder + name + ".rs"))
  const [route, store, windows, claude] = ["mod", "store", "windows", "claude_probe"].map(rust)
  const structKeys = (source, name) => {
    const body = need(new RegExp("pub struct " + name + " \\{([^}]*)\\}", "u").exec(source), name)[1]
    return allNames(body.replace(/#\[serde\(rename = "([\w-]+)"\)\]\s*pub \w+:/gu, "pub $1:"), /pub ([\w-]+):/gu, name)
      .map(key => key.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase()))
  }
  const reply = name => structKeys(rust("usage_reply"), name)

  const windowFields = writtenKeys(functionBody(store, "windows"), /let row=/u, "window")
  const reported = writtenKeys(functionBody(windows, "read_codex_windows"), /windows\.push\(/u, "Codex window")
  need([...windowFields].sort().join() === [...reported].sort().join(), "Codex and stored windows differ")

  const answer = functionBody(route, "handle")
  const hidden = allNames(answer, /object\.remove\("(\w+)"\)/gu, "fields kept from the screen")
  const entry = functionBody(store, "normalize_entry")
  const always = ["providerId", "updatedAt"]
  const row = new Map()
  for (const [constant, type] of [["STRING_FIELDS", "string"], ["NUMBER_FIELDS", "number"]]) {
    for (const key of readRustConstant(store, constant).value) {
      if (!hidden.includes(key)) row.set(key, always.includes(key) ? type : type + " | null")
    }
  }
  for (const key of allNames(entry, /row\.insert\(\s*"(\w+)"/gu, "row fields")) if (!row.has(key)) row.set(key, "unknown")
  for (const key of allNames(functionBody(store, "supplement_field"), /Some\("(\w+)"\)/gu, "row supplements")) row.set(key, "unknown")

  const localWindows = reply("CodexUsageCard")
  need(localWindows.every(key => row.has(key)), "local Codex windows have another name than the stored ones")
  const resets = writtenKeys(functionBody(route, "read_reset_credits"), /Some\(/u, "saved resets")
  const stamp = allNames(functionBody(route, "stored_credits"), /parsed\["(\w+)"\] =/gu, "saved reset fields")
  const consume = functionBody(route, "consume_reset_credit")

  return ["// Generated by scripts/contracts/generate-usage-limits.mjs. Do not edit.", "",
    "/** What a reader may ask of an answer it has not checked yet: the native names, any value. */",
    "export type UsageFields<T> = { readonly [K in keyof T]?: unknown }", "",
    "/** A reader's own type of an answer: every name in it must be one the engine writes. */",
    "export type UsagePart<T, P extends { [K in keyof P]: K extends keyof T ? unknown : never }> = P", "",
    ...declare("UsageWindow", unverified(windowFields)), "",
    ...declare("UsageRow", [...row]), "",
    ...declare("UsageCodexCredits", unverified(writtenKeys(functionBody(windows, "read_codex_credits"), /\}\);/u, "Codex credits"))), "",
    ...declare("UsageClaudeExtra", unverified(writtenKeys(functionBody(claude, "extra_usage"), /return Value::Null;\s*\}/u, "Claude credits"))), "",
    ...declare("UsageSavedReset", unverified(writtenKeys(functionBody(route, "reset_credit_row"), /Some\(/u, "saved reset"))), "",
    ...declare("UsageSavedResets", unverified([...new Set([...resets, ...stamp])])), "",
    ...declare("UsageDefaultSource", unverified(writtenKeys(functionBody(route, "bind_default_sources"), /\(\*provider\)\.to_owned\(\),/u, "default source"))), "",
    ...declare("UsageAnswer", unverified(reply("DesktopUsage"))), "",
    ...declare("UsageLocal", unverified(reply("LocalUsage"))), "",
    ...declare("UsageResetRequest", allNames(consume, /request\.body\["(\w+)"\]/gu, "reset request").map(key => [key, "string"])), ""].join("\n")
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
  const output = renderUsageLimits(read)
  if (process.argv.includes("--check")) need(read(usageLimitsOutput) === output, "stale " + usageLimitsOutput)
  else writeFileSync(new URL("../../" + usageLimitsOutput, import.meta.url), output)
}
