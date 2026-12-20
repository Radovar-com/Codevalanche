#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { partitionUncoveredProductTests } from "./test-uncovered.mjs"
import {
  captureTestFileIdentities, captureTestRunSourceAfter, collectTestRunSource, createTestRunReceipt,
  recordTestExecution, testChildEnvironment, testRunSourceStability, writeTestRunReceipt,
} from "./super-regression/lib/exec.mjs"

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..")
const EXACT_RUNNER = path.join(REPO_ROOT, "scripts", "run-playwright-exact.mjs")
const OUTCOME_RECEIPT_NAME = "playwright-exact-outcome.json"
const ASSERTION_RECEIPT_NAME = "playwright-assertion-receipt.json"

export function listUncoveredPlaywrightTests() {
  return partitionUncoveredProductTests().playwright
}

export function buildUncoveredPlaywrightInvocations(files = listUncoveredPlaywrightTests(), { artifactRunId = null } = {}) {
  if (artifactRunId !== null && !/^[\w-]+$/u.test(artifactRunId)) throw new Error("invalid artifact run id")
  return files.map((file, index) => {
    const stem = path.basename(file).replace(/\.spec\.[cm]?[jt]sx?$/u, "")
    const output = `scratchpad/playwright-release-complement/${artifactRunId ? `${artifactRunId}/` : ""}${String(index + 1).padStart(3, "0")}-${stem}`
    return {
      file,
      output,
      command: process.execPath,
      args: [
        EXACT_RUNNER,
        "--config",
        "playwright.config.ts",
        "--spec",
        file,
        "--workers",
        "1",
        "--output",
        output,
      ],
    }
  })
}

/**
 * ONE WORKSPACE REGISTRY PER SPEC, NEVER THE ONE THE LAST RUN LEFT.
 *
 * The release qualification points CODEVALANCHE_WORKSPACE_ROOT at one fixed
 * folder and reuses it run after run. Specs register projects whose folders
 * they delete in their own teardown, so every run left its registrations
 * behind: 1,511 of them on 2026-09-23 (1,474 pointing at deleted %TEMP%
 * folders). Studio's requests re-read that registry, so a page load
 * slowed until the browser's six connections sat on 2-15 s API answers and
 * lazily loaded UI waited behind them. That turned
 * codevalanche-studio-long-transcript red on 2026-09-23 on code that was green
 * the night before, and widened the races behind the diff-review and
 * onboarding failures of the same day.
 *
 * When the caller configured a registry root, each spec gets an empty one
 * NESTED under it (`<root>/complement/<run>/<NNN>`), so the evidence
 * stays where the caller put it and a spec only ever sees what it created.
 * No configured root means no change: the product default stays in force.
 */
export function createUncoveredPlaywrightRunId(now = new Date(), pid = process.pid) {
  return `${now.toISOString().replace(/\D/gu, "").slice(0, 14)}-${pid}`
}

/**
 * @param {{ output: string }} invocation
 * @param {{ env?: Record<string, string | undefined>, runId?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function buildUncoveredPlaywrightSpecEnvironment(invocation, { env = process.env, runId } = {}) {
  const childEnv = { ...env, FORCE_COLOR: "0" }
  const configuredRoot = (env.CODEVALANCHE_WORKSPACE_ROOT || env.CREATOR_WORKSPACE_ROOT || "").trim()
  if (!configuredRoot) return childEnv
  if (!runId) throw new Error("a per-spec workspace registry needs the run id it is nested under")
  const ordinal = path.basename(invocation.output).split("-")[0]
  const specRoot = path.join(path.resolve(configuredRoot), "complement", runId, ordinal)
  childEnv.CODEVALANCHE_WORKSPACE_ROOT = specRoot
  // The legacy spelling is aliased onto the current one at boot; keep the two
  // from naming different registries.
  if (env.CREATOR_WORKSPACE_ROOT) childEnv.CREATOR_WORKSPACE_ROOT = specRoot
  return childEnv
}

function readExactArtifact(output, name) {
  try {
    return JSON.parse(readFileSync(path.join(REPO_ROOT, output, name), "utf8"))
  } catch {
    return null
  }
}

function clearExactOutcome(output) {
  try {
    rmSync(path.join(REPO_ROOT, output, OUTCOME_RECEIPT_NAME), { force: true })
    rmSync(path.join(REPO_ROOT, output, ASSERTION_RECEIPT_NAME), { force: true })
    return true
  } catch {
    // Absent is the state we want; a receipt we cannot remove is reported as stale below.
    return false
  }
}

function describeOutcome(status, outcome, assertions, file) {
  if (!outcome) return { result: "blocked", detail: `exit=${status} (the exact runner left no outcome receipt)` }
  if (outcome.spec !== file) return { result: "blocked", detail: "exact outcome belongs to a different spec" }
  if (status === 0 && outcome.status === "passed") {
    if (!Number.isInteger(outcome.cases) || outcome.cases <= 0 || !Array.isArray(assertions?.cases)) return { result: "blocked", detail: "assertion evidence absent or zero cases" }
    const cases = assertions.cases
    if (new Set(cases.map((entry) => entry.id)).size !== outcome.cases
        || cases.some((entry) => !entry.id || !Number.isInteger(entry.assertionCount) || entry.assertionCount < 0
          || !Number.isInteger(entry.retry ?? 0) || (entry.retry ?? 0) < 0)) return { result: "blocked", detail: "assertion evidence incomplete" }
    if (cases.some((entry) => entry.status === "failed")) return { result: "failed", detail: "failed attempt retained, including retries" }
    if (cases.some((entry) => entry.status === "timedOut")) return { result: "timed-out", detail: "case timed out" }
    if (cases.some((entry) => entry.status === "skipped")) return { result: "skipped", detail: "case skipped" }
    if (cases.some((entry) => entry.status !== "passed")) return { result: "blocked", detail: "case execution not proved" }
    if (cases.some((entry) => entry.assertionCount === 0)) return { result: "not-run", detail: "zero assertions" }
    return { result: "passed", detail: `${outcome.cases} asserted case(s)` }
  }
  const detail = [outcome.code, outcome.detail].filter(Boolean).join(" ")
  const extra = Array.isArray(outcome.violations) && outcome.violations.length > 1
    ? ` (+${outcome.violations.length - 1} more case(s) in this spec)`
    : ""
  return { result: outcome.status === "failed" ? "failed" : "blocked", detail: `${detail}${extra}` }
}

function formatPlaywrightComplementReport(results) {
  const width = Math.max(0, ...results.map((entry) => entry.file.length))
  const lines = results.map((entry) =>
    `  ${entry.result.toUpperCase().padEnd(7)} ${entry.file.padEnd(width)}${entry.detail ? `  ${entry.detail}` : ""}`)
  const tally = { passed: 0, failed: 0, blocked: 0 }
  for (const entry of results) {
    if (entry.result === "passed" || entry.result === "failed") tally[entry.result] += 1
    else tally.blocked += 1
  }
  const notPassed = results.filter((entry) => entry.result !== "passed")
  return [
    `release-only Playwright complement results (${results.length} spec(s)):`,
    ...lines,
    `${results.length} spec(s): ${tally.passed} passed, ${tally.failed} failed, ${tally.blocked} blocked`,
    ...(notPassed.length > 0
      ? [`not passed: ${notPassed.map((entry) => entry.file).join(", ")}`]
      : []),
  ].join("\n")
}

/**
 * Every spec is executed and reported. A spec that blocks or fails no longer
 * hides the ones behind it (the lane was dead from 2026-09-06 for exactly that
 * reason); the lane still exits non-zero unless every spec passed.
 *
 * @param {string[]} files
 * @param {{
 *   spawnSyncImpl?: typeof spawnSync,
 *   write?: (text: string) => unknown,
 *   env?: Record<string, string | undefined>,
 *   runId?: string,
 *   receiptPath?: string | null,
 *   source?: object | null,
 * }} [options]
 */
export function runUncoveredPlaywrightTests(files, {
  spawnSyncImpl = spawnSync,
  write = (text) => process.stdout.write(text),
  env = process.env,
  runId = createUncoveredPlaywrightRunId(),
  receiptPath = null,
  source = collectTestRunSource({ inputPaths: files }),
} = {}) {
  const results = []
  const artifactPaths = []
  const invocations = buildUncoveredPlaywrightInvocations(files, { artifactRunId: receiptPath ? `${createUncoveredPlaywrightRunId()}-${randomUUID()}` : null })
  for (const invocation of invocations) {
    const fresh = clearExactOutcome(invocation.output)
    const startedAt = new Date().toISOString()
    const childEnv = testChildEnvironment(buildUncoveredPlaywrightSpecEnvironment(invocation, { env, runId }))
    const fileIdentities = captureTestFileIdentities([invocation.file])
    let child
    try {
      child = spawnSyncImpl(invocation.command, invocation.args, {
        cwd: REPO_ROOT, stdio: "inherit", windowsHide: true, env: childEnv,
      })
    } catch (error) { child = { status: null, error } }
    const endedAt = new Date().toISOString()
    const status = child.status ?? 1
    const outcome = fresh ? readExactArtifact(invocation.output, OUTCOME_RECEIPT_NAME) : null
    const assertions = fresh ? readExactArtifact(invocation.output, ASSERTION_RECEIPT_NAME) : null
    const described = describeOutcome(status, outcome, assertions, invocation.file)
    const result = child.error?.code === "ETIMEDOUT" ? "timed-out" : child.error ? "blocked" : described.result
    const detail = child.error ? child.error.code ?? "runner startup error" : described.detail
    const cases = Array.isArray(assertions?.cases) ? assertions.cases.filter((entry) =>
      ["passed", "failed", "skipped", "timedOut"].includes(entry.status) && Number.isInteger(entry.assertionCount) && entry.assertionCount >= 0) : []
    const execution = recordTestExecution({
      files: [invocation.file], command: invocation.command, args: invocation.args, env: childEnv,
      child, startedAt, endedAt, output: null, attribution: "file", cases, fileIdentities,
      assertionCount: assertions ? cases.reduce((sum, entry) => sum + entry.assertionCount, 0) : null,
      assertionKind: "playwright-expect",
      evidenceComplete: outcome?.spec === invocation.file && Number.isInteger(outcome?.cases) && outcome.cases > 0
        && new Set(cases.map((entry) => entry.id)).size === outcome.cases,
      status: result === "blocked" ? "not-run" : result,
    })
    for (const [name, data] of [[OUTCOME_RECEIPT_NAME, outcome], [ASSERTION_RECEIPT_NAME, assertions]]) {
      if (data) artifactPaths.push(path.join(REPO_ROOT, invocation.output, name))
    }
    results.push({ file: invocation.file, status, result, detail, execution })
    write(`[${results.length}/${files.length}] ${result.toUpperCase()} ${invocation.file}${detail ? ` — ${detail}` : ""}\n`)
  }
  write(`${formatPlaywrightComplementReport(results)}\n`)
  const sourceAfter = captureTestRunSourceAfter(source)
  if (receiptPath) writeTestRunReceipt(receiptPath, createTestRunReceipt({
    source, sourceAfter, selection: { mode: "release-complement-playwright", reason: "canonical census unclaimed product browser specs", plannedFiles: files, requireAssertions: true }, results, artifactPaths,
  }))
  return testRunSourceStability(source, sourceAfter) !== true || results.some((entry) => entry.result !== "passed") ? 1 : 0
}

function printList(files, json) {
  if (json) process.stdout.write(`${JSON.stringify({ files })}\n`)
  else process.stdout.write(`${files.join("\n")}${files.length > 0 ? "\n" : ""}`)
}

function main(argv = process.argv.slice(2)) {
  let receiptPath = null
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--receipt") {
      if (receiptPath || !argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error("--receipt requires one path")
      receiptPath = argv[++index]
    } else positional.push(argv[index])
  }
  argv = positional
  const known = new Set(["--list", "--plan", "--json"])
  const unknown = argv.filter((arg) => !known.has(arg))
  if (unknown.length > 0) throw new Error(`unknown argument(s): ${unknown.join(", ")}`)
  if (receiptPath && (argv.includes("--list") || argv.includes("--plan"))) throw new Error("--receipt requires execution")
  const files = listUncoveredPlaywrightTests()
  if (argv.includes("--list")) {
    printList(files, argv.includes("--json"))
    return 0
  }
  if (argv.includes("--plan")) {
    if (!argv.includes("--json")) throw new Error("--plan requires --json")
    const invocations = buildUncoveredPlaywrightInvocations(files)
    process.stdout.write(`${JSON.stringify({ files, executedFiles: invocations.map((entry) => entry.file) })}\n`)
    return 0
  }
  if (argv.includes("--json")) throw new Error("--json requires --list")
  if (files.length === 0) {
    process.stdout.write("every product Playwright spec is claimed by a named lane\n")
    return receiptPath ? runUncoveredPlaywrightTests(files, { receiptPath }) : 0
  }
  process.stdout.write(`running ${files.length} release-only product Playwright spec(s)\n`)
  return runUncoveredPlaywrightTests(files, { receiptPath })
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`test-uncovered-playwright: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
}
