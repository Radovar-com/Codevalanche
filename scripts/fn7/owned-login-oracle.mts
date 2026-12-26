// L7c: the owned login child control and its per-source-home registry, for the
// native owner in desktop/native/rust/codevalanche-ai-connections/src/accounts/owned_login.rs.
//
// Runs Node's real createCodevalancheDesktopOwnedLoginControl and the real
// writer registry with fake children (an emitter with a kill() that either closes
// it or does not). Every case retains one writer under one environment, then asks
// the registry to stop or wait for the writers of another environment, and records
// whether that answered true and whether the writer was asked to end. That pins how
// the home a writer belongs to is derived from its environment.
//
//   node --experimental-strip-types scripts/fn7/owned-login-oracle.mts [--check]
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { EventEmitter } from "node:events"
import { fileURLToPath } from "node:url"

const { createCodevalancheDesktopOwnedLoginControl } = await import("../../lib/desktop/codevalancheDesktopOwnedLoginControl.ts")
const registry = await import("../../lib/desktop/codevalancheDesktopNativeLoginProcessOwnership.ts")
assert.equal(process.version, "v24.24.0")
assert.equal(process.platform, "linux")
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../tests/fixtures/fn7-l7c/owned-login-node.json")

type Env = Record<string, string>
type Spy = "obeys" | "ignores" | "closed"
type Case = { source: string; a: Env; b: Env; spy: Spy; op: "stop" | "wait" }
const cases: Case[] = []
const add = (source: string, a: Env, b: Env, spy: Spy = "obeys", op: "stop" | "wait" = "stop") => cases.push({ source, a, b, spy, op })

const CODEX = "codex-primary", CLAUDE = "claude-primary", KIMI = "kimi-primary"
// The same home spelled differently, and different homes.
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex" }, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex" })
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex" }, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex/" })
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex" }, { CODEX_HOME: "/h/codex" })
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex" }, { CODEX_HOME: "/h/./x/../codex" })
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex" }, { CODEX_HOME: "/h/other" })
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex", CODEX_HOME: "/h/other" }, { CODEX_HOME: "/h/other" })
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "/h/codex", CODEX_HOME: "/h/other" }, { CODEX_HOME: "/h/codex" })
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "  /h/codex  " }, { CODEX_HOME: "/h/codex" })
add(CODEX, { CODEVALANCHE_DESKTOP_CODEX_HOME: "   ", CODEX_HOME: "/h/codex" }, { CODEX_HOME: "/h/codex" })
add(CODEX, { CODEX_HOME: "/h/codex" }, { CODEX_HOME: "/H/codex" })
add(CODEX, { CODEX_HOME: "/h/codex" }, { CODEX_HOME: "/h//codex" })
add(CODEX, { CODEX_HOME: "rel/codex" }, { CODEX_HOME: "rel/codex" })
add(CODEX, { CODEX_HOME: "rel/codex" }, { CODEX_HOME: "rel/./codex/" })
add(CODEX, { CODEX_HOME: "rel/codex" }, { CODEX_HOME: "rel/other" })
// Default homes under HOME / USERPROFILE.
add(CODEX, { HOME: "/u" }, { CODEX_HOME: "/u/.codex" })
add(CODEX, { HOME: "/u" }, { HOME: "/u/" })
add(CODEX, { HOME: "/u" }, { HOME: "/v" })
add(CODEX, { HOME: "/u", USERPROFILE: "/w" }, { HOME: "/u" })
add(CODEX, { USERPROFILE: "/w" }, { CODEX_HOME: "/w/.codex" })
add(CODEX, { HOME: "  ", USERPROFILE: "/w" }, { CODEX_HOME: "/w/.codex" })
add(CLAUDE, { CLAUDE_CONFIG_DIR: "/h/claude" }, { CLAUDE_CONFIG_DIR: "/h/claude/" })
add(CLAUDE, { CLAUDE_CONFIG_DIR: "/h/claude" }, { CLAUDE_CONFIG_DIR: "/h/claude2" })
add(CLAUDE, { CLAUDE_CONFIG_DIR: "/h/claude" }, { CODEX_HOME: "/h/claude" })
add(CLAUDE, { HOME: "/u" }, { CLAUDE_CONFIG_DIR: "/u/.claude" })
add(CLAUDE, { HOME: "/u", USERPROFILE: "/w" }, { USERPROFILE: "/w" })
add(CLAUDE, { USERPROFILE: "/w" }, { CLAUDE_CONFIG_DIR: "/w/.claude" })
add(KIMI, { KIMI_CODE_HOME: "/h/kimi" }, { KIMI_CODE_HOME: "/h/kimi" })
add(KIMI, { KIMI_CODE_HOME: "/h/kimi" }, { KIMI_CODE_HOME: "/h/kimi2" })
add(KIMI, { HOME: "/u" }, { KIMI_CODE_HOME: "/u/.kimi-code" })
add(KIMI, { HOME: "/u" }, { CODEX_HOME: "/u/.kimi-code" })
// The same home asked about under another source is another key.
add(CLAUDE, { CLAUDE_CONFIG_DIR: "/h/x" }, { CLAUDE_CONFIG_DIR: "/h/x" }, "obeys", "wait")
// How a writer answers.
add(CODEX, { CODEX_HOME: "/h/s" }, { CODEX_HOME: "/h/s" }, "ignores")
add(CODEX, { CODEX_HOME: "/h/s" }, { CODEX_HOME: "/h/s" }, "closed")
add(CODEX, { CODEX_HOME: "/h/s" }, { CODEX_HOME: "/h/s" }, "closed", "wait")
add(CODEX, { CODEX_HOME: "/h/s" }, { CODEX_HOME: "/h/s" }, "obeys", "wait")
add(CODEX, { CODEX_HOME: "/h/s" }, { CODEX_HOME: "/h/s" }, "ignores", "wait")

const results: unknown[] = []
let n = 0
for (const c of cases) {
  // A distinct home per case so earlier writers that never closed cannot leak in.
  const tag = `/case${n++}`
  const scope = (env: Env): Env => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, /^(\s*)(\/|rel)/.test(v) && !k.startsWith("HOME") && k !== "USERPROFILE" ? v.replace(/^(\s*)(\/|rel)/, (_m, s, r) => `${s}${r}`) : v]))
  const prefix = (env: Env): Env => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.trim() === "" ? v : v.replace(/^(\s*)\//, `$1${tag}/`).replace(/^(\s*)rel\//, `$1rel${tag}/`)]))
  void scope
  const child = Object.assign(new EventEmitter(), { killed: false, kill(): boolean {
    this.killed = true
    if (c.spy === "obeys") queueMicrotask(() => this.emit("close", null))
    return true
  } })
  const control = createCodevalancheDesktopOwnedLoginControl(child as never, { timeoutMs: 50 })
  if (c.spy === "closed") child.emit("close", 0)
  registry.retainCodevalancheDesktopNativeLoginWriter(c.source as never, prefix(c.a), control)
  const target = prefix(c.b)
  const value = c.op === "stop" ? await registry.stopCodevalancheDesktopNativeLoginWriter(c.source as never, target) : await registry.waitCodevalancheDesktopNativeLoginWriter(c.source as never, target)
  results.push({ value, asked: child.killed })
}
// The control on its own.
const own: unknown[] = []
for (const code of [0, 3, null, 1.5, Number.NaN, "x"]) {
  const child = Object.assign(new EventEmitter(), { kill: () => true })
  const control = createCodevalancheDesktopOwnedLoginControl(child as never, { timeoutMs: 50 })
  child.emit("close", code)
  child.emit("close", 9)
  own.push((await control.closed).exitCode)
}

const text = JSON.stringify({ node: process.version, cases, results, exitCodes: own }, null, 1) + "\n"
if (process.argv.includes("--check")) {
  assert.equal(fs.readFileSync(OUT, "utf8"), text, "tests/fixtures/fn7-l7c/owned-login-node.json is stale; rerun without --check")
  console.log("owned-login oracle: fixture matches")
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, text)
  console.log(`owned-login oracle: ${cases.length} cases`)
}
