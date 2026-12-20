#!/usr/bin/env node
// Ș5 (28 Nov 2026): the startup gate of a version. Reads the boots a probe
// copy wrote to its own main.log (20 starts in a row, sabotaj-5) and fails the
// version when any start is over 15 s, the median is over 10 s, or the shell's
// memory 10 s after boot is over the line frozen in boot-budget.json.
//
//   node scripts/astra134/boot-budget-check.mjs --log <profil>/creator-desktop-test/live/logs/main.log [--version <exact>] [--budget <json>] [--output <json>]
//
// Exit 0 = the version passes, 1 = it fails (the reasons are printed), 2 = no log.
import fs from 'node:fs'
import path from 'node:path'
import { judgeBootBudget, parseBootTimeline } from './boot-evidence-contract.mjs'

const args = process.argv.slice(2)
const option = (name, fallback = null) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const log = option('--log')
const budgetPath = option('--budget', path.join(import.meta.dirname, 'boot-budget.json'))
const output = option('--output')
const version = option('--version')
if (args.includes('--version') && (!version?.trim() || version.startsWith('--'))) {
  console.error('Versiunea exactă trebuie specificată după --version')
  process.exit(2)
}
if (!log || !fs.existsSync(log)) { console.error(`Jurnalul probei lipsește: ${log}`); process.exit(2) }
const budget = JSON.parse(fs.readFileSync(budgetPath, 'utf8'))
const boots = parseBootTimeline(fs.readFileSync(log, 'utf8'))
const verdict = { log, budget, versions: [...new Set(boots.map(boot => boot.version))], ...judgeBootBudget(boots, budget, { version }) }
if (output) fs.writeFileSync(output, JSON.stringify(verdict, null, 1))
console.log(`${verdict.passed ? 'TRECE' : 'PICĂ'} · ${verdict.runs} porniri · cea mai lentă ${verdict.maxMs} ms · mediana ${verdict.medianMs} ms · memoria la ${verdict.memoryAtS} s: mediana ${verdict.memoryMedianMb} MB, maxim ${verdict.memoryMaxMb} MB`)
for (const reason of verdict.over) console.log(`  - ${reason}`)
process.exitCode = verdict.passed ? 0 : 1
