// The publish gate over one campaign folder (24 Nov 2026).
//
// On the first 1.1.75 campaign the summary (banda.log) said exit=0 for all 14 runs while 7 of the 14 runs had
// failed: the runner wrote `echo "$(date) $1 exit=$?"`, and inside that string `$?` is the exit of `date`, not
// of the journey. A summary nobody recomputes is not a gate. This one reads every run's OWN evidence and
// decides again, so it cannot be told green:
//   identitate.json   the run's receipt: which executable, which test revision, its exitCode
//   playwright.json   what the journeys themselves reported
// A run is green only when its receipt says exitCode 0 AND its report has journeys, all passed at the first
// attempt. A run with a receipt and no report, a report and no receipt, an unfinished receipt, or a receipt
// that disagrees with its report, is not green. Runs on different executables or test revisions are not one
// campaign. With --banda <file> the runner's own summary is checked against the receipts, line by line.
//
// Usage: node teste/drumuri/poarta.mjs <campaign folder> [--banda <banda.log>]
// Exit 0 only when every run is green; 1 otherwise. The install step runs only after exit 0.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { journeys, verdict } from './rezultat.mjs'

const readJson = file => JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/u, ''))

/** One run folder, judged from its own files. */
export function judecaRularea(folder) {
  const id = path.basename(folder)
  const receiptFile = path.join(folder, 'identitate.json'), reportFile = path.join(folder, 'playwright.json')
  const problems = []
  let receipt = null, verdicts = []
  if (!existsSync(receiptFile)) problems.push('fără chitanță (identitate.json)')
  else {
    try { receipt = readJson(receiptFile) } catch { problems.push('chitanță necitibilă') }
    if (receipt && !Number.isInteger(receipt.exitCode)) problems.push('rulare neîncheiată (chitanța nu are exitCode)')
    else if (receipt && receipt.exitCode !== 0) problems.push(`testul a ieșit cu codul ${receipt.exitCode}`)
  }
  if (!existsSync(reportFile)) problems.push('fără raport (playwright.json)')
  else {
    try { verdicts = journeys(readJson(reportFile)).map(verdict) } catch { problems.push('raport necitibil') }
    if (!problems.includes('raport necitibil') && verdicts.length === 0) problems.push('raportul nu are niciun drum')
    for (const v of verdicts.filter(v => !v.ok)) problems.push(`${v.title}: ${v.verdict}`)
  }
  if (receipt?.exitCode === 0 && verdicts.some(v => !v.ok)) problems.push('chitanța spune 0, raportul are drumuri care nu au trecut')
  if (Number.isInteger(receipt?.exitCode) && receipt.exitCode !== 0 && verdicts.length > 0 && verdicts.every(v => v.ok)) problems.push('chitanța spune eșec, raportul spune trecut')
  return { id, ok: problems.length === 0, problems, exitCode: receipt?.exitCode ?? null, executable: receipt?.sha256 ?? null, testRevision: receipt?.testRevision ?? null, drumuri: verdicts.length }
}

/** The runner's summary lines ("HH:MM <run> exit=<n>") that say something else than the run's own receipt. */
export function sumarFals(bandaText, runs) {
  const byId = new Map(runs.map(run => [run.id, run]))
  const false_ = []
  for (const line of bandaText.split(/\r?\n/u)) {
    const match = /(?:^|\s)(\S+) exit=(-?\d+)\s*$/u.exec(line)
    if (!match) continue
    const run = byId.get(match[1])
    if (!run) { false_.push(`${match[1]}: sumarul îl numește, dar rularea nu are folder`); continue }
    if (run.exitCode !== Number(match[2])) false_.push(`${run.id}: sumarul spune exit=${match[2]}, chitanța rulării spune ${run.exitCode ?? 'nimic'}`)
    else if (Number(match[2]) === 0 && !run.ok) false_.push(`${run.id}: sumarul spune exit=0, dovezile rulării spun roșu`)
  }
  return false_
}

export function judecaCampania(folder, bandaText = null) {
  const runs = readdirSync(folder).map(name => path.join(folder, name)).filter(entry => statSync(entry).isDirectory()
    && (existsSync(path.join(entry, 'identitate.json')) || existsSync(path.join(entry, 'playwright.json')))).map(judecaRularea)
  const problems = []
  if (runs.length === 0) problems.push('nicio rulare în campanie')
  const distinct = key => [...new Set(runs.map(run => run[key]).filter(Boolean))]
  if (distinct('executable').length > 1) problems.push(`rulări pe executabile diferite: ${distinct('executable').map(sha => sha.slice(0, 12)).join(', ')}`)
  if (distinct('testRevision').length > 1) problems.push(`rulări cu revizii de teste diferite: ${distinct('testRevision').map(rev => rev.slice(0, 12)).join(', ')}`)
  if (bandaText !== null) problems.push(...sumarFals(bandaText, runs).map(line => `SUMAR FALS · ${line}`))
  const red = runs.filter(run => !run.ok)
  return { ok: problems.length === 0 && red.length === 0, runs, red, problems }
}

export function textPoarta(result) {
  const lines = [result.ok ? `POARTA: VERDE · ${result.runs.length} rulări, toate trecute la prima încercare` : `POARTA: ROȘU · ${result.red.length} din ${result.runs.length} rulări nu au trecut. Instalarea nu pornește.`]
  for (const problem of result.problems) lines.push(`  ! ${problem}`)
  for (const run of result.runs) lines.push(`  ${run.ok ? 'verde' : 'ROȘU '} ${run.id}${run.ok ? '' : ' · ' + run.problems.join(' · ')}`)
  return lines.join('\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const at = args.indexOf('--banda')
  const banda = at >= 0 ? args[at + 1] : null
  const folder = args.find((arg, index) => !arg.startsWith('--') && (at < 0 || index !== at + 1))
  if (!folder || (at >= 0 && !banda)) { console.error('folosire: node teste/drumuri/poarta.mjs <folderul campaniei> [--banda <banda.log>]'); process.exit(2) }
  const result = judecaCampania(folder, banda ? readFileSync(banda, 'utf8') : null)
  console.log(textPoarta(result))
  process.exit(result.ok ? 0 : 1)
}
