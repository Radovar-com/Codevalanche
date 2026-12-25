// Codevalanche Super Regression — the node:test executor.
//
// Runs a set of test files ONE FILE PER PROCESS and reports a structured result
// per file. Per-file isolation costs a process spawn each and buys two things
// the batch form cannot give: a file that crashes the runner takes only itself
// down, and every pass/fail is attributable to a path without parsing a merged
// TAP stream back into files. For a system whose whole purpose is to name the
// first defect exactly, attribution is worth the spawns.

import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"

import { enumerateTestFiles, REPO_ROOT } from "./census.mjs"
import { buildReviewedSurfaceIdentity } from "./reviewed-surface.mjs"

// The flags the repository's own lanes use for .mts tests. Kept in one place so
// the super-regression runner cannot silently diverge from `npm test` and start
// exercising a different module-resolution story than the product's own lanes.
//
// The claim above was FALSE until this commit: the list omitted
// `--import ./scripts/prepare-contained-fs-test-probe.mjs`, which `test`,
// `regression` and `test:codevalanche-v2` all carry. Two things travel with that
// import, and both change what a test sees:
//
//   1. `scripts/prepare-test-tmpdir.mjs`, which makes `os.tmpdir()` physical.
//      Without it, every fixture that mkdtemps under the macOS `/var/folders`
//      symlink is refused by workspace adoption — so a file could be red here
//      and green under `npm test` for no reason the report could explain.
//   2. the Rust preflight, which builds the contained-FS probe and the native
//      host. Files that need those binaries scored differently depending on
//      whether an earlier test happened to build them (the build-order finding).
//
// Running without the probe was cheaper and was measurably a different suite.
// Parity is the decision; `tests/shared/super-regression-node-flag-parity.test.mts`
// pins it against package.json so the two cannot drift apart again.
// Baseline remains canonical. The assertion observer is a recorded extra import variant.
export const NODE_TEST_FLAGS = Object.freeze([
  "--experimental-strip-types",
  "--experimental-specifier-resolution=node",
  "--experimental-test-module-mocks",
  "--import",
  "./scripts/prepare-contained-fs-test-probe.mjs",
  "--test",
  "--test-concurrency=1",
  "--test-reporter=tap",
])

const TAP_COUNTER = /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/u

export function parseTapCounters(output) {
  const counters = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 }
  for (const line of output.split("\n")) {
    const match = TAP_COUNTER.exec(line.trim())
    if (match) counters[match[1]] = Number(match[2])
  }
  return counters
}

// The first `not ok` line with its diagnostic block. This is what turns
// "npm test failed" into "this assertion, in this file, said this".
export function firstFailure(output) {
  const lines = output.split("\n")
  const index = lines.findIndex((line) => /^\s*not ok \d+ /u.test(line))
  if (index === -1) return null
  const title = lines[index].replace(/^\s*not ok \d+ - ?/u, "").trim()
  const detail = []
  for (let cursor = index + 1; cursor < lines.length && detail.length < 24; cursor += 1) {
    if (/^\s*(not )?ok \d+ /u.test(lines[cursor])) break
    detail.push(lines[cursor])
  }
  return { title, detail: detail.join("\n").trimEnd() }
}

// A file that exits 0 having asserted NOTHING is the purest false-green there
// is: a lane counts it as a pass, a report renders it green, and it protects
// exactly zero behaviour. It happens here for real and for ordinary reasons --
// a Windows-only file on darwin, a Rust binary that was never built -- so this
// does not treat it as a failure. It treats it as a category, and the report is
// required to show it separately from a pass. Being unable to ask a question is
// not the same as having got a good answer.
export function isVacuous(counters, exitCode, timedOut) {
  if (exitCode !== 0 || timedOut) return false
  if (counters.tests === 0) return true
  return counters.pass === 0 && (counters.skipped > 0 || counters.todo > 0)
}

export const TEST_RUN_RECEIPT_SCHEMA = "codevalanche.test-run@1"
const sha256 = (value) => createHash("sha256").update(value).digest("hex")
const STATUSES = new Set(["passed", "failed", "skipped", "not-run", "timed-out", "unknown"])
const SOURCE_SCOPE_CATALOG = "tests/super-regression/manifest/feature-contracts.json"
const POLICY_PATHS = ["tests/super-regression/manifest/classification.rules.json", "scripts/super-regression/lib/levels.mjs", SOURCE_SCOPE_CATALOG]
const INVENTORY_PATHS = ["scripts/codevalanche-product-test-inventory.mjs", "scripts/r300-gate-census.mjs", "scripts/super-regression/lib/census.mjs"]
const INSTALLED_PACKAGES = [
  ["next", "dist/bin/next"], ["@next/bundle-analyzer", "index.js"],
  ["typescript", "lib/typescript.js"], ["@playwright/test", "cli.js"], ["playwright", "cli.js"],
]
const sourceScopes = new WeakMap()
function freezeSnapshot(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freezeSnapshot); Object.freeze(value) }
  return value
}
const ASSERTION_OBSERVER = "./scripts/super-regression/lib/observe-assertions.mjs"
export const AUTOMATIC_SOURCE_SCOPE = "windows-automatic-source@1"
// Re-reviewed 12 Oct 2026 (owner approved): CF08's deferred case only gained the
// `installerSources` receipt key (rollback phase 2); name and skip reason unchanged.
// Re-pinned after Astra 113 moved the three deferred cases into tests/contracts and tests/updates.
const SOURCE_SCOPE_POLICY_PIN = "4380a9e785e9935aab6ede302ff018d9b5bbe0221166a94e1ee4a4b067c3e553"
const LIVE_SOURCE_FLAGS = ["CODEVALANCHE_RUN_COMPUTER_USE_LIVE", "CODEVALANCHE_RUN_USER_BROWSER_INSTALLED_ACCEPTANCE"]
function sourceConfiguration(env) {
  return { observeDomConditions: env.CODEVALANCHE_TEST_DOM_CONDITIONS === "1", observeTestOutcomes: env.CODEVALANCHE_TEST_OUTCOMES === "1", flags: LIVE_SOURCE_FLAGS.map((name) => ({ name, enabled: env[name] === "1" })) }
}
export function prepareAutomaticSourceScope(id, { env = process.env, configuredEnv = process.env, observeDomConditions = false, observeTestOutcomes = false } = {}) {
  if (id === null) return null
  if (id !== AUTOMATIC_SOURCE_SCOPE) throw new Error("unsupported automatic source scope")
  if (!observeDomConditions || !observeTestOutcomes) throw new Error("source scope requires explicit DOM and terminal variants")
  if (LIVE_SOURCE_FLAGS.some((name) => env[name] === "1" || configuredEnv[name] === "1")) throw new Error("source scope refuses enabled or masked live flags before execution")
  const bytes = readFileSync(path.join(REPO_ROOT, SOURCE_SCOPE_CATALOG))
  const declaration = JSON.parse(bytes).automaticSourceScope
  const scope = { declaration, catalog: { path: SOURCE_SCOPE_CATALOG, sha256: sha256(bytes) }, declarationSha256: sha256(JSON.stringify(declaration)) }
  validateSourceScope(scope)
  if (process.platform !== declaration.platform) throw new Error("source scope requires Windows runtime")
  return freezeSnapshot(scope)
}
export function retainOriginalTestOutput(output, prefix = "run") {
  const directory = path.join(REPO_ROOT, "scratchpad", "runner-original-output")
  mkdirSync(directory, { recursive: true })
  const file = path.join(directory, `${prefix}-${process.pid}-${randomUUID()}.tap`)
  writeFileSync(file, output, { flag: "wx" })
  return file
}
export const DOM_CONDITION_CORE = Object.freeze({ version: "1.62.0", implementationSha256: "3258d1cf334c6afc95f22aa9c292436cb976b391e0437f1359c83b84f0cb9d66" })
export const emptyDomObservation = () => ({ kind: "none", importDurationMs: 0, core: null, limits: [] })
export const NODE_TEST_OUTCOME_PIN = "v24.24.0"
export const testOutcomeMatchKey = (file, nameSha256, nesting) => sha256(JSON.stringify([file, nameSha256, nesting]))
export const terminalOutcomeStatus = (row) => row.event === "test:fail" ? row.timeout ? "timed-out" : "failed"
  : row.skip ? "skipped" : row.todo || row.expectFailure ? "not-run" : "passed"
const emptyTestOutcomes = () => ({ schema: "codevalanche.test-outcomes@1", nodeVersion: null, completed: null, rows: [], sha256: null })
export function resolvePlaywrightCore(root = REPO_ROOT) {
  const playwrightManifest = createRequire(path.join(root, "package.json")).resolve("playwright/package.json")
  const manifestPath = createRequire(playwrightManifest).resolve("playwright-core/package.json")
  return { manifestPath, implementationPath: path.join(path.dirname(manifestPath), "lib/coreBundle.js") }
}

export function prepareNodeAssertionObservation(args, env, { observeDomConditions = false, observeTestOutcomes = false } = {}) {
  const root = path.join(REPO_ROOT, "scratchpad", "runner-assertion-observations")
  mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(path.join(root, "run-"))
  // Observed receipts need terminal TAP; Node24 otherwise defaults to spec.
  const reporter = !args.some((arg) => arg === "--test-reporter" || arg.startsWith("--test-reporter=")) ? ["--test-reporter=tap"] : []
  const observedArgs = [...reporter, ...args]
  if (observeTestOutcomes) {
    const index = observedArgs.indexOf("--test-reporter=tap")
    if (index < 0) throw new Error("terminal observation requires the TAP reporter")
    observedArgs[index] = `--test-reporter=${ASSERTION_OBSERVER}`
  }
  return { args: ["--import", ASSERTION_OBSERVER, ...observedArgs], env: { ...env, CODEVALANCHE_TEST_ASSERTION_OBSERVATIONS: directory, CODEVALANCHE_TEST_DOM_CONDITIONS: observeDomConditions ? "1" : "0", CODEVALANCHE_TEST_OUTCOMES: observeTestOutcomes ? "1" : "0" }, directory,
    fallbackDomObservation: observeDomConditions ? { kind: "unsupported", importDurationMs: null, core: null, limits: [{ kind: "missing-dom-observation", caseId: null }] } : emptyDomObservation() }
}

export function readNodeAssertionObservation(directory, counters, files, { observeTestOutcomes = false } = {}) {
  const names = readdirSync(directory)
  const rawPaths = names.filter((file) => /^\d+\.json$/u.test(file)).map((file) => path.join(directory, file))
  const terminalPaths = names.filter((file) => /^terminals-\d+\.json$/u.test(file)).map((file) => path.join(directory, file))
  const artifactPaths = [...rawPaths, ...terminalPaths]
  let testOutcomes = null, terminalRequested = false
  try {
    const profiles = []
    const cases = rawPaths.flatMap((file) => {
      const record = JSON.parse(readFileSync(file, "utf8"))
      closed(record, ["schema", "cases", "domObservation"], "assertion observation")
      ensure(["codevalanche.assertion-observation@3", "codevalanche.assertion-observation@4"].includes(record.schema) && Array.isArray(record.cases), "assertion observation schema")
      ensure(!observeTestOutcomes || record.schema === "codevalanche.assertion-observation@4", "requested terminal observation variant")
      terminalRequested ||= record.schema === "codevalanche.assertion-observation@4"
      validateDomObservation(record.domObservation)
      profiles.push(record.domObservation)
      return record.cases
    })
    ensure(profiles.length > 0 && profiles.every((profile) => profile.kind === profiles[0].kind && JSON.stringify(profile.core) === JSON.stringify(profiles[0].core)), "DOM profile reconciliation")
    const domObservation = { ...profiles[0], importDurationMs: profiles.reduce((sum, profile) => sum + profile.importDurationMs, 0), limits: profiles.flatMap((profile) => profile.limits) }
    const expected = new Set(files.map((file) => testEvidencePath(file)))
    for (const entry of cases) {
      closed(entry, ["id", "parentId", "nesting", "file", "retry", "status", "assertionCount", "domConditionCallCount", "completed", ...(terminalRequested ? ["matchKey"] : [])], "assertion observation case")
      ensure(entry.completed === true && expected.has(entry.file) && entry.retry === 0
        && (!terminalRequested || digest(entry.matchKey))
        && ["unknown", "failed"].includes(entry.status) && integer(entry.assertionCount) && integer(entry.domConditionCallCount)
        && (domObservation.kind === "playwright-page-wait-api-start" || entry.domConditionCallCount === 0), "assertion observation values")
    }
    nodeAssertionProofs(cases)
    if (terminalRequested) {
      testOutcomes = emptyTestOutcomes()
      if (terminalPaths.length === 1) {
        const bytes = readFileSync(terminalPaths[0]), record = JSON.parse(bytes)
        closed(record, ["schema", "nodeVersion", "completed", "rows"], "terminal record")
        testOutcomes = { ...record, sha256: sha256(bytes) }
        validateTestOutcomes(testOutcomes)
      }
    } else ensure(cases.length === counters.tests && [...expected].every((file) => cases.some((entry) => entry.file === file)), "assertion observation reconciliation")
    const bindings = terminalBindings(cases, testOutcomes, counters)
    const reconciled = cases.map((entry) => terminalRequested ? {
      ...entry, traceStatus: entry.status, terminal: bindings.get(entry.id) ?? null,
      status: bindings.get(entry.id)?.status ?? (entry.status === "failed" ? "failed" : "unknown"),
    } : ({ ...entry, status: entry.status === "failed" ? "failed" : allNodeCasesPassed(counters) ? "passed" : "unknown" }))
    ensure(domObservation.limits.every((limit) => limit.caseId === null || cases.some((row) => row.id === limit.caseId)), "DOM observation limit binding")
    return { cases: reconciled, assertionCount: cases.reduce((sum, entry) => sum + entry.assertionCount, 0), domConditionCallCount: cases.reduce((sum, entry) => sum + entry.domConditionCallCount, 0), domObservation, testOutcomes, artifactPaths }
  } catch {
    return { cases: [], assertionCount: null, domConditionCallCount: null, domObservation: null, testOutcomes: terminalRequested ? emptyTestOutcomes() : null, artifactPaths }
  }
}

function terminalSummaryMatches(profile, counters) {
  return profile?.nodeVersion === NODE_TEST_OUTCOME_PIN && profile.completed === true && profile.rows.length === counters.tests
    && profile.rows.filter((row) => row.skip).length === counters.skipped && profile.rows.filter((row) => row.todo).length === counters.todo
    && profile.rows.filter((row) => row.event === "test:pass" && !row.skip && !row.todo).length === counters.pass
    && profile.rows.filter((row) => row.event === "test:fail" && !row.skip && !row.todo && !row.timeout).length === counters.fail
    && profile.rows.filter((row) => row.timeout).length <= counters.cancelled
}
function terminalBindings(cases, profile, counters) {
  const bindings = new Map(), counts = new Map(), terminals = new Map()
  if (!terminalSummaryMatches(profile, counters)) return bindings
  for (const row of cases) counts.set(row.matchKey, (counts.get(row.matchKey) ?? 0) + 1)
  for (const row of profile.rows) terminals.set(row.matchKey, terminals.has(row.matchKey) ? null : row)
  for (const row of cases) {
    const terminal = terminals.get(row.matchKey)
    if (counts.get(row.matchKey) === 1 && terminal?.file === row.file && terminal.nesting === row.nesting) bindings.set(row.id, terminal)
  }
  return bindings
}

const allNodeCasesPassed = (counters) => counters.tests > 0 && counters.pass === counters.tests
  && [counters.fail, counters.cancelled, counters.skipped, counters.todo].every((count) => count === 0)

// Raw calls stay on their original rows. Containers prove children, never duplicate calls.
function nodeAssertionProofs(cases, allowDom = false) {
  const rows = new Map(), children = new Map(), proofs = new Map()
  for (const row of cases) {
    ensure(digest(row.id) && nullable(row.parentId, digest) && integer(row.nesting)
      && typeof row.completed === "boolean" && string(row.file) && !rows.has(row.id), "node hierarchy values")
    rows.set(row.id, row); children.set(row.id, [])
  }
  for (const row of cases) {
    if (row.parentId === null) continue
    const parent = rows.get(row.parentId)
    ensure(parent && parent.file === row.file && parent.nesting < row.nesting, "node hierarchy parent")
    children.get(parent.id).push(row)
  }
  for (const row of [...cases].sort((a, b) => b.nesting - a.nesting)) {
    const descendants = children.get(row.id)
    const ready = row.completed && row.status === "passed" && row.traceStatus !== "failed" && descendants.every((child) => proofs.get(child.id) !== "unknown")
    proofs.set(row.id, ready ? row.assertionCount > 0 ? "own-assertion" : allowDom && row.domConditionCallCount > 0 ? "condition-call" : descendants.length > 0 ? "children" : "unknown" : "unknown")
  }
  return proofs
}

function unknownNodeAssertionEvidence(execution) {
  if (!allNodeCasesPassed(execution.counters) || execution.cases.length !== execution.counters.tests) return true
  if (execution.testOutcomes != null && !terminalSummaryMatches(execution.testOutcomes, execution.counters)) return true
  if (!execution.cases.every((row) => Object.hasOwn(row, "parentId"))) return execution.cases.some((row) => row.status !== "passed" || row.assertionCount === 0)
  return [...nodeAssertionProofs(execution.cases, execution.domObservation.kind === "playwright-page-wait-api-start").values()].includes("unknown")
}

export function testEvidencePath(value, root = REPO_ROOT) {
  const relative = path.relative(root, path.resolve(root, value)).replaceAll("\\", "/")
  return relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)
    ? `[external]/${sha256(process.platform === "win32" ? path.resolve(root, value).toLowerCase() : path.resolve(root, value))}` : relative || "."
}
const relativeEvidencePath = testEvidencePath

function fileIdentity(file, root = REPO_ROOT) {
  let digest = null
  try { digest = sha256(readFileSync(path.resolve(root, file))) } catch { /* absence is recorded */ }
  return { path: relativeEvidencePath(file, root), sha256: digest }
}

export function captureTestFileIdentities(files, root = REPO_ROOT) {
  return files.map((file) => fileIdentity(file, root))
}

/** Snapshot the existing census and reviewed source; never maintain a second inventory. */
export function collectTestRunSource({ root = REPO_ROOT, base = null, policyPaths = POLICY_PATHS, inventoryPaths = INVENTORY_PATHS, inputPaths = [] } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim()
  const commit = git("rev-parse", "HEAD")
  if (base !== null && (!/^[a-f0-9]{40}$/u.test(base) || git("rev-parse", `${base}^{commit}`) !== base)) {
    throw new Error("receipt source base must be one exact Git commit SHA")
  }
  const files = enumerateTestFiles(root)
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean)
  const policies = policyPaths.map((file) => fileIdentity(file, root))
  const inventory = inventoryPaths.map((file) => fileIdentity(file, root))
  let declaredPackages = {}
  try { declaredPackages = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")).packages ?? {} } catch { /* unavailable lock */ }
  const installed = INSTALLED_PACKAGES.map(([name, entrypoint]) => {
    const manifestPath = path.join("node_modules", name, "package.json")
    let version = null
    try { version = JSON.parse(readFileSync(path.join(root, manifestPath), "utf8")).version ?? null } catch { /* absent package */ }
    const declaredVersion = declaredPackages[`node_modules/${name}`]?.version ?? null
    return { name, version, declaredVersion, matchesDeclared: version !== null && declaredVersion !== null ? version === declaredVersion : null, manifest: fileIdentity(manifestPath, root), entrypoint: fileIdentity(path.join("node_modules", name, entrypoint), root) }
  })
  try {
    const core = resolvePlaywrightCore(root)
    const version = JSON.parse(readFileSync(core.manifestPath, "utf8")).version
    const logicalDirectory = path.join(root, "node_modules/playwright", path.relative(path.dirname(createRequire(path.join(root, "package.json")).resolve("playwright/package.json")), path.dirname(core.manifestPath)))
    const declaredVersion = declaredPackages[path.relative(root, logicalDirectory).replaceAll("\\", "/")]?.version ?? null
    installed.push({ name: "playwright-core", version, declaredVersion, matchesDeclared: declaredVersion === null ? null : version === declaredVersion, manifest: fileIdentity(core.manifestPath, root), entrypoint: fileIdentity(core.implementationPath, root) })
  } catch { /* unavailable DOM dependency stays outside supported observation */ }
  const source = {
    capturedAt: new Date().toISOString(), rootSha256: sha256(path.resolve(root)), commit, tree: git("rev-parse", "HEAD^{tree}"), base,
    reviewedSurface: buildReviewedSurfaceIdentity({ rootDir: root, classifiedTestFiles: [...files, ...untracked] }),
    selectedInputs: inputPaths.map((file) => fileIdentity(file, root)),
    gitStatusSha256: sha256(git("status", "--porcelain=v1", "-z")),
    policyDigest: sha256(JSON.stringify(policies)), inventoryDigest: sha256(JSON.stringify({ inventory, files })),
    policies, inventory, census: { fileCount: files.length, pathsSha256: sha256(JSON.stringify(files)) },
    platform: { name: process.platform, arch: process.arch, release: os.release() },
    tools: { node: { version: process.version, executable: fileIdentity(process.execPath, root) }, git: { version: git("--version") }, parser: fileIdentity("scripts/super-regression/lib/exec.mjs", root), assertionObserver: fileIdentity(ASSERTION_OBSERVER, root) },
    dependencies: { declaredLock: fileIdentity("package-lock.json", root), installed },
  }
  sourceScopes.set(source, { root, base, policyPaths: [...policyPaths], inventoryPaths: [...inventoryPaths], inputPaths: [...inputPaths] })
  return freezeSnapshot(source)
}

export function captureTestRunSourceAfter(source) {
  const scope = sourceScopes.get(source)
  return scope ? collectTestRunSource(scope) : null
}

function sourceIdentity(source) {
  if (!source) return null
  const { capturedAt: _time, gitStatusSha256: _status, ...identity } = source
  return sha256(JSON.stringify(identity))
}

export function testRunSourceStability(source, sourceAfter) {
  return sourceAfter ? sourceIdentity(source) === sourceIdentity(sourceAfter) : null
}
const sourceStability = testRunSourceStability
const observedCheckPolicy = (assertionKind, profile) => assertionKind === "playwright-expect" ? "playwright-expect"
  : profile.kind === "none" ? "node-only" : "node-or-supported-dom-condition-calls"

/** Do not pass Node's parent-test marker into a new, intentional test runner. */
export function testChildEnvironment(env = process.env) {
  const result = { ...env }
  delete result.NODE_TEST_CONTEXT
  return result
}

/** Record only measured process facts. Raw diagnostics, titles and env values never enter a receipt. */
export function recordTestExecution({
  files, command, args, cwd = REPO_ROOT, env = process.env, child = {},
  startedAt, endedAt, output = "", outputTruncated = false, attribution = "aggregate",
  cases = [], assertionCount = null, assertionKind = "none", evidenceComplete = null,
  domConditionCallCount = 0, domObservation = emptyDomObservation(), testOutcomes = null,
  sourceScope = null,
  termination = null,
  fileIdentities = files.map((file) => fileIdentity(file, cwd)),
}) {
  const observedOutput = output ?? ""
  const counters = parseTapCounters(observedOutput)
  const observedCounters = new Set(observedOutput.split("\n").map((line) => TAP_COUNTER.exec(line.trim())?.[1]).filter(Boolean))
  const summaryPresent = ["tests", "pass", "fail", "cancelled", "skipped", "todo"].every((counter) => observedCounters.has(counter))
  const timedOut = child.timedOut === true || child.error?.code === "ETIMEDOUT"
  const exitCode = child.status ?? child.exitCode ?? null
  const status = "unknown"
  const complete = !timedOut && !child.error && !outputTruncated
    && (summaryPresent || evidenceComplete === true)
  const failure = firstFailure(observedOutput)
  const nodeProofs = assertionKind === "node-builtin-methods" && cases.some((entry) => Object.hasOwn(entry, "parentId")) ? nodeAssertionProofs(cases, domObservation.kind === "playwright-page-wait-api-start") : null
  const measured = {
    command: {
      executable: fileIdentity(command, cwd), args: args.map((arg) => path.isAbsolute(arg) || files.includes(arg) ? relativeEvidencePath(arg, cwd) : arg),
      cwd: relativeEvidencePath(cwd), cwdSha256: sha256(path.resolve(cwd)), argvSha256: sha256(JSON.stringify([command, ...args])), files: fileIdentities,
      environmentSha256: sha256(JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)))),
      nodeOptionsSha256: sha256(env.NODE_OPTIONS ?? ""), preserveSymlinks: /(?:^|\s)--preserve-symlinks(?:\s|$)/u.test(env.NODE_OPTIONS ?? ""),
    },
    startedAt, endedAt, durationMs: Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)),
    exitCode, signal: child.signal ?? null,
    error: child.error ? { name: child.error.name ?? "Error", code: child.error.code ?? null, messageSha256: sha256(child.error.message ?? "") } : null,
    timedOut, termination, status, complete, counters, counterSummaryComplete: summaryPresent, caseEvidenceComplete: evidenceComplete === true, assertionCount, assertionKind, domConditionCallCount, domObservation, testOutcomes,
    sourceConfiguration: sourceScope === null ? null : sourceConfiguration(env),
    checkPolicy: observedCheckPolicy(assertionKind, domObservation), attribution,
    files: files.map((file) => ({ path: relativeEvidencePath(file, cwd), status: attribution === "file" && files.length === 1 ? status : "unknown" })),
    cases: cases.map((entry) => ({
      id: /^[\w-]{1,200}$/u.test(entry.id ?? "") ? entry.id : sha256(String(entry.id ?? "")),
      retry: entry.retry ?? 0, status: entry.status === "timedOut" ? "timed-out" : entry.status,
      assertionCount: entry.assertionCount,
      domConditionCallCount: entry.domConditionCallCount ?? 0,
      file: entry.file ?? (files.length === 1 ? relativeEvidencePath(files[0], cwd) : null),
      ...(assertionKind === "node-builtin-methods" && Object.hasOwn(entry, "parentId") ? {
        parentId: entry.parentId, nesting: entry.nesting, completed: entry.completed,
        checkProof: nodeProofs.get(entry.id),
        ...(Object.hasOwn(entry, "matchKey") ? { matchKey: entry.matchKey, traceStatus: entry.traceStatus, terminal: entry.terminal } : {}),
      } : {}),
    })),
    firstFailureSha256: failure ? sha256(JSON.stringify(failure))
      : cases.some((entry) => entry.status === "failed" || entry.traceStatus === "failed") ? sha256(JSON.stringify(cases.find((entry) => entry.status === "failed" || entry.traceStatus === "failed"))) : null,
    outputSha256: output === null ? null : sha256(output), outputTruncated,
  }
  measured.status = observedExecutionStatus(measured)
  for (const file of measured.files) file.status = attribution === "file" && files.length === 1 ? measured.status : "unknown"
  return measured
}

export function describeTestExecution(execution, { requireAssertions = true } = {}) {
  if (execution.status === "passed" && requireAssertions) {
    // Historical flag name: the explicit DOM variant requires supported check calls.
    if (execution.assertionKind === "node-builtin-methods") return unknownNodeAssertionEvidence(execution) ? "unknown" : "passed"
    if (execution.assertionCount === null) return "unknown"
    if (execution.assertionCount === 0) return execution.assertionKind === "node-builtin-methods" ? "unknown" : "not-run"
    if (execution.cases?.some((entry) => entry.assertionCount === 0)) return "unknown"
  }
  return execution.status
}

function derivedVerdict(execution, selection, sourceStable = null) {
  const statuses = execution.map((entry) => describeTestExecution(entry, selection))
  if (statuses.includes("timed-out")) return "timed-out"
  if (statuses.includes("failed") || execution.some((entry) => entry.cases.some((attempt) => attempt.status === "failed"))) return "failed"
  if (statuses.includes("not-run") || execution.length === 0) return "not-run"
  if (statuses.includes("unknown")) return "unknown"
  if (statuses.includes("skipped")) return "skipped"
  if (sourceStable !== true) return "unknown"
  if (execution.some((entry) => !entry.complete)) return "unknown"
  const observed = new Set(execution.flatMap((entry) => entry.files.map((file) => file.path)))
  return selection.plannedFiles.every((file) => observed.has(file)) ? "passed" : "not-run"
}

function derivedCompleted(execution, selection, sourceStable = null) {
  const observed = new Set(execution.flatMap((entry) => entry.files.map((file) => file.path)))
  return sourceStable === true && execution.length > 0 && execution.every((entry) => entry.complete)
    && selection.plannedFiles.every((file) => observed.has(file))
}

function artifactIdentity(file) {
  const stat = statSync(file)
  if (!stat.isFile()) throw new Error("receipt artifacts must be original files")
  return { path: relativeEvidencePath(file), sha256: sha256(readFileSync(file)), bytes: stat.size, createdAt: stat.birthtime.toISOString(), modifiedAt: stat.mtime.toISOString() }
}

export function createTestRunReceipt({ source = null, sourceAfter = null, selection, results = [], artifactPaths = [] }) {
  source ??= results[0]?.source ?? collectTestRunSource()
  sourceAfter ??= results.at(-1)?.sourceAfter ?? null
  artifactPaths = [...artifactPaths, ...results.flatMap((result) => result.artifactPaths ?? [])]
  const artifacts = [...new Set(artifactPaths)].map(artifactIdentity)
  const selected = {
    mode: selection.mode, reason: selection.reason,
    plannedFiles: selection.plannedFiles.map((file) => relativeEvidencePath(file)),
    requireAssertions: selection.requireAssertions !== false,
    sourceScope: selection.sourceScope ?? results[0]?.sourceScope ?? null,
  }
  const commands = []
  const execution = results.map((result, index) => {
    const measured = result.execution ?? result
    const { command, ...facts } = measured
    commands.push(command)
    return { commandIndex: index, ...facts }
  })
  const missing = []
  const sourceStable = sourceStability(source, sourceAfter)
  if (sourceStable !== true) missing.push({ kind: sourceStable === false ? "source-drift" : "source-stability-unverified", file: null, reason: sourceStable === false ? "source or observed dependency bytes changed during the run" : "no matching final source observation" })
  for (const entry of execution) {
    for (const file of entry.files) {
      if (!entry.complete) missing.push({ kind: "not-run", file: file.path, reason: "execution not proven after incomplete batch" })
      if (file.status === "unknown") missing.push({ kind: "unknown-file-attribution", file: file.path, reason: "aggregate output does not prove a per-file result" })
      if (["skipped", "not-run", "timed-out"].includes(entry.status)) missing.push({ kind: entry.status, file: file.path, reason: entry.status })
    }
    if (entry.assertionCount === null || (entry.assertionKind === "node-builtin-methods" && unknownNodeAssertionEvidence(entry))) missing.push({ kind: "unknown-assertion-attribution", file: null, reason: "no reconciled own supported-check or descendant-leaf proof; callable/custom checks, unsupported DOM checks and mixed terminal outcomes remain unobserved" })
    for (const limit of entry.domObservation.limits) missing.push({ kind: "unsupported-dom-observation", file: entry.cases.find((row) => row.id === limit.caseId)?.file ?? null, reason: limit.kind })
    if (entry.termination?.boundedOut || entry.termination?.fallbackAttempted || entry.termination?.errorCode) missing.push({ kind: "unknown-process-containment", file: null, reason: "tree termination failed or cleanup was bounded; process close alone does not prove descendant containment" })
    if (entry.outputSha256 === null || !artifacts.some((artifact) => artifact.sha256 === entry.outputSha256)) {
      missing.push({ kind: "stdout-log-not-retained", file: null, reason: entry.outputSha256 === null
        ? "stdout was inherited and not captured; no original log or output digest is available"
        : "no retained original artifact matches the measured output digest" })
    }
  }
  const observed = new Set(execution.flatMap((entry) => entry.files.map((file) => file.path)))
  for (const file of selected.plannedFiles) {
    if (!observed.has(file)) missing.push({ kind: "not-run", file, reason: "planned file has no execution record" })
  }
  const receipt = {
    schema: TEST_RUN_RECEIPT_SCHEMA, source, sourceAfter, sourceStable, selection: selected, commands, execution, missing,
    artifacts,
    completed: derivedCompleted(execution, selected, sourceStable),
    verdict: derivedVerdict(execution, selected, sourceStable),
    sourceQualification: null,
  }
  receipt.sourceQualification = deriveSourceQualification(receipt)
  receipt.receiptSha256 = sha256(JSON.stringify(receipt))
  validateTestRunReceipt(receipt)
  return receipt
}

function closed(record, keys, label) {
  if (!record || typeof record !== "object" || Array.isArray(record)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(record))) throw new Error(`invalid receipt ${label}`)
  const unknown = Reflect.ownKeys(record).filter((key) => !keys.includes(key))
  if (unknown.length) throw new Error(`unknown receipt ${label} field: ${unknown.join(", ")}`)
  if (keys.some((key) => !Object.hasOwn(record, key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(record, key), "value"))) throw new Error(`missing own receipt ${label} field`)
}

const string = (value) => typeof value === "string"
const integer = (value) => Number.isSafeInteger(value) && value >= 0
const digest = (value) => string(value) && /^[a-f0-9]{64}$/u.test(value)
const timestamp = (value) => string(value) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) && Number.isFinite(Date.parse(value))
const nullable = (value, check) => value === null || check(value)
function ensure(condition, field) { if (!condition) throw new Error(`invalid receipt ${field}`) }
function validateDomObservation(profile) {
  closed(profile, ["kind", "importDurationMs", "core", "limits"], "DOM observation")
  ensure(["none", "unsupported", "playwright-page-wait-api-start"].includes(profile.kind)
    && nullable(profile.importDurationMs, (value) => Number.isFinite(value) && value >= 0) && Array.isArray(profile.limits), "DOM observation values")
  if (profile.core !== null) {
    closed(profile.core, ["version", "manifestSha256", "implementationSha256"], "DOM core")
    ensure(string(profile.core.version) && digest(profile.core.manifestSha256) && digest(profile.core.implementationSha256), "DOM core values")
  }
  if (profile.kind === "none") ensure(profile.core === null && profile.importDurationMs === 0 && profile.limits.length === 0, "disabled DOM observation")
  if (profile.kind === "playwright-page-wait-api-start") ensure(profile.core?.version === DOM_CONDITION_CORE.version
    && profile.core?.implementationSha256 === DOM_CONDITION_CORE.implementationSha256 && profile.importDurationMs !== null, "pinned DOM observation")
  for (const limit of profile.limits) {
    closed(limit, ["kind", "caseId"], "DOM observation limit")
    ensure(["existing-caller-logger", "unsupported-launch-options", "unsupported-core", "unsupported-dom-import", "missing-dom-observation"].includes(limit.kind)
      && nullable(limit.caseId, digest), "DOM limit values")
  }
}
function validateSourceScope(scope) {
  closed(scope, ["declaration", "catalog", "declarationSha256"], "source scope")
  identity(scope.catalog)
  closed(scope.declaration, ["id", "platform", "purpose", "deferredExistingCases"], "source scope declaration")
  const declaration = scope.declaration
  ensure(scope.catalog.path === SOURCE_SCOPE_CATALOG && digest(scope.catalog.sha256) && declaration.id === AUTOMATIC_SOURCE_SCOPE
    && declaration.platform === "win32" && string(declaration.purpose) && Array.isArray(declaration.deferredExistingCases) && declaration.deferredExistingCases.length === 3
    && scope.declarationSha256 === SOURCE_SCOPE_POLICY_PIN && sha256(JSON.stringify(declaration)) === SOURCE_SCOPE_POLICY_PIN, "reviewed source scope policy pin")
  for (const item of declaration.deferredExistingCases) {
    closed(item, ["scenarioId", "file", "nameSha256", "skipReasonSha256", "sourceSha256", "requiredDisabledLiveFlag"], "source deferral")
    ensure(string(item.scenarioId) && string(item.file) && [item.nameSha256, item.skipReasonSha256, item.sourceSha256].every(digest)
      && (item.requiredDisabledLiveFlag === null || LIVE_SOURCE_FLAGS.includes(item.requiredDisabledLiveFlag)), "source deferral facts")
  }
}
export function deriveSourceQualification(receipt) {
  const scope = receipt.selection.sourceScope
  if (scope === null) return null
  validateSourceScope(scope)
  const blocked = new Set(), deferredCases = [], proofs = [], files = []
  let failed = false
  const block = (reason) => blocked.add(reason)
  if (receipt.sourceStable !== true || !receipt.completed) block("source-or-execution-incomplete")
  if (!receipt.selection.requireAssertions) block("required-checks-disabled")
  if (receipt.source.platform.name !== "win32" || receipt.sourceAfter?.platform.name !== "win32") block("unsupported-platform")
  for (const snapshot of [receipt.source, receipt.sourceAfter]) {
    if (!snapshot?.policies.some((item) => item.path === scope.catalog.path && item.sha256 === scope.catalog.sha256)) block("policy-drift")
  }
  let qualifiedCaseCount = 0
  const seenFiles = new Set()
  for (const execution of receipt.execution) {
    const command = receipt.commands[execution.commandIndex]
    if (["failed", "timed-out"].includes(execution.status) || execution.cases.some((row) => row.status === "failed" || row.status === "timed-out" || row.traceStatus === "failed")) failed = true
    const config = execution.sourceConfiguration
    if (!config?.observeDomConditions || !config?.observeTestOutcomes || config.flags.some((flag) => flag.enabled)) block("unsafe-or-unrecorded-configuration")
    if (execution.domObservation.kind !== "playwright-page-wait-api-start" || !execution.complete || !execution.counterSummaryComplete
      || !terminalSummaryMatches(execution.testOutcomes, execution.counters) || execution.cases.length !== execution.counters.tests) block("incomplete-case-evidence")
    if (execution.assertionCount === null || execution.domConditionCallCount === null) block("raw-check-counts-unavailable")
    if (command.executable.sha256 !== receipt.source.tools.node.executable.sha256 || receipt.source.tools.node.version !== NODE_TEST_OUTCOME_PIN) block("tool-drift")
    if (execution.domObservation.limits.length || execution.termination?.boundedOut || execution.termination?.fallbackAttempted || execution.termination?.errorCode || execution.outputTruncated) block("observation-or-containment-gap")
    if (!execution.outputSha256 || !receipt.artifacts.some((item) => item.sha256 === execution.outputSha256)) block("original-output-missing")
    try { validateTestOutcomes(execution.testOutcomes) } catch { block("invalid-terminal-evidence") }
    const bindings = terminalBindings(execution.cases, execution.testOutcomes, execution.counters)
    if (bindings.size !== execution.cases.length) block("ambiguous-terminal-binding")
    if (execution.cases.some((row) => JSON.stringify(row.terminal) !== JSON.stringify(bindings.get(row.id) ?? null)
      || row.status !== bindings.get(row.id)?.status)) block("raw-terminal-outcome-unresolved")
    const localDeferred = new Set(), children = new Map(execution.cases.map((row) => [row.id, []])), localProofs = new Map()
    for (const row of execution.cases) {
      if (row.parentId !== null) children.get(row.parentId)?.push(row)
      if (row.status !== "skipped") continue
      const definition = scope.declaration.deferredExistingCases.find((item) => item.file === row.file && item.nameSha256 === row.terminal?.nameSha256 && item.skipReasonSha256 === row.terminal?.skipReasonSha256)
      const before = receipt.source.selectedInputs.find((item) => item.path === row.file)?.sha256
      const after = receipt.sourceAfter?.selectedInputs.find((item) => item.path === row.file)?.sha256
      const invoked = command.files.find((item) => item.path === row.file)?.sha256
      if (!definition || before !== definition.sourceSha256 || after !== definition.sourceSha256 || invoked !== definition.sourceSha256
        || !row.terminal?.skip || row.terminal.todo || row.terminal.expectFailure) { block("unexpected-or-stale-skip"); continue }
      localDeferred.add(row.id)
      deferredCases.push({ caseId: row.id, file: row.file, scenarioId: definition.scenarioId, skipReasonSha256: definition.skipReasonSha256 })
    }
    for (const row of [...execution.cases].sort((a, b) => b.nesting - a.nesting)) {
      const descendants = children.get(row.id)
      const active = descendants.filter((child) => !localDeferred.has(child.id))
      let proof = "unknown"
      if (localDeferred.has(row.id)) proof = "deferred-existing-case"
      else if (row.status === "passed" && row.completed && row.traceStatus !== "failed" && bindings.has(row.id)
        && active.every((child) => localProofs.get(child.id) !== "unknown")) {
        proof = row.assertionCount > 0 ? "own-assertion" : row.domConditionCallCount > 0 ? "condition-call" : active.length > 0 ? "active-descendants" : "unknown"
      }
      localProofs.set(row.id, proof)
      proofs.push({ caseId: row.id, file: row.file, proof })
      if (proof === "unknown") block("required-case-unqualified")
      else if (proof !== "deferred-existing-case") qualifiedCaseCount++
    }
    for (const file of command.files) {
      seenFiles.add(file.path)
      const rows = execution.cases.filter((row) => row.file === file.path), active = rows.filter((row) => !localDeferred.has(row.id))
      const before = receipt.source.selectedInputs.find((item) => item.path === file.path)?.sha256
      const after = receipt.sourceAfter?.selectedInputs.find((item) => item.path === file.path)?.sha256
      const qualified = active.length > 0 && rows.length > 0 && rows.every((row) => bindings.has(row.id))
        && active.every((row) => localProofs.get(row.id) !== "unknown") && file.sha256 !== null && before === file.sha256 && after === file.sha256
      if (!qualified) block("file-source-or-scoped-proof-incomplete")
      files.push({ path: file.path, status: qualified ? "qualified-source" : "unknown", caseCount: rows.length, eligibleCaseCount: active.length, deferredCount: rows.length - active.length, attribution: "complete-terminal-binding" })
    }
  }
  if (!receipt.selection.plannedFiles.every((file) => seenFiles.has(file)) || qualifiedCaseCount === 0) block("zero-or-missing-eligible-checks")
  return { status: failed ? "failed" : blocked.size ? "unknown" : "qualified-source", scopeId: scope.declaration.id, qualifiedCaseCount, deferredCases, proofs, files, blockers: [...blocked].sort() }
}
export function assertFullTestRunReceipt(receipt) {
  validateTestRunReceipt(receipt)
  if (receipt.selection.sourceScope !== null) throw new Error("source-only qualification cannot authorize full release")
  if (receipt.verdict !== "passed" || !receipt.completed || receipt.sourceStable !== true) throw new Error("full test receipt is not passed")
  return true
}
function validateTestOutcomes(profile) {
  closed(profile, ["schema", "nodeVersion", "completed", "rows", "sha256"], "test outcomes")
  ensure(profile.schema === "codevalanche.test-outcomes@1" && nullable(profile.nodeVersion, string)
    && nullable(profile.completed, (value) => typeof value === "boolean") && Array.isArray(profile.rows) && nullable(profile.sha256, digest), "test outcome header")
  if (profile.sha256 !== null) {
    const { sha256: _digest, ...body } = profile
    ensure(profile.sha256 === sha256(`${JSON.stringify(body)}\n`), "terminal original byte digest")
  } else ensure(profile.nodeVersion === null && profile.completed === null && profile.rows.length === 0, "missing terminal evidence")
  for (const row of profile.rows) {
    closed(row, ["file", "nameSha256", "nesting", "matchKey", "event", "testId", "testNumber", "skip", "todo", "expectFailure", "skipReasonSha256", "todoReasonSha256", "timeout", "status"], "terminal row")
    ensure(nullable(row.file, string) && nullable(row.nameSha256, digest) && integer(row.nesting) && digest(row.matchKey)
      && row.matchKey === testOutcomeMatchKey(row.file, row.nameSha256, row.nesting) && ["test:pass", "test:fail"].includes(row.event)
      && nullable(row.testId, integer) && nullable(row.testNumber, integer)
      && [row.skip, row.todo, row.expectFailure, row.timeout].every((value) => typeof value === "boolean")
      && nullable(row.skipReasonSha256, digest) && nullable(row.todoReasonSha256, digest)
      && (!row.timeout || row.event === "test:fail") && row.status === terminalOutcomeStatus(row), "terminal facts")
  }
}
function identity(record) {
  closed(record, ["path", "sha256"], "identity")
  ensure(string(record.path) && record.path.length > 0 && !path.isAbsolute(record.path) && !record.path.split("/").includes("..") && nullable(record.sha256, digest), "identity value")
}
function validateSource(source) {
  closed(source, ["capturedAt", "rootSha256", "commit", "tree", "base", "reviewedSurface", "selectedInputs", "gitStatusSha256", "policyDigest", "inventoryDigest", "policies", "inventory", "census", "platform", "tools", "dependencies"], "source")
  const commit = (value) => string(value) && /^[a-f0-9]{40}$/u.test(value)
  ensure(timestamp(source.capturedAt) && commit(source.commit) && commit(source.tree) && nullable(source.base, commit), "source scalars")
  for (const key of ["rootSha256", "gitStatusSha256", "policyDigest", "inventoryDigest"]) ensure(digest(source[key]), key)
  closed(source.reviewedSurface, ["schema", "fileCount", "pathsSha256", "sha256"], "reviewedSurface")
  ensure(source.reviewedSurface.schema === "codevalanche.super-regression.reviewed-surface@1" && integer(source.reviewedSurface.fileCount) && digest(source.reviewedSurface.pathsSha256) && digest(source.reviewedSurface.sha256), "reviewedSurface values")
  closed(source.census, ["fileCount", "pathsSha256"], "census")
  ensure(integer(source.census.fileCount) && digest(source.census.pathsSha256), "census values")
  closed(source.platform, ["name", "arch", "release"], "platform")
  ensure(Object.values(source.platform).every(string), "platform values")
  closed(source.tools, ["node", "git", "parser", "assertionObserver"], "tools")
  closed(source.tools.node, ["version", "executable"], "node")
  closed(source.tools.git, ["version"], "git")
  ensure(string(source.tools.node.version) && string(source.tools.git.version), "tool versions")
  closed(source.dependencies, ["declaredLock", "installed"], "dependencies")
  ensure([source.policies, source.inventory, source.selectedInputs, source.dependencies.installed].every(Array.isArray), "source arrays")
  for (const record of [...source.policies, ...source.inventory, ...source.selectedInputs, source.tools.node.executable, source.tools.parser, source.tools.assertionObserver, source.dependencies.declaredLock]) identity(record)
  for (const record of source.dependencies.installed) {
    closed(record, ["name", "version", "declaredVersion", "matchesDeclared", "manifest", "entrypoint"], "installed package")
    ensure(string(record.name) && nullable(record.version, string) && nullable(record.declaredVersion, string)
      && record.matchesDeclared === (record.version !== null && record.declaredVersion !== null ? record.version === record.declaredVersion : null), "installed values")
    identity(record.manifest); identity(record.entrypoint)
  }
}

function observedExecutionStatus(entry) {
  if (entry.timedOut || entry.error?.code === "ETIMEDOUT") return "timed-out"
  if (entry.error) return "not-run"
  if (entry.cases.some((item) => item.status === "timed-out")) return "timed-out"
  if (entry.exitCode !== 0 || entry.counters.fail > 0 || entry.counters.cancelled > 0 || entry.cases.some((item) => item.status === "failed" || item.traceStatus === "failed")) return "failed"
  if (entry.counterSummaryComplete) {
    if (entry.counters.tests === 0) return "not-run"
    return isVacuous(entry.counters, 0, false) ? "skipped" : "passed"
  }
  if (!entry.caseEvidenceComplete || entry.cases.length === 0) return "not-run"
  if (entry.cases.some((item) => item.status === "skipped")) return "skipped"
  if (entry.cases.some((item) => item.status !== "passed")) return "not-run"
  return entry.cases.some((item) => item.assertionCount === 0) ? "not-run" : "passed"
}

/** Closed, hash-bound wire shape; the verdict is always recomputed from observations. */
export function validateTestRunReceipt(receipt) {
  closed(receipt, ["schema", "source", "sourceAfter", "sourceStable", "selection", "commands", "execution", "missing", "artifacts", "completed", "verdict", "sourceQualification", "receiptSha256"], "root")
  if (receipt.schema !== TEST_RUN_RECEIPT_SCHEMA) throw new Error("invalid receipt schema")
  closed(receipt.selection, ["mode", "reason", "plannedFiles", "requireAssertions", "sourceScope"], "selection")
  if (receipt.selection.sourceScope !== null) validateSourceScope(receipt.selection.sourceScope)
  if (!Array.isArray(receipt.selection.plannedFiles) || receipt.selection.plannedFiles.some((file) => typeof file !== "string")
      || typeof receipt.selection.mode !== "string" || typeof receipt.selection.reason !== "string"
      || typeof receipt.selection.requireAssertions !== "boolean"
      || [receipt.commands, receipt.execution, receipt.missing, receipt.artifacts].some((value) => !Array.isArray(value))) throw new Error("invalid receipt arrays or selection")
  validateSource(receipt.source)
  if (receipt.sourceAfter !== null) validateSource(receipt.sourceAfter)
  ensure(receipt.sourceStable === sourceStability(receipt.source, receipt.sourceAfter), "source stability")
  for (const command of receipt.commands) {
    closed(command, ["executable", "args", "cwd", "cwdSha256", "argvSha256", "files", "environmentSha256", "nodeOptionsSha256", "preserveSymlinks"], "command")
    ensure(Array.isArray(command.args) && command.args.every(string) && string(command.cwd) && Array.isArray(command.files)
      && [command.cwdSha256, command.argvSha256, command.environmentSha256, command.nodeOptionsSha256].every(digest) && typeof command.preserveSymlinks === "boolean", "command values")
    ensure(command.cwdSha256 === receipt.source.rootSha256, "command source root binding")
    for (const record of [command.executable, ...command.files]) identity(record)
    ensure(command.files.every((record) => command.args.includes(record.path)), "command planned file arguments")
  }
  for (const entry of receipt.execution) {
    closed(entry, ["commandIndex", "startedAt", "endedAt", "durationMs", "exitCode", "signal", "error", "timedOut", "termination", "status", "complete", "counters", "counterSummaryComplete", "caseEvidenceComplete", "assertionCount", "assertionKind", "domConditionCallCount", "domObservation", "testOutcomes", "sourceConfiguration", "checkPolicy", "attribution", "files", "cases", "firstFailureSha256", "outputSha256", "outputTruncated"], "execution")
    if (!STATUSES.has(entry.status) || !Number.isInteger(entry.commandIndex) || !receipt.commands[entry.commandIndex]
        || !timestamp(entry.startedAt) || !timestamp(entry.endedAt)
        || entry.durationMs !== Math.max(0, Date.parse(entry.endedAt) - Date.parse(entry.startedAt))
        || typeof entry.complete !== "boolean" || typeof entry.timedOut !== "boolean"
        || (entry.assertionCount !== null && (!Number.isInteger(entry.assertionCount) || entry.assertionCount < 0))) throw new Error("invalid receipt execution")
    closed(entry.counters, ["tests", "pass", "fail", "cancelled", "skipped", "todo"], "counters")
    ensure(Object.values(entry.counters).every(integer) && nullable(entry.exitCode, (value) => Number.isSafeInteger(value))
      && nullable(entry.signal, string) && typeof entry.outputTruncated === "boolean" && typeof entry.counterSummaryComplete === "boolean" && typeof entry.caseEvidenceComplete === "boolean"
      && ["none", "node-builtin-methods", "playwright-expect"].includes(entry.assertionKind)
      && ["file", "aggregate"].includes(entry.attribution) && Array.isArray(entry.files) && Array.isArray(entry.cases)
      && nullable(entry.firstFailureSha256, digest) && nullable(entry.outputSha256, digest), "execution scalars")
    validateDomObservation(entry.domObservation)
    if (entry.sourceConfiguration !== null) {
      closed(entry.sourceConfiguration, ["observeDomConditions", "observeTestOutcomes", "flags"], "source configuration")
      ensure(typeof entry.sourceConfiguration.observeDomConditions === "boolean" && typeof entry.sourceConfiguration.observeTestOutcomes === "boolean"
        && Array.isArray(entry.sourceConfiguration.flags) && entry.sourceConfiguration.flags.length === LIVE_SOURCE_FLAGS.length, "source configuration facts")
      entry.sourceConfiguration.flags.forEach((flag, index) => {
        closed(flag, ["name", "enabled"], "source live flag")
        ensure(flag.name === LIVE_SOURCE_FLAGS[index] && typeof flag.enabled === "boolean", "safe source flag facts")
      })
    }
    if (entry.testOutcomes !== null) {
      validateTestOutcomes(entry.testOutcomes)
      ensure(entry.assertionKind === "node-builtin-methods" && (entry.testOutcomes.sha256 === null || receipt.artifacts.some((item) => item.sha256 === entry.testOutcomes.sha256)), "terminal artifact binding")
    }
    ensure(nullable(entry.domConditionCallCount, integer) && entry.checkPolicy === observedCheckPolicy(entry.assertionKind, entry.domObservation)
      && (entry.domObservation.kind === "none" || entry.assertionKind === "node-builtin-methods"), "check policy")
    if (entry.domObservation.kind === "playwright-page-wait-api-start") {
      const installedCore = receipt.source.dependencies.installed.find((item) => item.name === "playwright-core")
      ensure(installedCore?.version === entry.domObservation.core.version && installedCore.manifest.sha256 === entry.domObservation.core.manifestSha256
        && installedCore.entrypoint.sha256 === entry.domObservation.core.implementationSha256, "DOM dependency source binding")
    }
    if (entry.error !== null) {
      closed(entry.error, ["name", "code", "messageSha256"], "error")
      ensure(string(entry.error.name) && nullable(entry.error.code, string) && digest(entry.error.messageSha256), "error values")
    }
    if (entry.termination !== null) {
      closed(entry.termination, ["method", "pid", "exitCode", "signal", "errorCode", "fallbackAttempted", "closeObserved", "boundedOut"], "termination")
      ensure(string(entry.termination.method) && Number.isSafeInteger(entry.termination.pid) && nullable(entry.termination.exitCode, Number.isSafeInteger) && nullable(entry.termination.signal, string) && nullable(entry.termination.errorCode, string)
        && [entry.termination.fallbackAttempted, entry.termination.closeObserved, entry.termination.boundedOut].every((value) => typeof value === "boolean"), "termination values")
    }
    for (const file of entry.files) {
      closed(file, ["path", "status"], "file")
      ensure(string(file.path) && STATUSES.has(file.status) && (entry.attribution === "file" && entry.files.length === 1 ? file.status === entry.status : file.status === "unknown"), "file status")
    }
    for (const attempt of entry.cases) {
      const hierarchy = Object.hasOwn(attempt, "parentId")
      closed(attempt, ["id", "retry", "status", "assertionCount", "domConditionCallCount", "file", ...(hierarchy ? ["parentId", "nesting", "completed", "checkProof"] : []), ...(Object.hasOwn(attempt, "matchKey") ? ["matchKey", "traceStatus", "terminal"] : [])], "case")
      if (!STATUSES.has(attempt.status) || !Number.isInteger(attempt.retry) || attempt.retry < 0
          || !Number.isInteger(attempt.assertionCount) || attempt.assertionCount < 0) throw new Error("invalid receipt case")
      ensure(string(attempt.id) && nullable(attempt.file, string), "case values")
      ensure(integer(attempt.domConditionCallCount) && (entry.domObservation.kind === "playwright-page-wait-api-start" || attempt.domConditionCallCount === 0), "DOM case call count")
      if (hierarchy) ensure(entry.assertionKind === "node-builtin-methods", "node hierarchy kind")
    }
    if (entry.assertionKind === "node-builtin-methods") {
      const bindings = terminalBindings(entry.cases, entry.testOutcomes, entry.counters)
      for (const row of entry.cases) {
        ensure(entry.files.some((file) => file.path === row.file), "node case file")
        if (entry.testOutcomes !== null) {
          ensure(digest(row.matchKey) && ["unknown", "failed"].includes(row.traceStatus), "node terminal match values")
          const terminal = bindings.get(row.id) ?? null
          ensure(JSON.stringify(row.terminal) === JSON.stringify(terminal) && row.status === (terminal?.status ?? (row.traceStatus === "failed" ? "failed" : "unknown")), "node terminal outcome binding")
        } else ensure(["passed", "failed", "unknown"].includes(row.status) && (row.status !== "passed" || allNodeCasesPassed(entry.counters)), "legacy node outcome")
      }
      if (entry.cases.some((row) => Object.hasOwn(row, "parentId"))) {
        const proofs = nodeAssertionProofs(entry.cases, entry.domObservation.kind === "playwright-page-wait-api-start")
        ensure((entry.testOutcomes !== null ? entry.cases.length <= entry.counters.tests : entry.cases.length === entry.counters.tests) && entry.cases.every((row) => row.completed === true
          && row.checkProof === proofs.get(row.id)), "node derived check proof")
      }
    }
    ensure(JSON.stringify(entry.files.map((file) => file.path)) === JSON.stringify(receipt.commands[entry.commandIndex].files.map((file) => file.path)), "command file binding")
    ensure(entry.status === observedExecutionStatus(entry), "status contradicts observed process facts")
    ensure(entry.complete === (!entry.timedOut && entry.error === null && !entry.outputTruncated && (entry.counterSummaryComplete || entry.caseEvidenceComplete)), "completion contradicts observed facts")
    if (entry.assertionCount !== null) ensure(entry.assertionCount === entry.cases.reduce((sum, item) => sum + item.assertionCount, 0), "assertion total")
    if (entry.domConditionCallCount !== null) ensure(entry.domConditionCallCount === entry.cases.reduce((sum, item) => sum + item.domConditionCallCount, 0), "DOM condition call total")
    ensure(entry.domObservation.limits.every((limit) => limit.caseId === null || entry.cases.some((row) => row.id === limit.caseId)), "DOM limit case binding")
  }
  for (const entry of receipt.missing) {
    closed(entry, ["kind", "file", "reason"], "missing")
    ensure(string(entry.kind) && nullable(entry.file, string) && string(entry.reason), "missing values")
  }
  for (const entry of receipt.artifacts) {
    closed(entry, ["path", "sha256", "bytes", "createdAt", "modifiedAt"], "artifact")
    ensure(string(entry.path) && digest(entry.sha256) && integer(entry.bytes) && timestamp(entry.createdAt) && timestamp(entry.modifiedAt), "artifact values")
  }
  if (receipt.verdict !== derivedVerdict(receipt.execution, receipt.selection, receipt.sourceStable)) throw new Error("receipt verdict does not match execution")
  if (receipt.completed !== derivedCompleted(receipt.execution, receipt.selection, receipt.sourceStable)) throw new Error("receipt completed does not match execution")
  if (JSON.stringify(receipt.sourceQualification) !== JSON.stringify(deriveSourceQualification(receipt))) throw new Error("source qualification does not match scoped evidence")
  const { receiptSha256, ...body } = receipt
  if (receiptSha256 !== sha256(JSON.stringify(body))) throw new Error("receipt digest does not match bytes")
  return true
}

export function writeTestRunReceipt(receiptPath, receipt) {
  validateTestRunReceipt(receipt)
  const destination = path.resolve(receiptPath)
  mkdirSync(path.dirname(destination), { recursive: true })
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" })
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function terminateOwnedTree(child) {
  if (process.platform !== "win32") {
    let errorCode = null
    try { process.kill(-child.pid, "SIGKILL") } catch (error) { errorCode = error.code ?? null }
    return Promise.resolve({ method: "process-group", pid: child.pid, exitCode: null, signal: "SIGKILL", errorCode })
  }
  return new Promise((done) => {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    killer.unref()
    killer.on("error", (error) => done({ method: "taskkill-tree", pid: child.pid, exitCode: null, signal: null, errorCode: error.code ?? null }))
    killer.on("close", (exitCode, signal) => done({ method: "taskkill-tree", pid: child.pid, exitCode, signal, errorCode: null }))
  })
}

export function runTestFile(file, { nodeExecutable = process.execPath, timeoutMs = 180_000, env = {}, observeAssertions = true, observeDomConditions = false, observeTestOutcomes = false, sourceScope = null, retainOutput = false, verifySource = true, terminationTimeoutMs = 2000, terminateTree = terminateOwnedTree } = {}) {
  return new Promise((resolve) => {
    const preparedScope = prepareAutomaticSourceScope(sourceScope, { env: { ...process.env, ...env }, observeDomConditions, observeTestOutcomes })
    const source = verifySource || preparedScope !== null ? collectTestRunSource({ inputPaths: [file] }) : null
    const started = Date.now()
    const observation = observeAssertions ? prepareNodeAssertionObservation([...NODE_TEST_FLAGS, file], testChildEnvironment({ ...process.env, ...env }), { observeDomConditions, observeTestOutcomes }) : null
    const args = observation?.args ?? [...NODE_TEST_FLAGS, file]
    const childEnv = observation?.env ?? testChildEnvironment({ ...process.env, ...env })
    const identities = [fileIdentity(file)]
    const child = spawn(nodeExecutable, args, {
      cwd: REPO_ROOT,
      env: childEnv,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    let killedByTimeout = false
    let outputTruncated = false
    let settled = false
    let termination = null
    let closeObserved = false
    let deadline = null
    const cap = 4 * 1024 * 1024
    const append = (chunk) => {
      if (output.length + chunk.length > cap) outputTruncated = true
      if (output.length < cap) output += String(chunk).slice(0, cap - output.length)
    }
    child.stdout.on("data", append)
    child.stderr.on("data", append)
    const timer = setTimeout(() => {
      killedByTimeout = true
      termination = { method: "termination-pending", pid: child.pid, exitCode: null, signal: null, errorCode: null, fallbackAttempted: false, closeObserved: false, boundedOut: false }
      deadline = setTimeout(() => {
        termination.boundedOut = true
        termination.fallbackAttempted = true
        child.kill("SIGKILL")
        child.stdout.destroy(); child.stderr.destroy(); child.unref()
        finish(null, null)
      }, terminationTimeoutMs)
      Promise.resolve().then(() => terminateTree(child)).then((facts) => {
        if (settled) return
        termination = { ...facts, pid: child.pid, fallbackAttempted: facts.errorCode !== null || (facts.exitCode !== null && facts.exitCode !== 0), closeObserved, boundedOut: false }
        if (termination.fallbackAttempted) child.kill("SIGKILL")
        if (closeObserved) finish(child.exitCode, child.signalCode)
      }, (error) => {
        termination.errorCode = error.code ?? "TERMINATION_FAILED"
        termination.fallbackAttempted = true
        child.kill("SIGKILL")
      })
    }, timeoutMs)
    const finish = async (code, signal, error = null) => {
      if (settled) return
      if (killedByTimeout && termination?.method === "termination-pending" && !termination.boundedOut) return
      settled = true
      clearTimeout(timer)
      clearTimeout(deadline)
      if (termination) termination.closeObserved = closeObserved
      let asserted = { cases: [], assertionCount: null, artifactPaths: [] }
      if (observation) {
        try { asserted = readNodeAssertionObservation(observation.directory, parseTapCounters(output), [file], { observeTestOutcomes }) } catch { /* missing/incomplete evidence stays unknown */ }
      }
      const execution = recordTestExecution({
        files: [file], command: nodeExecutable, args, env: childEnv,
        child: { status: code, signal, error, timedOut: killedByTimeout },
        startedAt: new Date(started).toISOString(), endedAt: new Date().toISOString(), output, outputTruncated,
        attribution: "file", fileIdentities: identities,
        termination, cases: asserted.cases, assertionCount: asserted.assertionCount, assertionKind: observation ? "node-builtin-methods" : "none",
        domConditionCallCount: asserted.domConditionCallCount ?? (observeDomConditions ? null : 0), domObservation: asserted.domObservation ?? observation?.fallbackDomObservation ?? emptyDomObservation(),
        testOutcomes: asserted.testOutcomes ?? (observeTestOutcomes ? emptyTestOutcomes() : null),
        sourceScope: preparedScope,
      })
      const sourceAfter = source ? captureTestRunSourceAfter(source) : null
      const stable = sourceStability(source, sourceAfter)
      const outputPaths = retainOutput || preparedScope !== null ? [retainOriginalTestOutput(output)] : []
      const artifactPaths = [...asserted.artifactPaths, ...outputPaths]
      const sourceQualification = preparedScope === null ? null : createTestRunReceipt({ source, sourceAfter,
        selection: { mode: "source-only", reason: "requested automatic source checks", plannedFiles: [file], sourceScope: preparedScope }, results: [execution], artifactPaths }).sourceQualification
      const qualified = describeTestExecution(execution)
      const counters = execution.counters
      const vacuous = isVacuous(counters, code, killedByTimeout)
      resolve({
        file,
        ok: qualified === "passed" && execution.complete && (verifySource ? stable === true : true),
        vacuous,
        exitCode: code,
        timedOut: killedByTimeout,
        durationMs: Date.now() - started,
        counters,
        firstFailure: code === 0 ? null : firstFailure(output),
        ...(error ? { spawnError: error.message } : {}),
        status: execution.status === "passed" && stable === false ? "unknown" : qualified, signal, startedAt: execution.startedAt, endedAt: execution.endedAt, execution,
        source, sourceAfter, sourceScope: preparedScope, sourceQualification, artifactPaths,
        // Only the tail is retained: enough to diagnose, bounded so a report of
        // hundreds of files stays a file a person can open.
        output: code === 0 ? "" : output.slice(-8000),
      })
    }
    child.on("error", (error) => finish(null, null, error))
    child.on("close", (code, signal) => { closeObserved = true; finish(code, signal) })
  })
}

export async function runTestFiles(files, {
  concurrency = Math.max(1, Math.min(8, os.cpus().length - 2)),
  onProgress = null,
  receiptPath = null,
  source = collectTestRunSource({ inputPaths: files }),
  selection = { mode: "per-file", reason: "requested isolated Node test files", plannedFiles: files },
  ...options
} = {}) {
  const queue = [...files]
  const results = []
  let done = 0
  const worker = async () => {
    for (;;) {
      const file = queue.shift()
      if (!file) return
      const result = await runTestFile(file, { ...options, retainOutput: options.retainOutput || receiptPath !== null, verifySource: false })
      if (selection.requireAssertions !== false && result.ok && describeTestExecution(result.execution) !== "passed") {
        result.ok = false
        result.status = "unknown"
      }
      results.push(result)
      done += 1
      onProgress?.({ done, total: files.length, result })
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker))
  const sourceAfter = captureTestRunSourceAfter(source)
  if (sourceStability(source, sourceAfter) !== true) {
    for (const result of results) { if (result.ok) { result.ok = false; result.status = "unknown" } }
  }
  if (receiptPath) writeTestRunReceipt(receiptPath, createTestRunReceipt({ source, sourceAfter, selection, results }))
  results.sort((a, b) => a.file.localeCompare(b.file))
  return results
}

export function summarize(results) {
  return {
    files: results.length,
    filesPassed: results.filter((r) => r.ok).length,
    filesFailed: results.filter((r) => !r.ok).length,
    tests: results.reduce((sum, r) => sum + r.counters.tests, 0),
    pass: results.reduce((sum, r) => sum + r.counters.pass, 0),
    fail: results.reduce((sum, r) => sum + r.counters.fail, 0),
    skipped: results.reduce((sum, r) => sum + r.counters.skipped, 0),
    todo: results.reduce((sum, r) => sum + r.counters.todo, 0),
    timedOut: results.filter((r) => r.timedOut).length,
    // Existing !ok/filesFailed consumers remain conservative for non-passes.
    vacuousFiles: results.filter((r) => r.vacuous).length,
    durationMs: results.reduce((sum, r) => sum + r.durationMs, 0),
  }
}
