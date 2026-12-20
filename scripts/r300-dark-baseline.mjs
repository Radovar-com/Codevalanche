#!/usr/bin/env node
// R300 DARK-TEST BASELINE RATCHET — Phase 0.2 of
// docs/design/NORTH-STAR-EXECUTION-PLAN-20260816.md.
//
// The dark set (693 test files on 2026-08-16) is a BASELINE, not a gate: wiring
// r300-gate-census.mjs directly into CI would block every release until the
// backlog is drained, which the plan explicitly forbids. This ratchet enforces
// the direction instead:
//
//   - a test file that is dark today may stay dark (it is in the baseline);
//   - a NEW dark test file fails the lane — either wire it into an npm lane or
//     consciously regenerate the baseline;
//   - a baseline entry that is no longer dark must be removed (regenerate) so a
//     stale entry cannot blanket the same file going dark again later;
//   - CI workflows must never name npm scripts that do not exist (the census's
//     workflowGaps must be empty — that theater is what this phase removed);
//   - cargo crates must never be dark (they were zero at pin time).
//
// Usage:
//   node scripts/r300-dark-baseline.mjs           check (exit 0 ok, 1 ratchet broken, 2 census failed)
//   node scripts/r300-dark-baseline.mjs --write   regenerate scripts/r300-dark-baseline.json

import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, "..")
const BASELINE_PATH = path.join(SCRIPT_DIR, "r300-dark-baseline.json")
const wantWrite = process.argv.includes("--write")

const census = spawnSync(
  process.execPath,
  [path.join(SCRIPT_DIR, "r300-gate-census.mjs"), "--json"],
  { cwd: ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
)
// The census exits 1 by design while the dark set is non-empty; that is the
// condition this ratchet manages, not an error. Only >=2 is a broken census.
if (census.status === null || census.status >= 2) {
  process.stderr.write("r300-dark-baseline: census failed (exit " + census.status + ")\n" + (census.stderr ?? "") + "\n")
  process.exit(2)
}
let record
try {
  record = JSON.parse(census.stdout)
} catch (error) {
  process.stderr.write("r300-dark-baseline: census output is not JSON: " + error.message + "\n")
  process.exit(2)
}

const dark = [...record.darkTestFiles].sort()

if (wantWrite) {
  const baseline = {
    format: "r300-dark-test-baseline/v1",
    note:
      "Test files that exist on disk but that no npm lane runs. This set may only SHRINK. "
      + "Regenerate with: node scripts/r300-dark-baseline.mjs --write. "
      + "Reducing it is backlog (North Star plan, Phase 0.2), never a release gate.",
    darkTestFiles: dark,
  }
  writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + "\n", "utf8")
  process.stdout.write("r300-dark-baseline: wrote " + dark.length + " entries to " + BASELINE_PATH + "\n")
  process.exit(0)
}

let baseline
try {
  baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
} catch (error) {
  process.stderr.write(
    "r300-dark-baseline: no readable baseline at " + BASELINE_PATH + " (" + error.message + "). "
    + "Generate it once with --write.\n",
  )
  process.exit(2)
}
const baselineSet = new Set(baseline.darkTestFiles)
const darkSet = new Set(dark)

const newDark = dark.filter((rel) => !baselineSet.has(rel))
const stale = baseline.darkTestFiles.filter((rel) => !darkSet.has(rel))
const workflowGaps = record.workflowGaps ?? []
const darkCrates = record.darkCrates ?? []

const problems = []
if (newDark.length > 0) {
  problems.push(
    "NEW dark test file(s) — every new test must run in an npm lane (add it to the `test` or "
    + "`regression` globs), or consciously regenerate the baseline:\n"
    + newDark.map((rel) => "  + " + rel).join("\n"),
  )
}
if (stale.length > 0) {
  problems.push(
    "Baseline entries that are no longer dark — progress! Delete them so they cannot blanket a "
    + "future regression: node scripts/r300-dark-baseline.mjs --write\n"
    + stale.map((rel) => "  - " + rel).join("\n"),
  )
}
if (workflowGaps.length > 0) {
  problems.push(
    "CI workflows name npm scripts that do not exist (those steps can never pass):\n"
    + workflowGaps.map((gap) => "  " + gap.script + " <- " + gap.workflow).join("\n"),
  )
}
if (darkCrates.length > 0) {
  problems.push(
    "Cargo crates tested by no npm lane (zero at pin time):\n"
    + darkCrates.map((crate) => "  " + crate.name + " (" + crate.dir + ")").join("\n"),
  )
}

if (problems.length > 0) {
  process.stderr.write("r300-dark-baseline: RATCHET BROKEN\n\n" + problems.join("\n\n") + "\n")
  process.exit(1)
}
process.stdout.write(
  "r300-dark-baseline: ok — " + dark.length + " dark (baseline " + baselineSet.size + "), "
  + "0 new, 0 stale, 0 workflow gaps, 0 dark crates\n",
)
process.exit(0)
