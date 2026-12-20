#!/usr/bin/env node
/** Execute one exact E2E spec, with collection and runtime non-vacuity evidence. */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const E2E_ROOT = path.join(ROOT, "tests", "e2e")
const SCRATCH_ROOT = path.join(ROOT, "scratchpad")
const REPORTER = path.join(ROOT, "scripts", "playwright-assertion-reporter.mjs")
const args = process.argv.slice(2)

/**
 * Reporting only. Strictness is unchanged: every code below still ends the run.
 * The receipt exists so a multi-spec runner can tell "this spec ran and failed"
 * apart from "this spec never got to run", and can print both without parsing
 * the inherited console output of a child process.
 */
const OUTCOME_RECEIPT_NAME = "playwright-exact-outcome.json"
const RAN_AND_FAILED_CODES = new Set(["playwright_terminal_not_passed", "playwright_zero_assertion"])
let outcomeReceiptPath = null
let outcomeSpec = null

function writeOutcome(record) {
  if (!outcomeReceiptPath) return
  try {
    writeFileSync(outcomeReceiptPath, `${JSON.stringify({ spec: outcomeSpec, ...record }, null, 2)}\n`)
  } catch {
    // The receipt is reporting only; never let it change the verdict.
  }
}

function blocked(code, detail, exitCode = 1, extra = {}) {
  writeOutcome({ status: RAN_AND_FAILED_CODES.has(code) ? "failed" : "blocked", code, detail: detail ?? "", ...extra })
  process.stderr.write(`BLOCKED: ${code}${detail ? ` ${detail}` : ""}\n`)
  process.exit(exitCode)
}

function valueFor(flag) {
  const index = args.indexOf(flag)
  if (index < 0 || !args[index + 1]) blocked("exact_playwright_argument_absent", `flag=${flag}`, 2)
  return args[index + 1]
}

function contained(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)
}

const config = valueFor("--config")
const spec = valueFor("--spec")
const output = valueFor("--output")
const workersIndex = args.indexOf("--workers")
const allowed = new Set(["--config", config, "--spec", spec, "--output", output])
if (workersIndex >= 0) {
  allowed.add("--workers")
  allowed.add(args[workersIndex + 1])
}
if (args.some((arg) => !allowed.has(arg))) blocked("exact_playwright_unknown_argument", `args=${args.join(" ")}`, 2)

const configPath = path.resolve(ROOT, config)
if (!existsSync(configPath)) blocked("exact_playwright_config_absent", `config=${config}`)
const requestedSpec = path.resolve(ROOT, spec)
if (!/\.spec\.[cm]?[jt]sx?$/u.test(requestedSpec)) blocked("exact_playwright_spec_invalid", `spec=${spec}`)
let specStat
try {
  specStat = lstatSync(requestedSpec)
} catch {
  blocked("exact_playwright_spec_absent", `spec=${spec}`)
}
if (specStat.isSymbolicLink() || !specStat.isFile()) blocked("exact_playwright_spec_invalid", `spec=${spec}`)
const canonicalE2eRoot = realpathSync(E2E_ROOT)
const canonicalSpec = realpathSync(requestedSpec)
if (!contained(canonicalE2eRoot, canonicalSpec)) blocked("exact_playwright_spec_invalid", `spec=${spec}`)

mkdirSync(SCRATCH_ROOT, { recursive: true })
const canonicalScratchRoot = realpathSync(SCRATCH_ROOT)
const requestedOutput = path.resolve(ROOT, output)
const lexicalScratchRoot = path.resolve(SCRATCH_ROOT)
if (!contained(lexicalScratchRoot, requestedOutput)) blocked("exact_playwright_output_invalid", `output=${output}`)
const scratchStat = lstatSync(SCRATCH_ROOT)
if (scratchStat.isSymbolicLink() || !scratchStat.isDirectory()) blocked("exact_playwright_output_invalid", `output=${output}`)
const outputParts = path.relative(lexicalScratchRoot, requestedOutput).split(path.sep).filter(Boolean)
let outputCursor = lexicalScratchRoot
for (const part of outputParts) {
  outputCursor = path.join(outputCursor, part)
  if (existsSync(outputCursor)) {
    const stat = lstatSync(outputCursor)
    if (stat.isSymbolicLink() || !stat.isDirectory()) blocked("exact_playwright_output_invalid", `output=${output}`)
  } else {
    mkdirSync(outputCursor)
  }
}
const outputStat = lstatSync(requestedOutput)
const canonicalOutput = realpathSync(requestedOutput)
if (!contained(canonicalScratchRoot, canonicalOutput)) blocked("exact_playwright_output_invalid", `output=${output}`)
outcomeSpec = spec
outcomeReceiptPath = path.join(canonicalOutput, OUTCOME_RECEIPT_NAME)
// A stale receipt from a previous run must never be mistaken for this one.
try {
  rmSync(outcomeReceiptPath, { force: true })
} catch {
  outcomeReceiptPath = null
}

const playwrightCli = path.join(ROOT, "node_modules", "playwright", "cli.js")
if (!existsSync(playwrightCli)) blocked("exact_playwright_cli_absent", "", 2)
// Playwright treats the positional file selector as a regular expression.
// Windows separators would therefore become regex escapes and collect zero
// tests even when the canonical file above was proven to exist.
const relativeSpec = path.relative(ROOT, canonicalSpec).split(path.sep).join("/")

function invoke(playwrightArgs, options = {}) {
  return spawnSync(process.execPath, [playwrightCli, "test", "--config", config, relativeSpec, ...playwrightArgs], {
    cwd: ROOT,
    env: process.env,
    encoding: "utf8",
    ...options,
  })
}

const runnerEnv = {
  ...process.env,
  CODEVALANCHE_PLAYWRIGHT_OUTPUT_DIR: canonicalOutput,
}
const listed = invoke(["--list", "--reporter=json"], { env: runnerEnv })
const listing = `${listed.stdout ?? ""}${listed.stderr ?? ""}`
if (listed.status !== 0) blocked("exact_playwright_collection_failed", `config=${config} spec=${relativeSpec}\n${listing}`, listed.status ?? 1)
let collection
try {
  collection = JSON.parse(listed.stdout)
} catch {
  blocked("exact_playwright_collection_unparseable", "reporter=json")
}
const collected = []
function collectCases(suite) {
  for (const entry of suite.specs ?? []) {
    for (const projectCase of entry.tests ?? []) collected.push({ id: entry.id, file: entry.file ?? suite.file })
  }
  for (const child of suite.suites ?? []) collectCases(child)
}
for (const suite of collection.suites ?? []) collectCases(suite)
if (collected.length === 0) blocked("exact_playwright_zero_collected", `config=${config} spec=${relativeSpec}`)
for (const entry of collected) {
  let collectedPath
  try {
    const listed = entry.file
    if (typeof listed !== "string") throw new Error("file_absent")
    collectedPath = realpathSync(
      path.isAbsolute(listed) ? listed : listed.includes("/") ? path.resolve(ROOT, listed) : path.join(canonicalE2eRoot, listed),
    )
  } catch {
    blocked("exact_playwright_collection_unparseable", `file=${entry.file}`)
  }
  if (collectedPath !== canonicalSpec) {
    blocked("exact_playwright_collection_not_exact", `expected=${relativeSpec} actual=${entry.file}`)
  }
}

const receipt = path.join(canonicalOutput, "playwright-assertion-receipt.json")
const runArgs = ["--output", canonicalOutput, "--reporter", REPORTER]
if (workersIndex >= 0) runArgs.push("--workers", args[workersIndex + 1])
const run = invoke(runArgs, {
  stdio: "inherit",
  encoding: undefined,
  env: {
    ...runnerEnv,
    CODEVALANCHE_PLAYWRIGHT_ASSERTION_RECEIPT: receipt,
    CODEVALANCHE_PLAYWRIGHT_OUTPUT_DIR: canonicalOutput,
  },
})
if (!existsSync(receipt)) blocked("playwright_assertion_receipt_absent", `path=${receipt}`)
let assertionReceipt
try {
  assertionReceipt = JSON.parse(readFileSync(receipt, "utf8"))
} catch {
  blocked("playwright_assertion_receipt_invalid", `path=${receipt}`)
}
if (!Array.isArray(assertionReceipt.cases)) blocked("playwright_assertion_receipt_incomplete", "cases")
const attemptsById = new Map()
for (const attempt of assertionReceipt.cases) {
  if (!attempt?.id) blocked("playwright_assertion_receipt_invalid", `path=${receipt}`)
  attemptsById.set(attempt.id, [...(attemptsById.get(attempt.id) ?? []), attempt])
}
if (attemptsById.size !== collected.length) {
  blocked("playwright_assertion_receipt_incomplete", `expected=${collected.length} actual=${attemptsById.size}`)
}
// Every collected case is judged before the run is ended, so one spec reports
// all of its bad cases instead of hiding the rest behind the first one. The
// verdict itself is unchanged: any violation still blocks.
const violations = []
for (const entry of collected) {
  const attempts = attemptsById.get(entry.id)
  if (!attempts?.length) {
    violations.push({ code: "playwright_assertion_receipt_incomplete", detail: `id=${entry.id}`, title: null, status: null })
    continue
  }
  const terminal = [...attempts].sort((left, right) => (left.retry ?? 0) - (right.retry ?? 0)).at(-1)
  if (terminal.status !== "passed") {
    violations.push({
      code: "playwright_terminal_not_passed",
      detail: `id=${entry.id} status=${terminal.status}`,
      title: terminal.title ?? null,
      status: terminal.status ?? null,
    })
    continue
  }
  if (terminal.assertionCount <= 0) {
    violations.push({ code: "playwright_zero_assertion", detail: `id=${entry.id}`, title: terminal.title ?? null, status: terminal.status ?? null })
  }
}
if (violations.length > 0) {
  for (const violation of violations.slice(1)) {
    process.stderr.write(`ALSO: ${violation.code} ${violation.detail}${violation.title ? ` title=${violation.title}` : ""}\n`)
  }
  blocked(violations[0].code, violations[0].detail, 1, { cases: collected.length, violations })
}
writeOutcome({ status: "passed", code: null, detail: "", cases: collected.length, violations: [] })
process.stdout.write(`exact Playwright execution: ${collected.length} asserted cases for ${relativeSpec}\n`)
process.exit(run.status ?? 1)
