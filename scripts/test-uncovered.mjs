#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { AUTHORITATIVE_PRODUCT_TEST_LANES } from "./codevalanche-product-test-inventory.mjs"
import {
  captureTestFileIdentities, captureTestRunSourceAfter, collectTestRunSource, createTestRunReceipt, describeTestExecution,
  parseTapCounters, prepareNodeAssertionObservation, readNodeAssertionObservation, recordTestExecution, testChildEnvironment, testRunSourceStability, writeTestRunReceipt,
  prepareAutomaticSourceScope, retainOriginalTestOutput,
} from "./super-regression/lib/exec.mjs"

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..")
const CENSUS_PATH = path.join(REPO_ROOT, "scripts", "r300-gate-census.mjs")
const NODE_TEST_PATTERN = /\.test\.[cm]?[jt]sx?$/u
const PLAYWRIGHT_TEST_PATTERN = /^tests\/e2e\/.*\.spec\.[cm]?[jt]sx?$/u
// CreateProcess receives one UTF-16 command line on Windows (maximum 32,767
// characters, including quoting added by Node). Stay well below that boundary
// so the release complement is portable as the inventory grows.
const MAX_NODE_TEST_INVOCATION_CHARACTERS = 24_000
const RECURSIVE_ISOLATION_TEST = "tests/codevalanche-desktop-test-isolation-sandbox-pin.test.mts"

const NODE_TEST_FLAGS = Object.freeze([
  "--experimental-strip-types",
  "--experimental-specifier-resolution=node",
  // Dark tests may use mock.module; the catch-all must be able to load them.
  "--experimental-test-module-mocks",
  "--import",
  "./scripts/prepare-contained-fs-test-probe.mjs",
  "--test",
  "--test-concurrency=1",
])

export function listUncoveredProductTests() {
  const result = spawnSync(
    process.execPath,
    [
      CENSUS_PATH,
      "--json",
      "--ignore-complement-runners",
      "--lanes",
      AUTHORITATIVE_PRODUCT_TEST_LANES.join(","),
    ],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  )
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`product test census failed (exit ${result.status}): ${result.stderr}`)
  }
  const report = JSON.parse(result.stdout)
  if (!Array.isArray(report.darkTestFiles)) {
    throw new Error("product test census returned no darkTestFiles array")
  }
  return [...report.darkTestFiles].sort()
}

export function partitionUncoveredProductTests(files = listUncoveredProductTests()) {
  const node = []
  const playwright = []
  const unsupported = []
  for (const file of files) {
    if (NODE_TEST_PATTERN.test(file)) node.push(file)
    else if (PLAYWRIGHT_TEST_PATTERN.test(file)) playwright.push(file)
    else unsupported.push(file)
  }
  if (unsupported.length > 0) {
    throw new Error(`unclaimed product test kind: ${unsupported.join(", ")}`)
  }
  return { node, playwright }
}

export function listUncoveredNodeTests() {
  return partitionUncoveredProductTests().node
}

export function buildUncoveredNodeTestInvocation(files = listUncoveredNodeTests()) {
  return { command: process.execPath, args: [...NODE_TEST_FLAGS, ...files] }
}

function estimateCommandLineCharacters(command, args) {
  return [command, ...args].reduce((total, value) => total + JSON.stringify(value).length + 1, 0)
}

export function buildUncoveredNodeTestInvocations(files = listUncoveredNodeTests()) {
  const invocations = []
  let batch = []

  for (const file of files) {
    if (file === RECURSIVE_ISOLATION_TEST) {
      if (batch.length > 0) {
        invocations.push(buildUncoveredNodeTestInvocation(batch))
        batch = []
      }
      invocations.push(buildUncoveredNodeTestInvocation([file]))
      continue
    }
    const candidate = buildUncoveredNodeTestInvocation([...batch, file])
    if (batch.length > 0 && estimateCommandLineCharacters(candidate.command, candidate.args)
      > MAX_NODE_TEST_INVOCATION_CHARACTERS) {
      invocations.push(buildUncoveredNodeTestInvocation(batch))
      batch = [file]
    } else {
      batch.push(file)
    }
    const single = buildUncoveredNodeTestInvocation(batch)
    if (estimateCommandLineCharacters(single.command, single.args) > MAX_NODE_TEST_INVOCATION_CHARACTERS) {
      throw new Error(`product test path exceeds the portable command-line bound: ${file}`)
    }
  }

  if (batch.length > 0) invocations.push(buildUncoveredNodeTestInvocation(batch))
  return invocations
}

function formatUncoveredNodeComplementReport(results) {
  const totalFiles = results.reduce((total, entry) => total + entry.files, 0)
  const lines = results.map((entry) =>
    `  ${entry.result.toUpperCase().padEnd(6)} batch ${String(entry.batch).padStart(2, " ")}`
    + `  ${String(entry.files).padStart(3, " ")} file(s)  exit ${entry.status}`
    + `${entry.detail ? `  ${entry.detail}` : ""}`)
  const failed = results.filter((entry) => entry.result !== "passed")
  return [
    `release-only Node complement results (${results.length} batch(es), ${totalFiles} file(s)):`,
    ...lines,
    `${results.length} batch(es): ${results.length - failed.length} passed, ${failed.length} failed`,
    ...(failed.length > 0
      ? [`not passed: batch ${failed.map((entry) => entry.batch).join(", batch ")}`]
      : []),
  ].join("\n")
}

/**
 * Every batch is executed and reported. A batch that fails no longer hides the
 * batches queued behind it: returning at the first non-zero exit is how this
 * lane silently stopped covering ~4,300 of its ~6,400 tests (the same shape
 * that killed the Playwright complement on 2026-09-06). The lane still exits
 * non-zero unless every batch passed.
 */
export function runUncoveredNodeTests(
  files,
  {
    spawnSyncImpl = spawnSync, write = (text) => process.stdout.write(text),
    receiptPath = null, source = collectTestRunSource({ inputPaths: files }),
    requireAssertions = true, observeDomConditions = false, observeTestOutcomes = false, sourceScope = null, env = process.env, timeoutMs,
  } = {},
) {
  const preparedScope = prepareAutomaticSourceScope(sourceScope, { env, observeDomConditions, observeTestOutcomes })
  if (preparedScope && requireAssertions !== true) throw new Error("source scope requires supported checks enabled")
  const invocations = buildUncoveredNodeTestInvocations(files)
  const results = []
  for (const invocation of invocations) {
    const batchFiles = invocation.args.filter((arg) => NODE_TEST_PATTERN.test(arg))
    const batch = results.length + 1
    const startedAt = new Date().toISOString()
    const observation = prepareNodeAssertionObservation(invocation.args, testChildEnvironment({ ...env, FORCE_COLOR: "0" }), { observeDomConditions, observeTestOutcomes })
    const childEnv = observation.env
    const fileIdentities = captureTestFileIdentities(batchFiles)
    let child
    try {
      child = spawnSyncImpl(invocation.command, observation.args, {
        cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs, windowsHide: true, env: childEnv,
      })
    } catch (error) { child = { status: null, error } }
    const endedAt = new Date().toISOString()
    const output = `${child.stdout ?? ""}${child.stderr ?? ""}`
    if (output) write(output)
    let asserted = { cases: [], assertionCount: null, artifactPaths: [] }
    try { asserted = readNodeAssertionObservation(observation.directory, parseTapCounters(output), batchFiles, { observeTestOutcomes }) } catch { /* unknown evidence remains non-pass */ }
    const execution = recordTestExecution({
      files: batchFiles, command: invocation.command, args: observation.args, env: childEnv,
      child, startedAt, endedAt, output,
      outputTruncated: child.error?.code === "ENOBUFS", attribution: "aggregate",
      fileIdentities,
      cases: asserted.cases, assertionCount: asserted.assertionCount, assertionKind: "node-builtin-methods",
      domConditionCallCount: asserted.domConditionCallCount ?? (observeDomConditions ? null : 0), domObservation: asserted.domObservation ?? observation.fallbackDomObservation,
      testOutcomes: asserted.testOutcomes ?? null,
      sourceScope: preparedScope,
    })
    const spawnFailure = child.error ? child.error.message : ""
    if (spawnFailure) process.stderr.write(`test-uncovered: ${spawnFailure}\n`)
    const status = spawnFailure ? (child.status ?? 1) || 1 : child.status ?? 1
    results.push({
      batch,
      files: batchFiles.length,
      status,
      result: describeTestExecution(execution, { requireAssertions }),
      detail: spawnFailure,
      execution,
      artifactPaths: [...asserted.artifactPaths, ...(receiptPath !== null || preparedScope !== null ? [retainOriginalTestOutput(output, `batch-${batch}`)] : [])],
    })
    write(
      `[${batch}/${invocations.length}] ${results.at(-1).result.toUpperCase()}`
      + ` batch ${batch} (${batchFiles.length} file(s), exit ${status})`
      + `${spawnFailure ? ` — ${spawnFailure}` : ""}\n`,
    )
  }
  write(`${formatUncoveredNodeComplementReport(results)}\n`)
  const sourceAfter = captureTestRunSourceAfter(source)
  const receipt = receiptPath || preparedScope ? createTestRunReceipt({
    source, sourceAfter, selection: { mode: "release-complement-node", reason: "canonical census unclaimed product Node files", plannedFiles: files, requireAssertions, sourceScope: preparedScope }, results,
  }) : null
  if (receiptPath) writeTestRunReceipt(receiptPath, receipt)
  if (preparedScope) {
    write(`SOURCE-ONLY ${receipt.sourceQualification.status}; RAW ${receipt.verdict.toUpperCase()} remains unqualified for full release\n`)
    return receipt.sourceQualification.status === "qualified-source" ? 0 : 1
  }
  return testRunSourceStability(source, sourceAfter) !== true || results.some((entry) => entry.result !== "passed") ? 1 : 0
}

function printList(files, json) {
  if (json) process.stdout.write(`${JSON.stringify({ files })}\n`)
  else process.stdout.write(`${files.join("\n")}${files.length > 0 ? "\n" : ""}`)
}

function main(argv = process.argv.slice(2)) {
  let receiptPath = null
  let sourceScope = null
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--receipt") {
      if (receiptPath || !argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error("--receipt requires one path")
      receiptPath = argv[++index]
    } else if (argv[index] === "--source-scope") {
      if (sourceScope || !argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error("--source-scope requires one id")
      sourceScope = argv[++index]
    } else positional.push(argv[index])
  }
  argv = positional
  if (sourceScope) {
    receiptPath ??= path.join(REPO_ROOT, "scratchpad", "source-scope-receipts", `requested-${process.pid}-${Date.now()}.json`)
    process.stdout.write(`CODEVALANCHE_SOURCE_ONLY_QUALIFICATION=${path.resolve(receiptPath)}\n`)
  }
  const known = new Set(["--list", "--plan", "--json", "--observe-dom-conditions", "--observe-test-outcomes"])
  const unknown = argv.filter((arg) => !known.has(arg))
  if (unknown.length > 0) throw new Error(`unknown argument(s): ${unknown.join(", ")}`)
  if (receiptPath && (argv.includes("--list") || argv.includes("--plan"))) throw new Error("--receipt requires execution")
  const observeDomConditions = argv.includes("--observe-dom-conditions")
  const observeTestOutcomes = argv.includes("--observe-test-outcomes")
  if (sourceScope) {
    if (argv.includes("--list") || argv.includes("--plan")) throw new Error("--source-scope requires execution")
  }
  if (observeDomConditions && (argv.includes("--list") || argv.includes("--plan"))) throw new Error("--observe-dom-conditions requires execution")
  if (observeTestOutcomes && (argv.includes("--list") || argv.includes("--plan"))) throw new Error("--observe-test-outcomes requires execution")
  const files = listUncoveredNodeTests()
  if (argv.includes("--list")) {
    printList(files, argv.includes("--json"))
    return 0
  }
  if (argv.includes("--plan")) {
    if (!argv.includes("--json")) throw new Error("--plan requires --json")
    const executedFiles = buildUncoveredNodeTestInvocations(files)
      .flatMap((invocation) => invocation.args.filter((arg) => NODE_TEST_PATTERN.test(arg)))
    process.stdout.write(`${JSON.stringify({ files: executedFiles, executedFiles })}\n`)
    return 0
  }
  if (argv.includes("--json")) throw new Error("--json requires --list")
  if (files.length === 0) {
    process.stdout.write("every product Node test is claimed by a named lane\n")
    return receiptPath ? runUncoveredNodeTests(files, { receiptPath, observeDomConditions, observeTestOutcomes, sourceScope }) : 0
  }
  process.stdout.write(`running ${files.length} release-only product Node test file(s)\n`)
  return runUncoveredNodeTests(files, { receiptPath, observeDomConditions, observeTestOutcomes, sourceScope })
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`test-uncovered: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
}
