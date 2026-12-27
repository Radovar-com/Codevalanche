import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"

const nativeSource = new URL("../../desktop/native/rust/codevalanche-redaction/src/lib.rs", import.meta.url)
const nativeTable = new URL("./shapes_generated.rs", nativeSource)
const streamSource = new URL("../../desktop/native/rust/codevalanche-agent-process/src/secret_stream.rs", import.meta.url)
const generator = fileURLToPath(new URL("../../scripts/astra130/generate-diagnostic-rules.mjs", import.meta.url))

test("native redaction and streaming use the generated credential shapes", () => {
  const native = readFileSync(nativeSource, "utf8")
  const stream = readFileSync(streamSource, "utf8")
  assert.match(native, /include!\("shapes_generated\.rs"\);/, "native redaction uses the derived table")
  assert.doesNotMatch(native, /pub const SHAPES\s*:/, "native redaction has no handwritten catalog")
  assert.match(stream, /codevalanche_redaction::STREAM_OVERRIDES\b/, "stream-specific shapes come from the catalog")
  assert.doesNotMatch(stream, /StreamShape\s*\{\s*prefix:\s*units\("/, "the stream has no handwritten shapes")
})

test("native vendor passes use generated patterns at their existing entry points", () => {
  const rust = new URL("../..", nativeSource)
  const browser = readFileSync(new URL("browser-cdp/src/policy.rs", rust), "utf8")
  const preview = readFileSync(new URL("codevalanche-workspace-preview/src/policy.rs", rust), "utf8")
  const agent = readFileSync(new URL("codevalanche-agent-process/src/redaction.rs", rust), "utf8")
  assert.match(browser, /once\(assignment\.as_str\(\)\)[\s\S]*?chain\(codevalanche_redaction::BROWSER_VENDOR_PATTERNS\.iter\(\)\.copied\(\)\)/u)
  assert.match(preview, /Regex::new\(codevalanche_redaction::PREVIEW_VENDOR_PATTERN\)/u)
  assert.match(agent, /static TOKENS:[\s\S]+?AGENT_VENDOR_PATTERNS\s*\.iter\(\)/u)
  assert.match(agent, /\.zip\(AGENT_OWNER_VENDOR_PREFIX_LENGTHS\)/u)
})

test("desktop log scans the generated fixed and grouped provider descriptors", () => {
  const logger = readFileSync(new URL("../../desktop/src-tauri/src/logging.rs", import.meta.url), "utf8")
  const scan = logger.match(/fn redact_provider_token\([\s\S]*?\n\}/u)?.[0]
  assert.ok(scan, "desktop log provider scan is missing")
  assert.match(scan, /codevalanche_redaction::DESKTOP_LOG_PREFIXES\b/u)
  assert.match(scan, /codevalanche_redaction::DESKTOP_LOG_SLACK\b/u)
  assert.doesNotMatch(scan, /b"/u, "provider prefix bytes come from the catalog")
  assert.doesNotMatch(logger, /const (?:PROVIDER_TOKEN_PREFIXES|SLACK_TOKEN_KINDS)\b/u)
})

test("the live terminal keeps no list of its own", () => {
  const terminal = readFileSync(new URL("../../desktop/src-tauri/src/commands/authorities/pty_redaction.rs", import.meta.url), "utf8")
  assert.match(terminal, /codevalanche_redaction::TERMINAL_SHAPES\b/u)
  assert.doesNotMatch(terminal, /"(?:sk-|ghp_|github_pat_|AIza|xox|xai-)/u, "vendor prefixes come from the catalog")
})

test("offline generation checks the native table alongside the diagnostic table", () => {
  assert.ok(existsSync(nativeTable), "generated native table is missing")
  const result = spawnSync(process.execPath, [generator, "--check"], { encoding: "utf8", windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})
