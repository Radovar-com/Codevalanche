#!/usr/bin/env node
// R300 GATE CENSUS — the dark-suite counter.
//
// A "dark" suite is a test file that exists on disk and that no verification lane runs.
// A "dark" crate is a cargo package that exists on disk and that no verification lane
// tests. Handoff law 8 exists because a suite matching no gate glob has not been
// running at all, and nothing in this repository could say so out loud. This
// script says so, and it fails closed, so it can itself be wired into a lane.
//
// Method — everything is derived, nothing is transcribed:
//   - test files come from a filesystem walk, never from a list in this file;
//   - cargo crates come from a Cargo.toml walk plus workspace-membership
//     resolution, never from a list in this file;
//   - gate globs come from the verification commands used by the runner;
//   - glob expansion uses fs.globSync, which in this Node runtime is the same
//     internal matcher node's own --test positional expansion uses. That claim
//     is printed in the header of every report, and --verify-globs PROVES it by
//     asking `node --test` itself to enumerate the same patterns and diffing the
//     two sets. Without --verify-globs the report says the claim is unverified
//     rather than pretending it was checked.
//
// Usage:
//   node scripts/r300-gate-census.mjs                  human report, exit 1 if anything is dark
//   node scripts/r300-gate-census.mjs --json           machine record, same exit code
//   node scripts/r300-gate-census.mjs --verify-globs   also prove the matcher against node --test
//   node scripts/r300-gate-census.mjs --lanes test,regression
//                                                      count only the sanctioned lanes as gates
//   node scripts/r300-gate-census.mjs --root <dir>     census a different checkout (read-only)
//   node scripts/r300-gate-census.mjs --show-covered   also list the covered files
//
// Exit codes:
//   0  nothing is dark
//   1  the dark set is non-empty (the gate condition)
//   2  the census could not be computed, or --verify-globs found a disagreement

import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  AUTHORITATIVE_PRODUCT_TEST_LANES,
  enumerateCodevalancheProductTests,
} from "./codevalanche-product-test-inventory.mjs"
import { VERIFICATION_ENTRY, readVerificationScripts } from "./testing/verification-suites.mjs"

const CENSUS_VERSION = "1.0.0"

const DOUBLE_QUOTE = String.fromCharCode(34)
const SINGLE_QUOTE = String.fromCharCode(39)

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2)

function flagValue(name, fallback = null) {
  const eq = argv.find((a) => a.startsWith(name + "="))
  if (eq) return eq.slice(name.length + 1)
  const idx = argv.indexOf(name)
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1]
  return fallback
}

const wantJson = argv.includes("--json")
const wantVerify = argv.includes("--verify-globs")
const showCovered = argv.includes("--show-covered")
const ignoreComplementRunners = argv.includes("--ignore-complement-runners")
const laneFilter = (() => {
  const raw = flagValue("--lanes")
  if (!raw) return null
  return raw.split(",").map((s) => s.trim()).filter(Boolean)
})()

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(flagValue("--root") ?? path.join(SCRIPT_DIR, ".."))

if (argv.includes("--help") || argv.includes("-h")) {
  const header = []
  for (const line of readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1)) {
    if (!line.startsWith("//")) break
    header.push(line.replace(/^\/\/ ?/, ""))
  }
  process.stdout.write(header.join("\n") + "\n")
  process.exit(0)
}

function fail(message) {
  process.stderr.write("r300-gate-census: " + message + "\n")
  process.exit(2)
}

// ---------------------------------------------------------------------------
// filesystem walk
// ---------------------------------------------------------------------------

// Directories no test runner is ever pointed at, plus every dot-directory —
// which is also how node's own glob behaves, since a leading dot is not matched
// by *. Nested checkouts are skipped by their own .git entry, so a worktree that
// happens to live inside the tree cannot double-count.
const SKIP_DIR_NAMES = new Set([
  "node_modules",
  "target",
  ".next",
  "out",
  "dist",
  "build",
  "coverage",
  ".git",
  // `scratchpad/` is gitignored (.gitignore) and is where every worker leaves
  // probes, fixtures and throwaway harnesses. It cannot contain product by
  // construction, and walking it makes this census report whatever the last
  // session happened to leave behind: a throwaway Cargo crate there is reported
  // as "a crate tested by no npm lane" and breaks the dark ratchet for everyone
  // who shares the checkout. Measured here — `scratchpad/task3-rust-harness`,
  // left by an earlier session, was the only thing standing between this gate
  // and green.
  "scratchpad",
])

const TEST_FILE_RE = /\.(test|spec)\.(mts|cts|ts|tsx|mjs|cjs|js|jsx)$/u

function isSkippedDir(name) {
  return name.startsWith(".") || SKIP_DIR_NAMES.has(name)
}

function hasGitEntry(dir) {
  try {
    statSync(path.join(dir, ".git"))
    return true
  } catch {
    return false
  }
}

function walk(dir, relative, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const rel = relative ? relative + "/" + entry.name : entry.name
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (isSkippedDir(entry.name)) continue
      if (hasGitEntry(abs)) continue
      walk(abs, rel, out)
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
}

const allFiles = []
walk(ROOT, "", allFiles)
const testFiles = enumerateCodevalancheProductTests(ROOT)
const cargoManifests = allFiles.filter((rel) => path.basename(rel) === "Cargo.toml").sort()

// ---------------------------------------------------------------------------
// verification commands -> gates
// ---------------------------------------------------------------------------

let npmScripts
let scripts
try {
  npmScripts = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts ?? {}
  scripts = readVerificationScripts(ROOT, npmScripts)
} catch (error) {
  fail("could not read verification commands for " + ROOT + ": " + error.message)
}

// Split a shell command into independently-executed segments. Quote-aware, so a
// && inside a quoted argument does not split the command.
function splitSegments(command) {
  const segments = []
  let current = ""
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === DOUBLE_QUOTE || ch === SINGLE_QUOTE) {
      quote = ch
      current += ch
      continue
    }
    const two = command.slice(i, i + 2)
    if (two === "&&" || two === "||") {
      segments.push(current)
      current = ""
      i += 1
      continue
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      segments.push(current)
      current = ""
      continue
    }
    current += ch
  }
  segments.push(current)
  return segments.map((s) => s.trim()).filter(Boolean)
}

function tokenize(segment) {
  const tokens = []
  let current = ""
  let quote = null
  let started = false
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === DOUBLE_QUOTE || ch === SINGLE_QUOTE) {
      quote = ch
      started = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (started || current) tokens.push(current)
      current = ""
      started = false
      continue
    }
    current += ch
    started = true
  }
  if (started || current) tokens.push(current)
  return tokens
}

// Node flags whose VALUE is a separate argv entry. A value consumed here is not
// a test pattern. Unknown --flags are treated as boolean, and every such flag is
// reported, so a future flag with a detached value becomes visible instead of
// silently swallowing the pattern that follows it.
const NODE_VALUE_FLAGS = new Set([
  "--import",
  "--require",
  "-r",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "-C",
  "--env-file",
  "--eval",
  "-e",
  "--print",
  "-p",
  "--input-type",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-shard",
  "--test-concurrency",
  "--test-timeout",
  "--max-old-space-size",
  "--stack-size",
  "--title",
])

const KNOWN_BOOLEAN_NODE_FLAGS = new Set([
  "--experimental-strip-types",
  "--experimental-transform-types",
  "--experimental-specifier-resolution",
  "--experimental-test-coverage",
  "--experimental-test-isolation",
  "--enable-source-maps",
  "--no-warnings",
  "--watch",
  "--test-force-exit",
  "--test-only",
  "--test-update-snapshots",
])

const PLAYWRIGHT_VALUE_FLAGS = new Set([
  "--config",
  "-c",
  "--project",
  "--workers",
  "--grep",
  "--grep-invert",
  "--output",
  "--reporter",
  "--shard",
  "--repeat-each",
  "--timeout",
  "--global-timeout",
  "--max-failures",
])

function isNodeExecutable(token) {
  return /(^|[\\/])node(\.exe)?$/u.test(token)
}

const unknownDetachedFlagRisk = new Set()

// Returns the positional arguments of a `node ... --test ...` command, or null
// when the command is not a test-runner invocation at all.
function nodeTestPatterns(tokens) {
  const patterns = []
  let sawTest = false
  let i = 1
  while (i < tokens.length) {
    const token = tokens[i]
    if (token === "--test" || token.startsWith("--test=")) {
      sawTest = true
      i += 1
      continue
    }
    if (token.startsWith("-")) {
      if (token.includes("=")) {
        i += 1
        continue
      }
      if (NODE_VALUE_FLAGS.has(token)) {
        i += 2
        continue
      }
      if (!KNOWN_BOOLEAN_NODE_FLAGS.has(token)) unknownDetachedFlagRisk.add(token)
      i += 1
      continue
    }
    patterns.push(token)
    i += 1
  }
  return sawTest ? patterns : null
}

// A Playwright command can select files both in its config and with positional
// arguments. Retaining those arguments prevents a single exact-path runner
// from laundering every E2E spec into the covered set.
function playwrightTestPatterns(tokens) {
  const testIndex = tokens.indexOf("test")
  if (testIndex < 0) return []
  const patterns = []
  for (let i = testIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.startsWith("-")) {
      if (!token.includes("=") && PLAYWRIGHT_VALUE_FLAGS.has(token)) i += 1
      continue
    }
    patterns.push(token)
  }
  return patterns
}

// Which other npm scripts does this command hand off to?
function npmRunTargets(tokens) {
  const targets = []
  const exe = path.basename(tokens[0] ?? "").replace(/\.(cmd|exe)$/u, "")
  if (!["npm", "pnpm", "yarn"].includes(exe)) return targets
  const rest = tokens.slice(1)
  if (rest[0] === "run" || rest[0] === "run-script") {
    if (rest[1]) targets.push(rest[1])
    if (rest[1] === VERIFICATION_ENTRY && rest[2] === "--" && rest[3] === "--suita" && rest[4]) {
      targets.push(rest[4])
    }
    return targets
  }
  if (rest[0] === "test") targets.push("test")
  return targets
}

const RUST_FLEET_ENTRY = "scripts/rust-fleet-gate.mjs"
const EXACT_PLAYWRIGHT_ENTRY = "scripts/run-playwright-exact.mjs"
const NODE_COMPLEMENT_ENTRY = "scripts/test-uncovered.mjs"
const PLAYWRIGHT_COMPLEMENT_ENTRY = "scripts/test-uncovered-playwright.mjs"

function analyzeCommand(scriptName, command) {
  const runners = []
  const edges = []
  let cwd = "."
  for (const segment of splitSegments(command)) {
    const tokens = tokenize(segment)
    if (tokens.length === 0) continue
    const exe = path.basename(tokens[0]).replace(/\.(cmd|exe)$/u, "")
    if (exe === "cd" && tokens[1]) {
      cwd = path.posix.normalize(path.posix.join(cwd, tokens[1].replace(/\\/gu, "/")))
      continue
    }
    for (const target of npmRunTargets(tokens)) edges.push(target)

    const nodeTokens = isNodeExecutable(tokens[0])
      ? tokens
      : exe === "npx" && isNodeExecutable(tokens[1] ?? "")
        ? tokens.slice(1)
        : null
    if (nodeTokens) {
      const patterns = nodeTestPatterns(nodeTokens)
      if (patterns) {
        runners.push({
          kind: patterns.length > 0 ? "node-test" : "node-test-default-discovery",
          script: scriptName,
          cwd,
          patterns,
        })
      }
      const entry = nodeTokens.slice(1).find((t) => !t.startsWith("-"))
      if (entry === 'scripts/testing/run-batches.mjs') edges.push(...nodeTokens.slice(nodeTokens.indexOf(entry) + 1))
      if (entry && entry.replace(/\\/gu, "/").endsWith(RUST_FLEET_ENTRY)) {
        runners.push({ kind: "rust-fleet", script: scriptName, cwd, entry })
      }
      if (entry && entry.replace(/\\/gu, "/").endsWith(EXACT_PLAYWRIGHT_ENTRY)) {
        const configIdx = nodeTokens.indexOf("--config")
        const specIdx = nodeTokens.indexOf("--spec")
        runners.push({
          kind: "playwright",
          script: scriptName,
          cwd,
          config: configIdx >= 0 ? nodeTokens[configIdx + 1] : null,
          patterns: specIdx >= 0 ? [nodeTokens[specIdx + 1]] : [],
        })
      }
      if (!ignoreComplementRunners && entry && entry.replace(/\\/gu, "/").endsWith(NODE_COMPLEMENT_ENTRY)) {
        runners.push({ kind: "node-complement", script: scriptName, cwd, entry })
      }
      if (!ignoreComplementRunners && entry && entry.replace(/\\/gu, "/").endsWith(PLAYWRIGHT_COMPLEMENT_ENTRY)) {
        runners.push({ kind: "playwright-complement", script: scriptName, cwd, entry })
      }
    }
    if (exe === "cargo" || (exe === "npx" && tokens[1] === "cargo")) {
      const cargoTokens = exe === "cargo" ? tokens : tokens.slice(1)
      if (cargoTokens.slice(1).includes("test")) {
        const manifestIdx = cargoTokens.indexOf("--manifest-path")
        const manifest = manifestIdx >= 0 ? cargoTokens[manifestIdx + 1] : null
        const dir = manifest ? path.posix.dirname(manifest.replace(/\\/gu, "/")) : cwd
        const packages = []
        cargoTokens.forEach((token, idx) => {
          if (token === "-p" || token === "--package") packages.push(cargoTokens[idx + 1])
        })
        runners.push({
          kind: "cargo-test",
          script: scriptName,
          cwd: path.posix.normalize(dir),
          workspaceWide: cargoTokens.includes("--workspace") || cargoTokens.includes("--all"),
          packages,
        })
      }
    }
    if (exe === "playwright" || (exe === "npx" && tokens[1] === "playwright")) {
      const pwTokens = exe === "playwright" ? tokens : tokens.slice(1)
      if (pwTokens.includes("test")) {
        const configIdx = pwTokens.findIndex((t) => t === "--config" || t === "-c")
        const inline = pwTokens.find((t) => t.startsWith("--config="))
        runners.push({
          kind: "playwright",
          script: scriptName,
          cwd,
          config: configIdx >= 0 ? pwTokens[configIdx + 1] : inline ? inline.slice("--config=".length) : null,
          patterns: playwrightTestPatterns(pwTokens),
        })
      }
    }
  }
  return { runners, edges }
}

const batchOwnersPath = path.join(ROOT, 'scripts/testing/lane-batches.json')
const batchOwners = existsSync(batchOwnersPath) ? JSON.parse(readFileSync(batchOwnersPath, 'utf8')) : {}
const scriptAnalysis = new Map()
for (const [name, command] of Object.entries(scripts)) {
  if (typeof command !== "string") continue
  scriptAnalysis.set(name, analyzeCommand(batchOwners[name] ?? name, command))
}

// Release-only complement runners count only when the `regression`
// graph actually reaches them. Merely declaring a script (or invoking it from
// the fast `test` lane) is not release evidence.
const releaseReachableScripts = new Set()
const releaseGraphErrors = []
const releaseGraphErrorKeys = new Set()
if (scriptAnalysis.has("regression")) {
  const visiting = new Set()
  const visited = new Set()
  const visitReleaseScript = (name, stack) => {
    if (visited.has(name)) return
    visiting.add(name)
    releaseReachableScripts.add(name)
    for (const target of scriptAnalysis.get(name).edges) {
      if (!scriptAnalysis.has(target)) {
        const key = `missing:${name}:${target}`
        if (!releaseGraphErrorKeys.has(key)) {
          releaseGraphErrorKeys.add(key)
          releaseGraphErrors.push({ kind: "missing-script", script: target, from: name })
        }
        continue
      }
      if (visiting.has(target)) {
        const cycleStart = stack.indexOf(target)
        const cyclePath = [...stack.slice(cycleStart < 0 ? 0 : cycleStart), target]
        const key = `cycle:${cyclePath.join("->")}`
        if (!releaseGraphErrorKeys.has(key)) {
          releaseGraphErrorKeys.add(key)
          releaseGraphErrors.push({ kind: "cycle", path: cyclePath })
        }
        continue
      }
      visitReleaseScript(target, [...stack, target])
    }
    visiting.delete(name)
    visited.add(name)
  }
  visitReleaseScript("regression", ["regression"])
}

// Lane selection. By default every script counts as a gate, which is the most
// generous reading available: a file is dark when no verification lane runs it.
// --lanes narrows to the sanctioned lanes plus whatever they call.
const laneRoots = laneFilter ?? [...scriptAnalysis.keys()]
const missingLanes = laneRoots.filter((name) => !scriptAnalysis.has(name))
const reachableScripts = new Set()
{
  const queue = laneRoots.filter((name) => scriptAnalysis.has(name))
  while (queue.length > 0) {
    const name = queue.shift()
    if (reachableScripts.has(name)) continue
    reachableScripts.add(name)
    for (const edge of scriptAnalysis.get(name).edges) {
      if (scriptAnalysis.has(edge) && !reachableScripts.has(edge)) queue.push(edge)
    }
  }
}

const activeRunners = []
for (const name of reachableScripts) {
  for (const runner of scriptAnalysis.get(name).runners) {
    if (
      runner.kind === "node-complement" || runner.kind === "playwright-complement"
    ) {
      if (releaseGraphErrors.length > 0 || !releaseReachableScripts.has(name)) continue
    }
    activeRunners.push(runner)
  }
}

// ---------------------------------------------------------------------------
// glob expansion
// ---------------------------------------------------------------------------

function toPosix(value) {
  return value.split(path.sep).join("/")
}

function excludeWalkedDirs(entry) {
  const name = typeof entry === "string" ? path.basename(entry) : (entry && entry.name) || ""
  return isSkippedDir(name)
}

const coverage = new Map() // relative posix path -> [script names]
const globErrors = []

function expandPattern(cwdAbs, pattern) {
  return globSync(pattern, { cwd: cwdAbs, exclude: excludeWalkedDirs }).map((match) =>
    toPosix(path.relative(ROOT, path.resolve(cwdAbs, match))),
  )
}

for (const runner of activeRunners) {
  if (runner.kind !== "node-test") continue
  const cwdAbs = path.resolve(ROOT, runner.cwd)
  for (const pattern of runner.patterns) {
    let matches
    try {
      matches = expandPattern(cwdAbs, pattern)
    } catch (error) {
      globErrors.push({ script: runner.script, pattern, error: error.message })
      continue
    }
    for (const rel of matches) {
      if (!TEST_FILE_RE.test(path.basename(rel))) continue
      const list = coverage.get(rel) ?? []
      if (!list.includes(runner.script)) list.push(runner.script)
      coverage.set(rel, list)
    }
  }
}

// Playwright: a spec is only covered when a lane invokes Playwright and
// both its config and positional path selection admit that exact file.
const playwrightRunners = activeRunners.filter((runner) => runner.kind === "playwright")
let playwrightNote = "no verification lane invokes playwright — every playwright spec on disk is dark by construction"
if (playwrightRunners.length > 0) {
  playwrightNote =
    "playwright invoked by " +
    playwrightRunners.map((runner) => runner.script).join(", ") +
    "; per-file matching uses config testMatch plus explicit command paths and is best-effort"
  for (const runner of playwrightRunners) {
    const configPath = path.resolve(ROOT, runner.cwd, runner.config ?? "playwright.config.ts")
    let testDir = "tests/e2e"
    let testMatch = null
    try {
      const source = readFileSync(configPath, "utf8")
      const matched = /testDir\s*:\s*["'`]([^"'`]+)["'`]/u.exec(source)
      if (matched) testDir = matched[1].replace(/^\.\//u, "")
      const configuredMatch = /testMatch\s*:\s*\/([^/]+)\/[a-z]*/u.exec(source)
      if (configuredMatch) testMatch = new RegExp(configuredMatch[1])
    } catch {
      // An unreadable config cannot honestly cover a spec.
      continue
    }
    const cwdAbs = path.resolve(ROOT, runner.cwd)
    const selected = new Set(
      (runner.patterns.length === 0
        ? testFiles.filter((rel) => rel.startsWith(toPosix(testDir) + "/"))
        : runner.patterns.flatMap((pattern) => expandPattern(cwdAbs, pattern)))
        .map(toPosix),
    )
    for (const rel of testFiles) {
      if (!rel.startsWith(toPosix(testDir) + "/")) continue
      if (!/\.spec\.[cm]?[jt]sx?$/u.test(rel)) continue
      if (!selected.has(rel)) continue
      if (testMatch && !testMatch.test(path.basename(rel))) continue
      const list = coverage.get(rel) ?? []
      if (!list.includes(runner.script)) list.push(runner.script)
      coverage.set(rel, list)
    }
  }
}

const complementErrors = []
let authoritativeComplement = null
function listAuthoritativeComplement() {
  if (authoritativeComplement) return authoritativeComplement
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      "--root",
      ROOT,
      "--json",
      "--ignore-complement-runners",
      "--lanes",
      AUTHORITATIVE_PRODUCT_TEST_LANES.join(","),
    ],
    { cwd: ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
  )
  try {
    const parsed = JSON.parse(result.stdout)
    if ((result.status === 0 || result.status === 1) && Array.isArray(parsed.darkTestFiles)) {
      authoritativeComplement = parsed.darkTestFiles
      return authoritativeComplement
    }
  } catch {
    // Reported by the caller as a complement error.
  }
  return null
}

function applyComplementRunner(runner, predicate) {
  const complement = listAuthoritativeComplement()
  const expected = complement === null ? null : complement.filter(predicate)
  const result = spawnSync(
    process.execPath,
    [path.resolve(ROOT, runner.cwd, runner.entry), "--plan", "--json"],
    { cwd: ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
  )
  let claimed = null
  let executed = null
  try {
    const parsed = JSON.parse(result.stdout)
    if (result.status === 0 && Array.isArray(parsed.files) && Array.isArray(parsed.executedFiles)) {
      claimed = parsed.files
      executed = parsed.executedFiles
    }
  } catch {
    // Reported below as a complement error.
  }
  if (
    claimed === null
    || expected === null
    || JSON.stringify(claimed) !== JSON.stringify(expected)
    || JSON.stringify(executed) !== JSON.stringify(expected)
  ) {
    complementErrors.push({
      script: runner.script,
      expected,
      claimed,
      executed,
      status: result.status,
      stderr: String(result.stderr ?? "").slice(0, 2000),
    })
    return
  }
  for (const rel of claimed) {
    const list = coverage.get(rel) ?? []
    if (!list.includes(runner.script)) list.push(runner.script)
    coverage.set(rel, list)
  }
}

for (const runner of activeRunners.filter((entry) => entry.kind === "node-complement")) {
  applyComplementRunner(runner, (rel) => /\.test\.[cm]?[jt]sx?$/u.test(rel))
}
for (const runner of activeRunners.filter((entry) => entry.kind === "playwright-complement")) {
  applyComplementRunner(runner, (rel) => /^tests\/e2e\/.*\.spec\.[cm]?[jt]sx?$/u.test(rel))
}

const darkTestFiles = testFiles.filter((rel) => !coverage.has(rel))
const coveredTestFiles = testFiles.filter((rel) => coverage.has(rel))

// ---------------------------------------------------------------------------
// cargo workspaces and crates
// ---------------------------------------------------------------------------

// Minimal manifest reading: only the three facts membership resolution needs.
function readManifest(rel) {
  const text = readFileSync(path.join(ROOT, rel), "utf8")
  let section = ""
  let packageName = null
  let isWorkspace = false
  const arrays = new Map()
  let pendingArray = null
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.replace(/#.*$/u, "").trim()
    if (pendingArray) {
      for (const item of line.matchAll(/["']([^"']+)["']/gu)) arrays.get(pendingArray).push(item[1])
      if (line.includes("]")) pendingArray = null
      continue
    }
    if (/^\[[^\]]+\]$/u.test(line)) {
      section = line.slice(1, -1).trim()
      if (section === "workspace") isWorkspace = true
      continue
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/u.exec(line)
    if (!kv) continue
    const key = kv[1]
    const value = kv[2]
    if (section === "package" && key === "name") {
      const matched = /["']([^"']+)["']/u.exec(value)
      if (matched) packageName = matched[1]
    }
    if (section === "workspace" && (key === "members" || key === "exclude" || key === "default-members")) {
      const bucket = []
      arrays.set(key, bucket)
      for (const item of value.matchAll(/["']([^"']+)["']/gu)) bucket.push(item[1])
      if (!value.includes("]")) pendingArray = key
    }
  }
  return {
    rel,
    dir: path.posix.dirname(toPosix(rel)),
    packageName,
    isWorkspace,
    members: arrays.get("members") ?? [],
    exclude: arrays.get("exclude") ?? [],
  }
}

const manifests = cargoManifests.map(readManifest)
const workspaceRoots = manifests.filter((manifest) => manifest.isWorkspace)
const packageManifests = manifests.filter((manifest) => manifest.packageName)

function patternToRegExp(full) {
  const source = full
    .split("/")
    .map((segment) =>
      segment
        .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
        .replace(/\*\*/gu, "\u0001")
        .replace(/\*/gu, "[^/]*")
        .replaceAll("\u0001", ".*"),
    )
    .join("/")
  return new RegExp("^" + source + "$", "u")
}

function listMatches(rootDir, patterns, candidateDir) {
  for (const pattern of patterns) {
    const full = path.posix.normalize(path.posix.join(rootDir, pattern))
    if (full === candidateDir) return true
    if (candidateDir.startsWith(full + "/")) return true
    if (pattern.includes("*") && patternToRegExp(full).test(candidateDir)) return true
  }
  return false
}

const crateOwners = new Map()
for (const manifest of packageManifests) {
  let owner = null
  let excludedBy = null
  const enclosing = workspaceRoots
    // A workspace also owns members that live outside its folder, named by a `../` path (the desktop domain crates
    // joined the native workspace that way on 1 Dec 2026).
    .filter((ws) => manifest.dir === ws.dir || manifest.dir.startsWith(ws.dir + "/") || listMatches(ws.dir, ws.members, manifest.dir))
    .sort((a, b) => b.dir.length - a.dir.length)
  for (const ws of enclosing) {
    if (ws.dir === manifest.dir && manifest.isWorkspace) {
      owner = ws
      break
    }
    if (listMatches(ws.dir, ws.exclude, manifest.dir)) {
      excludedBy = ws.dir
      continue
    }
    if (listMatches(ws.dir, ws.members, manifest.dir)) {
      owner = ws
      break
    }
  }
  crateOwners.set(manifest.dir, {
    workspace: owner ? owner.dir : null,
    excludedBy,
    name: manifest.packageName,
    selfRoot: manifest.isWorkspace,
  })
}

const cargoRunners = activeRunners.filter((runner) => runner.kind === "cargo-test")
const fleetRunners = activeRunners.filter((runner) => runner.kind === "rust-fleet")

// scripts/rust-fleet-gate.mjs discovers workspaces at runtime and plans one
// `cargo test --workspace` per workspace. Rather than take that on faith, ask
// its own projection for the plan and compare it against the walk above. A
// disagreement is a stale completeness pin, which is exactly how a crate goes
// dark inside a gate that claims to be comprehensive.
let fleetPlan = null
let fleetPlanError = null
if (fleetRunners.length > 0) {
  try {
    const harnessPath = path.join(ROOT, "tests", "helpers", "rustSatelliteHarness.mts")
    const harness = await import(pathToFileURL(harnessPath).href)
    const fleet = harness.discoverRustFleet()
    const satellites = harness.listRustSatellites()
    const plan = harness.planRustFleetExecution(fleet, satellites)
    fleetPlan = {
      packages: (plan.packages ?? [])
        .map((entry) => (typeof entry === "string" ? entry : entry.name))
        .filter(Boolean),
      workspaces: (plan.workspaces ?? []).map((entry) => ({
        dir: toPosix(entry.workspaceDir ?? entry.dir ?? ""),
        tested: (entry.testPasses ?? []).length > 0,
        packages: entry.packages ?? [],
      })),
    }
  } catch (error) {
    fleetPlanError = error.message
  }
}

// The fleet gate's coverage is taken from its own plan when the plan can be
// obtained; only when it cannot is the gate credited with "every workspace",
// and then the report says the credit was assumed.
const fleetTestedWorkspaces = fleetPlan
  ? new Set(fleetPlan.workspaces.filter((entry) => entry.tested).map((entry) => entry.dir))
  : null
const fleetPlannedPackages = fleetPlan ? new Set(fleetPlan.packages) : null

function workspaceCoveredBy(workspaceDir, crateName) {
  const by = []
  for (const runner of cargoRunners) {
    const dir = path.posix.normalize(runner.cwd === "." ? "" : runner.cwd)
    if (crateName && !runner.workspaceWide && runner.packages.length > 0
      && !runner.packages.includes(crateName)) continue
    if (dir === workspaceDir) by.push(runner.script + " (cargo test in " + runner.cwd + ")")
  }
  for (const runner of fleetRunners) {
    if (!fleetTestedWorkspaces) {
      by.push(runner.script + " (rust fleet gate; plan unavailable, coverage ASSUMED)")
      continue
    }
    if (!fleetTestedWorkspaces.has(workspaceDir)) continue
    if (crateName && fleetPlannedPackages && !fleetPlannedPackages.has(crateName)) continue
    by.push(runner.script + " (rust fleet gate, per its own plan)")
  }
  return by
}

// A crate under a fixtures directory exists to be graded, not to ship. It is
// reported separately instead of counted dark, the same way a test fixture file
// is not a test suite.
function isFixturePath(dir) {
  return dir.split("/").includes("fixtures")
}

const crates = [...crateOwners.entries()]
  .map(([dir, info]) => {
    const coveredBy = info.workspace ? workspaceCoveredBy(info.workspace, info.name) : []
    return {
      name: info.name,
      dir,
      workspace: info.workspace,
      excludedByWorkspace: info.excludedBy,
      fixture: isFixturePath(dir),
      coveredBy,
      dark: coveredBy.length === 0,
    }
  })
  .sort((a, b) => a.dir.localeCompare(b.dir))

const darkCrates = crates.filter((crate) => crate.dark && !crate.excludedByWorkspace && !crate.fixture)
const excludedCrates = crates.filter((crate) => crate.excludedByWorkspace || crate.fixture)

// ---------------------------------------------------------------------------
// CI cross-check: npm scripts named by workflows that no longer exist
// ---------------------------------------------------------------------------

const workflowGaps = []
const workflowOnlyCoverage = new Map() // relative posix path -> [workflow files]
{
  const workflowDir = path.join(ROOT, ".github", "workflows")
  let files = []
  try {
    files = readdirSync(workflowDir).filter((name) => /\.ya?ml$/u.test(name))
  } catch {
    files = []
  }
  for (const file of files.sort()) {
    const raw = readFileSync(path.join(workflowDir, file), "utf8")
    // Rejoin shell continuations (PowerShell backtick, POSIX backslash) so a
    // multi-line `node --test a b c` invocation is read as one command.
    const text = raw.replace(/[`\\]\r?\n\s*/gu, " ")
    const referenced = new Set()
    const referencedSuites = new Set()
    for (const matched of text.matchAll(/(?:^|[\s;&|(])(?:npm|pnpm|yarn)\s+run\s+([A-Za-z0-9:_.-]+)(?:[ \t]+--[ \t]+--suita[ \t]+([A-Za-z0-9:_.-]+))?/gu)) {
      referenced.add(matched[1])
      if (matched[1] === VERIFICATION_ENTRY && matched[2]) referencedSuites.add(matched[2])
    }
    for (const name of [...referenced].sort()) {
      if (!Object.hasOwn(npmScripts, name)) workflowGaps.push({ workflow: ".github/workflows/" + file, script: name })
    }
    for (const name of [...referencedSuites].sort()) {
      if (!Object.hasOwn(scripts, name)) workflowGaps.push({ workflow: ".github/workflows/" + file, script: name })
    }
    // A workflow can also call the test runner directly, bypassing package.json.
    // Those files are still dark with respect to the lanes, but saying they are
    // run by nothing at all would be false, so they are reported separately.
    for (const line of text.split(/\r?\n/u)) {
      if (!/(^|\s)node\s/u.test(line) || !/--test(\s|=|$)/u.test(line)) continue
      const idx = line.search(/(^|\s)(&\s+)?node\s/u)
      const tokens = tokenize(line.slice(idx).replace(/^\s*&\s*/u, "").trim())
      if (tokens.length === 0 || !isNodeExecutable(tokens[0])) continue
      const patterns = nodeTestPatterns(tokens)
      if (!patterns) continue
      for (const pattern of patterns) {
        let matches = []
        try {
          matches = expandPattern(ROOT, pattern)
        } catch {
          matches = []
        }
        for (const rel of matches) {
          if (!TEST_FILE_RE.test(path.basename(rel))) continue
          const list = workflowOnlyCoverage.get(rel) ?? []
          const name = ".github/workflows/" + file
          if (!list.includes(name)) list.push(name)
          workflowOnlyCoverage.set(rel, list)
        }
      }
    }
  }
}

const darkButNamedByWorkflow = darkTestFiles
  .filter((rel) => workflowOnlyCoverage.has(rel))
  .map((rel) => ({ file: rel, workflows: workflowOnlyCoverage.get(rel) }))

// ---------------------------------------------------------------------------
// glob semantics verification (opt-in; proves the matcher against node --test)
// ---------------------------------------------------------------------------

let verification = {
  performed: false,
  agreed: null,
  patterns: 0,
  disagreements: [],
  note:
    "NOT VERIFIED IN THIS RUN. fs.globSync and node --test positional expansion use the same internal glob in this runtime, but that is asserted here, not proven. Re-run with --verify-globs to prove it.",
}

if (wantVerify) {
  const temp = mkdtempSync(path.join(os.tmpdir(), "r300-gate-census-"))
  try {
    // The enumeration oracle: run node's own test runner over the pattern with a
    // reporter that records every file node selected, and an --import that exits
    // before any suite executes. What comes back is node's file selection, with
    // none of the test bodies run.
    const abortPath = path.join(temp, "abort-load.mjs")
    const reporterPath = path.join(temp, "list-files.mjs")
    writeFileSync(abortPath, "process.exit(0)\n", "utf8")
    writeFileSync(
      reporterPath,
      [
        "export default async function* listFiles(source) {",
        "  const seen = new Set()",
        "  for await (const event of source) {",
        "    const file = event && event.data && event.data.file",
        "    if (typeof file === " + DOUBLE_QUOTE + "string" + DOUBLE_QUOTE + " && !seen.has(file)) {",
        "      seen.add(file)",
        "      yield " + DOUBLE_QUOTE + "FILE " + DOUBLE_QUOTE + " + file + " + DOUBLE_QUOTE + "\\n" + DOUBLE_QUOTE,
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    )
    const disagreements = []
    let patternCount = 0
    for (const runner of activeRunners) {
      if (runner.kind !== "node-test" || runner.patterns.length === 0) continue
      const cwdAbs = path.resolve(ROOT, runner.cwd)
      for (const pattern of runner.patterns) {
        patternCount += 1
        const result = spawnSync(
          process.execPath,
          [
            "--test",
            "--test-only",
            "--test-concurrency=8",
            "--import=" + pathToFileURL(abortPath).href,
            "--test-reporter=" + pathToFileURL(reporterPath).href,
            pattern,
          ],
          { cwd: cwdAbs, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
        )
        const fromRunner = new Set(
          (result.stdout ?? "")
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("FILE "))
            .map((line) => toPosix(path.relative(ROOT, line.slice(5).trim()))),
        )
        let fromGlob
        try {
          fromGlob = new Set(expandPattern(cwdAbs, pattern))
        } catch {
          fromGlob = new Set()
        }
        const onlyNodeTest = [...fromRunner].filter((file) => !fromGlob.has(file)).sort()
        const onlyGlobSync = [...fromGlob].filter((file) => !fromRunner.has(file)).sort()
        if (onlyNodeTest.length > 0 || onlyGlobSync.length > 0) {
          disagreements.push({
            script: runner.script,
            pattern,
            onlyNodeTest,
            onlyGlobSync,
            stderr: (result.stderr ?? "").trim().split(/\r?\n/u).slice(0, 3),
          })
        }
      }
    }
    verification = {
      performed: true,
      agreed: disagreements.length === 0,
      patterns: patternCount,
      disagreements,
      note:
        disagreements.length === 0
          ? "VERIFIED: node --test enumerated exactly the same files as fs.globSync for all " +
            patternCount +
            " gate patterns on node " +
            process.version +
            "."
          : "DISAGREEMENT: node --test and fs.globSync selected different files for " +
            disagreements.length +
            " of " +
            patternCount +
            " gate patterns. This census is NOT TRUSTWORTHY until that is resolved.",
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim()
  } catch {
    return null
  }
}

function familyOf(rel) {
  const dir = path.posix.dirname(rel)
  const stem = path.basename(rel).replace(TEST_FILE_RE, "")
  const parts = stem.split("-")
  return dir + "/" + (parts.length >= 3 ? parts.slice(0, 3).join("-") : stem)
}

const darkFamilies = new Map()
for (const rel of darkTestFiles) darkFamilies.set(familyOf(rel), (darkFamilies.get(familyOf(rel)) ?? 0) + 1)

const record = {
  censusVersion: CENSUS_VERSION,
  generatedAt: new Date().toISOString(),
  root: toPosix(ROOT),
  gitHead: gitHead(),
  node: process.version,
  lanes: {
    mode: laneFilter ? "restricted" : "all-scripts",
    requested: laneFilter ?? null,
    missing: missingLanes,
    reachable: [...reachableScripts].sort(),
  },
  globMatcher: {
    implementation: "node fs.globSync",
    claim: "node --test expands positional patterns with the same internal glob implementation in this runtime",
    verification,
  },
  assumptions: {
    unknownDetachedNodeFlags: [...unknownDetachedFlagRisk].sort(),
    skippedDirectoryNames: [...SKIP_DIR_NAMES].sort(),
    skippedDotDirectories: true,
    skippedNestedCheckouts: true,
    testFilePattern: String(TEST_FILE_RE),
  },
  gates: [...reachableScripts]
    .sort()
    .map((name) => ({
      script: name,
      command: scripts[name],
      runners: scriptAnalysis.get(name).runners.map((runner) => ({
        kind: runner.kind,
        cwd: runner.cwd,
        patterns: runner.patterns,
      })),
    }))
    .filter((gate) => gate.runners.length > 0),
  totals: {
    testFiles: testFiles.length,
    covered: coveredTestFiles.length,
    dark: darkTestFiles.length,
    crates: crates.length,
    crateDark: darkCrates.length,
    crateExcluded: excludedCrates.length,
    cargoWorkspaces: workspaceRoots.length,
  },
  darkTestFiles,
  darkFamilies: [...darkFamilies.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([family, count]) => ({ family, count })),
  coveredTestFiles: showCovered ? coveredTestFiles.map((rel) => ({ file: rel, scripts: coverage.get(rel) })) : undefined,
  crates,
  darkCrates,
  excludedCrates,
  cargoWorkspaces: workspaceRoots.map((ws) => ({
    dir: ws.dir,
    members: ws.members,
    exclude: ws.exclude,
    coveredBy: workspaceCoveredBy(ws.dir),
  })),
  rustFleetPlan: fleetPlan,
  rustFleetPlanError: fleetPlanError,
  playwright: { note: playwrightNote, runners: playwrightRunners.map((runner) => runner.script) },
  workflowGaps,
  darkButNamedByWorkflow,
  globErrors,
  complementErrors,
  releaseGraphErrors,
}

if (wantJson) {
  process.stdout.write(JSON.stringify(record, null, 2) + "\n")
} else {
  const out = []
  out.push("R300 GATE CENSUS " + CENSUS_VERSION)
  out.push("root        " + record.root)
  out.push("git HEAD    " + (record.gitHead ?? "(not a git checkout)"))
  out.push("node        " + record.node)
  out.push("lanes       " + record.lanes.mode + (laneFilter ? ": " + laneRoots.join(", ") : ""))
  if (missingLanes.length > 0) {
    out.push("  WARNING: unavailable verification lane(s): " + missingLanes.join(", "))
  }
  out.push("glob        " + verification.note)
  if (unknownDetachedFlagRisk.size > 0) {
    out.push("  NOTE: assumed boolean (no detached value): " + [...unknownDetachedFlagRisk].sort().join(", "))
  }
  out.push("")
  out.push("GATES THAT RUN TESTS (" + record.gates.length + ")")
  for (const gate of record.gates) {
    for (const runner of gate.runners) {
      const detail =
        runner.kind === "node-test"
          ? runner.patterns.length + " pattern(s)"
          : runner.kind === "cargo-test"
            ? "cargo test in " + runner.cwd
            : runner.kind
      out.push("  " + gate.script.padEnd(24) + " " + runner.kind.padEnd(30) + " " + detail)
    }
  }
  out.push("")
  out.push(
    "TEST FILES  " +
      record.totals.testFiles +
      " on disk / " +
      record.totals.covered +
      " covered / " +
      record.totals.dark +
      " DARK",
  )
  out.push(
    "CARGO       " +
      record.totals.crates +
      " crates in " +
      record.totals.cargoWorkspaces +
      " workspaces / " +
      record.totals.crateDark +
      " DARK / " +
      record.totals.crateExcluded +
      " excluded on purpose",
  )
  out.push("")
  if (darkFamilies.size > 0) {
    out.push("DARK TEST SUITES BY FAMILY (count, prefix)")
    for (const entry of record.darkFamilies) out.push("  " + String(entry.count).padStart(5) + "  " + entry.family + "*")
    out.push("")
    out.push("DARK TEST SUITES (full list)")
    for (const rel of darkTestFiles) out.push("  " + rel)
    out.push("")
  }
  if (darkCrates.length > 0) {
    out.push("DARK CARGO CRATES")
    for (const crate of darkCrates) {
      out.push("  " + String(crate.name).padEnd(34) + " " + crate.dir + "   workspace=" + (crate.workspace ?? "(none)"))
    }
    out.push("")
  }
  if (excludedCrates.length > 0) {
    out.push("CRATES HELD OUT ON PURPOSE (not counted dark)")
    for (const crate of excludedCrates) {
      const why = crate.excludedByWorkspace
        ? "excluded by " + crate.excludedByWorkspace + "/Cargo.toml"
        : "fixture crate (lives under a fixtures directory)"
      out.push("  " + String(crate.name).padEnd(34) + " " + crate.dir + "   " + why)
    }
    out.push("")
  }
  out.push("CARGO WORKSPACES")
  for (const ws of record.cargoWorkspaces) {
    out.push(
      "  " +
        ws.dir.padEnd(44) +
        " " +
        (ws.coveredBy.length > 0 ? "covered by " + ws.coveredBy.join("; ") : "DARK — no script tests this workspace"),
    )
  }
  if (fleetPlan) {
    out.push(
      "  rust fleet plan: " +
        fleetPlan.packages.length +
        " package(s), " +
        fleetPlan.workspaces.filter((entry) => entry.tested).length +
        " workspace(s) with a test pass",
    )
    const scanned = new Set(
      crates.filter((crate) => !crate.excludedByWorkspace && !crate.fixture).map((crate) => crate.name),
    )
    const planned = new Set(fleetPlan.packages)
    const missingFromPlan = [...scanned].filter((name) => !planned.has(name)).sort()
    const plannedButUnscanned = [...planned].filter((name) => !scanned.has(name)).sort()
    if (missingFromPlan.length > 0) {
      out.push("  PLAN DRIFT: on disk but absent from the fleet plan: " + missingFromPlan.join(", "))
    }
    if (plannedButUnscanned.length > 0) {
      out.push("  PLAN DRIFT: in the fleet plan but not found on disk: " + plannedButUnscanned.join(", "))
    }
  } else if (fleetPlanError) {
    out.push("  rust fleet plan: UNAVAILABLE — " + fleetPlanError)
    out.push("  fleet coverage above is ASSUMED, not read from the gate's own plan")
  }
  out.push("")
  out.push("PLAYWRIGHT  " + playwrightNote)
  if (darkButNamedByWorkflow.length > 0) {
    out.push("")
    out.push("DARK IN VERIFICATION LANES BUT NAMED DIRECTLY BY A WORKFLOW")
    for (const entry of darkButNamedByWorkflow) out.push("  " + entry.file + "  <- " + entry.workflows.join(", "))
  }
  if (workflowGaps.length > 0) {
    out.push("")
    out.push("CI NAMES npm SCRIPTS THAT DO NOT EXIST (those workflow steps cannot run)")
    for (const gap of workflowGaps) out.push("  " + gap.script.padEnd(40) + " " + gap.workflow)
  }
  if (globErrors.length > 0) {
    out.push("")
    out.push("GLOB ERRORS")
    for (const entry of globErrors) out.push("  " + entry.script + ": " + entry.pattern + ": " + entry.error)
  }
  if (complementErrors.length > 0) {
    out.push("")
    out.push("COMPLEMENT RUNNER ERRORS")
    for (const entry of complementErrors) {
      out.push(
        "  " + entry.script + ": claimed=" + JSON.stringify(entry.claimed)
        + " executed=" + JSON.stringify(entry.executed)
        + " expected=" + JSON.stringify(entry.expected) + " exit=" + entry.status,
      )
    }
  }
  if (releaseGraphErrors.length > 0) {
    out.push("")
    out.push("REGRESSION SCRIPT GRAPH ERRORS")
    for (const entry of releaseGraphErrors) out.push("  " + JSON.stringify(entry))
  }
  if (showCovered) {
    out.push("")
    out.push("COVERED TEST FILES")
    for (const rel of coveredTestFiles) out.push("  " + rel + "  <- " + coverage.get(rel).join(", "))
  }
  out.push("")
  out.push(
    darkTestFiles.length === 0 && darkCrates.length === 0
      ? "VERDICT: nothing is dark."
      : "VERDICT: " + darkTestFiles.length + " test file(s) and " + darkCrates.length + " cargo crate(s) are run by no gate.",
  )
  process.stdout.write(out.join("\n") + "\n")
}

process.exitCode =
  (wantVerify && verification.agreed === false)
    || globErrors.length > 0
    || complementErrors.length > 0
    || releaseGraphErrors.length > 0
    ? 2
    : darkTestFiles.length === 0 && darkCrates.length === 0
      ? 0
      : 1
