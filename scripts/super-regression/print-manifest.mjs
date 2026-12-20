#!/usr/bin/env node
// Prints the canonical test manifest: every level, what is wired, and what is
// deliberately not. Useful on its own -- "show me what this repo actually tests"
// is a question worth being able to answer without running anything.

import { buildManifest } from "./lib/manifest.mjs"
import { LEVELS } from "./lib/levels.mjs"

const manifest = buildManifest()
process.stdout.write(`Codevalanche test manifest @ ${String(manifest.gitHead).slice(0, 9)}\n\n`)
process.stdout.write(`  test files      ${manifest.totals.testFiles}\n`)
process.stdout.write(`  classified      ${manifest.totals.classified}\n`)
process.stdout.write(`  wired           ${manifest.totals.wired}\n`)
process.stdout.write(`  dark before     ${manifest.totals.darkBefore}\n`)
process.stdout.write(`  rescued         ${manifest.totals.rescuedFromDark}\n`)
process.stdout.write(`  not run         ${manifest.totals.stillNotRun}\n\n`)
for (const [id, level] of Object.entries(manifest.byLevel)) {
  process.stdout.write(`${id.padEnd(15)} ${String(level.total).padStart(5)} files`
    + `  ${String(level.wired).padStart(5)} wired   ${LEVELS[id].title}\n`)
  for (const excluded of level.excluded.slice(0, 5)) {
    process.stdout.write(`      ${excluded.status}: ${excluded.file} — ${excluded.reason}\n`)
  }
}
if (manifest.unusedRules.length > 0) {
  process.stdout.write(`\nrules matching nothing: ${manifest.unusedRules.join(", ")}\n`)
}
if (manifest.census.playwrightNote) {
  process.stdout.write(`\ncensus note: ${manifest.census.playwrightNote}\n`)
}
