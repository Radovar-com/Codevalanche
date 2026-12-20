#!/usr/bin/env node
// Codevalanche Super Regression — THE command.
//
//   node scripts/super-regression/run.mjs                 offline, no model, no cost
//   node scripts/super-regression/run.mjs --mode=live-bounded --probes=1
//   node scripts/super-regression/run.mjs --level=fast     one level only
//   node scripts/super-regression/run.mjs --update-baseline
//
// Modes are about what the run is ALLOWED to touch, not about how hard it
// tries. `offline` may not start a packaged app or spend a token, so it is the
// one safe to run on every commit. Nothing escalates itself: a level whose mode
// does not permit it reports not-requested, and a level whose prerequisites are
// missing reports skipped-unavailable. Neither is ever rendered as a pass.

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { readCensus, REPO_ROOT } from "./lib/census.mjs"
import { runTestFiles, summarize } from "./lib/exec.mjs"
import { LEVEL_IDS, OUTCOMES } from "./lib/levels.mjs"
import { assertSupersetInvariant, buildManifest } from "./lib/manifest.mjs"
import {
  baselineUpdateAllowed,
  gitCommitIsAncestor,
  gitWorkingTreeIsClean,
  partitionRunFailures,
  validateKnownRedBaseline,
} from "./lib/proof-gates.mjs"
import { buildReviewedSurfaceIdentity } from "./lib/reviewed-surface.mjs"
import { runPlaywrightLevel } from "./run-playwright.mjs"
import { writeReport } from "./lib/report.mjs"

const BASELINE_PATH = path.join(
  REPO_ROOT, "tests", "super-regression", "manifest", "baseline.known-red.json",
)

export const MODES = Object.freeze({
  offline: { levels: ["fast", "contract", "regression"], live: false },
  browser: { levels: ["playwright"], live: false },
  "live-bounded": { levels: ["fast", "contract", "regression", "playwright", "live-provider"], live: true },
  mobile: { levels: ["mobile"], live: false },
  all: { levels: [...LEVEL_IDS], live: true },
})

function parseArgs(argv) {
  const options = {
    mode: "offline", levels: null, updateBaseline: false, probes: 1,
    outDir: path.join(REPO_ROOT, "scratchpad", "super-regression"),
  }
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) options.mode = arg.slice(7)
    else if (arg.startsWith("--level=")) options.levels = arg.slice(8).split(",")
    else if (arg.startsWith("--probes=")) options.probes = Number(arg.slice(9))
    else if (arg.startsWith("--out=")) options.outDir = path.resolve(arg.slice(6))
    else if (arg === "--update-baseline") options.updateBaseline = true
    else if (arg === "--help" || arg === "-h") options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!MODES[options.mode]) {
    throw new Error(`unknown mode ${options.mode}; expected one of ${Object.keys(MODES).join(", ")}`)
  }
  // A mistyped level used to match nothing, run nothing, and print GO in
  // seconds. Modes were validated and levels were not; now both are.
  for (const levelId of options.levels ?? []) {
    if (!LEVEL_IDS.includes(levelId)) {
      throw new Error(`unknown level ${levelId}; expected one of ${LEVEL_IDS.join(", ")}`)
    }
  }
  // `--probes=0` (or an unset shell variable, which parses to 0) made the live
  // level run zero probes and pass, because [].every() is true.
  if (!Number.isInteger(options.probes) || options.probes < 1) {
    throw new Error(`--probes must be a positive integer, got ${JSON.stringify(options.probes)}`)
  }
  return options
}

// Every `not ok N - <title>` in a TAP stream, not merely the first.
function failedTestNames(output) {
  if (!output) return []
  const names = []
  for (const line of String(output).split("\n")) {
    const match = /^\s*not ok \d+ - ?(.*)$/u.exec(line)
    if (match) names.push(match[1].trim())
  }
  return [...new Set(names)]
}

function loadBaseline() {
  if (!existsSync(BASELINE_PATH)) return { schema: null, gitHead: null, knownRed: [] }
  return JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) { process.stdout.write(HELP); return 0 }

  const started = Date.now()
  const mode = MODES[options.mode]
  const requested = options.levels ?? mode.levels
  const census = readCensus()
  const manifest = buildManifest({ census })

  // The superset claim, computed rather than asserted. `regression` runs its own
  // files plus everything cheaper, so the run plan is what has to prove it.
  const runPlan = {}
  for (const levelId of LEVEL_IDS) runPlan[levelId] = manifest.byLevel[levelId].files
  runPlan.regression = [
    ...new Set([...manifest.byLevel.fast.files, ...manifest.byLevel.contract.files,
      ...manifest.byLevel.regression.files]),
  ].sort()
  const superset = assertSupersetInvariant(manifest, runPlan)
  const reviewedSurface = buildReviewedSurfaceIdentity({
    rootDir: REPO_ROOT,
    classifiedTestFiles: manifest.entries.map((entry) => entry.file),
  })

  const baseline = loadBaseline()
  const baselineValidation = await validateKnownRedBaseline({
    baseline,
    currentHead: census.gitHead,
    currentSurface: reviewedSurface,
    isAncestor: async (ancestor, descendant) => gitCommitIsAncestor(REPO_ROOT, ancestor, descendant),
  })
  const acceptedKnownRed = baselineValidation.ok ? baseline.knownRed : []
  const baselineByFile = new Map((acceptedKnownRed ?? []).map((entry) => [entry.file, entry]))
  // A file is "expected red" only up to the number of failures the baseline
  // recorded. Getting worse is a regression even in a file that was already red.
  const regressedBeyondBaseline = (result) => {
    const known = baselineByFile.get(result.file)
    if (!known) return true
    // A hand-edited entry missing its count must fail CLOSED. Defaulting to
    // "not a regression" made deleting one field a permanent silencer.
    if (typeof known.failCount !== "number") return true
    const observed = result.counters.fail || (result.exitCode === 0 ? 0 : 1)
    if (observed > known.failCount) return true
    // The count alone is not enough. A file that stops LOADING -- a bad import,
    // a syntax error, the commonest shape of a real regression -- reports
    // exactly one failure, which is below almost every baselined count and so
    // was masked for 384 files. Catch the collapse by counting how many tests
    // even reached the runner.
    if (typeof known.testCount === "number"
        && result.counters.tests < known.testCount) return true
    // Same count, different failures, is still a regression. The baseline
    // already records which assertions were failing; compare them.
    if (Array.isArray(known.failedTests) && known.failedTests.length > 0) {
      const observedNames = new Set(failedTestNames(result.output))
      if ([...observedNames].some((name) => !known.failedTests.includes(name))) return true
    }
    return false
  }

  const levels = []
  const allResults = []
  process.stdout.write(`Codevalanche Super Regression — mode ${options.mode}\n`)
  process.stdout.write(`${manifest.totals.testFiles} test files, `
    + `${manifest.totals.rescuedFromDark} rescued from dark\n\n`)

  for (const levelId of LEVEL_IDS) {
    if (!requested.includes(levelId)) {
      levels.push({ id: levelId, outcome: OUTCOMES.notRequested })
      continue
    }
    if (levelId === "playwright") {
      process.stdout.write("  playwright: running the browser specs…\n")
      const playwright = await runPlaywrightLevel()
      process.stdout.write(`  playwright: ${playwright.summary
        ? `${playwright.summary.passed}/${playwright.summary.tests} specs`
        : playwright.outcome}\n`)
      levels.push(playwright)
      continue
    }
    if (levelId === "live-provider") {
      levels.push(await runLiveLevel(options, mode))
      continue
    }
    if (levelId === "mobile") {
      levels.push(runMobileLevel())
      continue
    }
    const files = runPlan[levelId]
    if (files.length === 0) {
      // Zero files executed is not a pass. This was the last of the
      // green-by-absence paths: a level whose classification matched nothing —
      // a renamed directory, a glob that stopped matching, a level that has no
      // tests yet — reported pass with an empty summary and exited 0. It now
      // reports that it could not be evaluated, and because a requested level
      // that did not pass blocks, the run says NO-GO instead of GO.
      levels.push({
        id: levelId,
        outcome: OUTCOMES.blocked,
        reason: "no test file is classified into this level, so the run executed nothing here",
        summary: summarize([]),
        durationMs: 0,
      })
      continue
    }
    process.stdout.write(`  ${levelId}: ${files.length} files…`)
    const levelStarted = Date.now()
    const results = await runTestFiles(files)
    allResults.push(...results)
    const summary = summarize(results)
    const failed = results.filter((result) => !result.ok && !result.vacuous)
    const unexpected = failed.filter(regressedBeyondBaseline)
    process.stdout.write(` ${summary.filesPassed}/${summary.files} files`
      + `, ${unexpected.length} unexpected failure(s)`
      + (summary.vacuousFiles ? `, ${summary.vacuousFiles} vacuous` : "") + "\n")
    levels.push({
      id: levelId,
      // `unexpected` is failure beyond the baseline — the thing this system
      // exists to name — so it reports REGRESSION rather than being folded into
      // the same word as a file that was already red yesterday.
      outcome: summary.vacuousFiles > 0 ? OUTCOMES.fail
        : unexpected.length === 0 ? OUTCOMES.pass : OUTCOMES.regression,
      reason: summary.vacuousFiles > 0
        ? `${summary.vacuousFiles} file(s) executed no passing assertion`
        : null,
      summary,
      durationMs: Date.now() - levelStarted,
      firstDefect: unexpected[0]
        ? {
            kind: "new-failure", file: unexpected[0].file,
            assertion: unexpected[0].firstFailure?.title ?? `exit ${unexpected[0].exitCode}`,
            detail: unexpected[0].firstFailure?.detail ?? null,
            why: "not present in the baseline, so it appeared after the baseline was cut",
          }
        : null,
    })
  }

  // Deduplicate across levels: regression re-runs fast+contract by design, so a
  // file appearing in both must be counted once, not twice. This applies to
  // vacuous files exactly as much as to failures -- an inflated vacuous count
  // is still a wrong number in a report whose whole claim is that its numbers
  // are honest.
  const seen = new Set()
  const failures = []
  const vacuous = new Set()
  for (const result of allResults) {
    if (result.vacuous) vacuous.add(result.file)
    if (result.ok || seen.has(result.file)) continue
    seen.add(result.file)
    failures.push({
      file: result.file,
      // A timeout is not an assertion failure and must never be filed as one. It
      // is an infrastructure signal -- the machine was too loaded, or the test
      // genuinely hangs -- and baselining it as "known-red" would quietly
      // convert "we never found out" into "we know about that one".
      timedOut: result.timedOut === true,
      // The failure COUNT is part of the baseline, not decoration. Without it a
      // file that is already red becomes a blind spot: any NEW breakage inside
      // it is absorbed by the existing red and reported as "known". With it, a
      // known-red file that gets worse is a new failure again.
      failCount: result.counters.fail || (result.exitCode === 0 ? 0 : 1),
      // How many tests the runner even reached. A later run that reaches fewer
      // has collapsed, regardless of how many of them failed.
      testCount: result.counters.tests,
      // Which assertions were failing, so "same number, different failures" is
      // still detectable.
      failedTests: failedTestNames(result.output),
      title: result.firstFailure?.title ?? `exit ${result.exitCode}`,
      detail: result.firstFailure?.detail ?? null,
    })
  }
  const { timeouts, newFailures, knownFailures } = partitionRunFailures(failures, baselineByFile)

  // Which wired files no runner actually touched. Classification is not
  // execution, and reporting "rescued from dark" for a file nothing runs is the
  // same false green this system was built to remove.
  const executed = new Set(allResults.map((result) => result.file))
  const notExecuted = requested
    .flatMap((levelId) => manifest.byLevel[levelId]?.files ?? [])
    .filter((file) => !executed.has(file))

  const record = {
    schema: "codevalanche.super-regression.run@1",
    generatedAt: new Date().toISOString(),
    mode: options.mode,
    gitHead: census.gitHead,
    node: process.version,
    requestedLevels: requested,
    levels,
    manifest: { totals: manifest.totals, byLevel: Object.fromEntries(
      Object.entries(manifest.byLevel).map(([id, level]) => [id, {
        total: level.total, wired: level.wired,
      }]))},
    supersetInvariant: superset,
    reviewedSurface,
    vacuousFiles: vacuous.size,
    vacuousFileList: [...vacuous].sort(),
    notExecuted: [...new Set(notExecuted)].sort(),
    timeouts,
    newFailures,
    knownFailures,
    baseline: {
      gitHead: baseline.gitHead ?? null,
      knownRed: acceptedKnownRed.length,
      declaredKnownRed: (baseline.knownRed ?? []).length,
      validation: baselineValidation,
    },
    parity: levels.find((level) => level.id === "live-provider")?.parity ?? null,
    artifacts: [],
    durationMs: Date.now() - started,
  }
  if (!superset.ok) {
    record.levels.push({
      id: "regression", outcome: OUTCOMES.fail,
      reason: `regression is not a superset of fast+contract: ${superset.failures.length} file(s) missing`,
    })
  }

  if (options.updateBaseline) {
    const workingTreeClean = gitWorkingTreeIsClean(REPO_ROOT)
    const update = baselineUpdateAllowed({
      ...record,
      runComplete: true,
      workingTreeClean,
      restorationClean: workingTreeClean,
    })
    record.baselineUpdate = update
    if (update.ok) {
      writeFileSync(BASELINE_PATH, JSON.stringify({
        schema: "codevalanche.super-regression.baseline@2",
        note: "Files already failing when this baseline was cut. They do not block a GO; "
          + "they are reported every run so they cannot be forgotten. Regenerate deliberately, "
          + "never to silence a fresh failure.",
        gitHead: census.gitHead,
        reviewedSurface,
        cutAt: new Date().toISOString(),
        knownRed: failures.filter((failure) => !failure.timedOut)
          .sort((a, b) => a.file.localeCompare(b.file)),
        timedOutAtCut: [],
      }, null, 2))
      process.stdout.write(`\nbaseline updated: ${failures.length} known-red file(s)\n`)
    } else {
      process.stdout.write(`\nbaseline NOT updated: ${update.reasons.join(", ")}\n`)
    }
  }

  const written = writeReport(record, { outDir: options.outDir })
  process.stdout.write(`\n${"=".repeat(64)}\n`)
  process.stdout.write(`${written.full.decision.verdict}`
    + ` — ${newFailures.length} new failure(s), ${knownFailures.length} known-red`
    + `, ${record.vacuousFiles} vacuous, ${timeouts.length} timed out\n`)
  if (written.full.firstDefect) {
    process.stdout.write(`\nFirst defect:\n  file:      ${written.full.firstDefect.file}\n`)
    process.stdout.write(`  assertion: ${written.full.firstDefect.assertion}\n`)
  }
  for (const caveat of written.full.decision.caveats) process.stdout.write(`  caveat: ${caveat}\n`)
  process.stdout.write(`\nreport: ${path.relative(REPO_ROOT, written.markdownPath)}\n`)
  process.stdout.write(`        ${path.relative(REPO_ROOT, written.jsonPath)}\n`)
  process.stdout.write(`        ${path.relative(REPO_ROOT, written.htmlPath)}\n`)
  return written.full.decision.verdict === "GO" ? 0 : 1
}

async function runLiveLevel(options, mode) {
  if (!mode.live) {
    return { id: "live-provider", outcome: OUTCOMES.notRequested,
      reason: `mode ${options.mode} may not spend model budget` }
  }
  process.stdout.write(`  live-provider: ${options.probes} probe(s) per provider…\n`)
  const { runParity } = await import("./run-parity.mjs")
  const parity = await runParity({
    reps: options.probes,
    outDir: path.join(options.outDir, "parity"),
  })
  const outcomes = Object.values(parity.phases).map((phase) => phase.outcome)
  const outcome = outcomes.includes(OUTCOMES.fail) ? OUTCOMES.fail
    : outcomes.every((value) => value === OUTCOMES.pass) ? OUTCOMES.pass
      : OUTCOMES.skippedUnavailable
  for (const [provider, phase] of Object.entries(parity.phases)) {
    process.stdout.write(`      ${phase.outcome.padEnd(20)} ${provider}`
      + `${phase.blocked ? ` — ${phase.blocked.reason.slice(0, 60)}` : ""}\n`)
  }
  const phaseValues = Object.values(parity.phases)
  return {
    id: "live-provider", outcome, durationMs: parity.durationMs, parity,
    summary: {
      files: phaseValues.length,
      filesPassed: phaseValues.filter((phase) => phase.outcome === OUTCOMES.pass).length,
      filesFailed: phaseValues.filter((phase) => phase.outcome === OUTCOMES.fail).length,
    },
  }
}

function runMobileLevel() {
  // A device this run cannot see is not a device that passed. There is no
  // arrangement of flags that turns "no simulator" into green.
  const hasSimulator = (() => {
    try {
      const out = execFileSync("xcrun", ["simctl", "list", "devices", "booted"],
        { encoding: "utf8" })
      return /Booted/u.test(out)
    } catch { return false }
  })()
  return hasSimulator
    ? { id: "mobile", outcome: OUTCOMES.blocked,
        reason: "a simulator is booted, but no mobile journey is wired on this branch; "
          + "the Mobile candidate is owned by another lane and its SHA is not merged here" }
    : { id: "mobile", outcome: OUTCOMES.blocked,
        reason: "no booted iOS simulator, and no mobile journey is wired on this branch; "
          + "mobile cannot be evaluated on this host" }
}

const HELP = `Codevalanche Super Regression

  node scripts/super-regression/run.mjs [--mode=MODE] [--level=a,b] [--probes=N]

MODES
  offline          fast + contract + regression. No model, no cost.
  browser          Playwright browser specs against the development server.
  live-bounded     offline + browser + bounded live Claude and Codex probes (spends money).
  mobile           mobile only; reports skipped-unavailable without a device.
  all              everything.

OTHER
  --level=fast,contract   run only these levels, whatever the mode allows
  --probes=N              live probes per provider (default 1)
  --out=DIR               final report directory under scratchpad by default
  --update-baseline       re-cut the known-red baseline from THIS run
`

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code)).catch((error) => {
    process.stderr.write(`\nsuper-regression could not run: ${error.message}\n`)
    if (error.detail) process.stderr.write(`${JSON.stringify(error.detail, null, 2).slice(0, 2000)}\n`)
    process.exit(2)
  })
}
