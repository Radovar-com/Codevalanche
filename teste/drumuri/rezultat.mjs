// Turns the Playwright JSON of one journeys run into DRUMURI\<versiune>\REZULTAT.md:
// one table per journey with step, expected, passed or failed, screenshot.
// Usage: node rezultat.mjs <folderul rulării> <versiune>
//
// Each journey gets ONE verdict, and the verdicts stay distinct (24 Nov 2026):
//   TRECUT                     passed at the first attempt
//   TRECUT DOAR LA REÎNCERCARE passed only on a retry: not a pass, the first failure needs a cause
//   PICAT LA PASUL N           the first red step, by name, with its screenshot
//   PICAT LA VERIFICAREA FINALĂ every step green, the check at the end red (drum-14 on 1.1.74.17)
//   EXPIRAT ÎNAINTE DE PRIMUL PAS the run timed out before reaching the behaviour: says nothing about it
//   NERULAT                    skipped
// A run with no journey at all is NOT green: "Toate cele 0 drumuri au trecut" was the old answer.
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function journeys(report) {
  const tests = []
  const walk = suite => { for (const spec of suite.specs ?? []) for (const t of spec.tests ?? []) tests.push({ title: spec.title, t }); for (const s of suite.suites ?? []) walk(s) }
  for (const suite of report.suites ?? []) walk(suite)
  return tests
}

const stepsOf = (result, t) => (result?.annotations ?? t.annotations ?? []).filter(a => a.type === 'pas').map(a => JSON.parse(a.description))

/** One verdict per journey: { title, verdict, ok, steps, detail }. */
export function verdict({ title, t }) {
  const results = t.results ?? []
  const last = results.at(-1)
  const steps = stepsOf(last, t)
  const firstRed = steps.findIndex(s => !s.ok)
  const message = String(last?.error?.message ?? last?.errors?.[0]?.message ?? '').replace(/\u001b\[[0-9;]*m/gu, '').split('\n')[0]
  if (!last || last.status === 'skipped') return { title, verdict: 'NERULAT', ok: false, steps, detail: '' }
  if (last.status === 'passed') {
    return results.length > 1
      ? { title, verdict: 'TRECUT DOAR LA REÎNCERCARE', ok: false, steps, detail: `prima încercare: ${results[0].status}` }
      : { title, verdict: 'TRECUT', ok: true, steps, detail: '' }
  }
  if (firstRed >= 0) return { title, verdict: `PICAT LA PASUL ${firstRed + 1}`, ok: false, steps, detail: `${steps[firstRed].nume}: ${steps[firstRed].observat}` }
  if (last.status === 'timedOut' && steps.length === 0) return { title, verdict: 'EXPIRAT ÎNAINTE DE PRIMUL PAS', ok: false, steps, detail: message }
  return { title, verdict: steps.length ? 'PICAT LA VERIFICAREA FINALĂ' : 'PICAT', ok: false, steps, detail: message }
}

export function markdown(report, versiune, candidate = false) {
  const verdicts = journeys(report).map(verdict)
  const cell = text => String(text ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')
  const failed = verdicts.filter(v => !v.ok).length
  const headline = verdicts.length === 0
    ? '**NICIUN DRUM NU A RULAT. Raportul gol nu e un rezultat; versiunea nu merge mai departe.**'
    : failed ? `**${failed} din ${verdicts.length} drumuri nu au trecut. Versiunea nu merge mai departe.**` : `**Toate cele ${verdicts.length} drumuri au trecut.**`
  const context = candidate ? 'Proba folosește executabilul candidatului dintr-un folder de test și profiluri QA separate.' : 'Fiecare drum merge cap-coadă în aplicația instalată, pornită pe profilul de drumuri.'
  const lines = [`# Drumurile de zi pe ${versiune}`, '', headline, '', `Rulat: ${new Date(report.stats?.startTime ?? Date.now()).toISOString()}. ${context}`, '']
  for (const v of verdicts) {
    lines.push(`## ${v.title}: ${v.verdict}`, '')
    if (v.detail) lines.push(`> ${cell(v.detail)}`, '')
    lines.push('| Pas | Ce trebuia să vezi | Rezultat | Captură |', '|---|---|---|---|')
    for (const s of v.steps) lines.push(`| ${cell(s.nume)} | ${cell(s.asteptat)} | ${s.ok ? 'trecut' : 'PICAT: ' + cell(s.observat)} | [${s.captura}](capturi/${s.captura}) |`)
    if (!v.steps.length) lines.push(`| (fără pași) | | ${v.ok ? 'trecut' : cell(v.verdict)} | |`)
    lines.push('')
  }
  return { text: lines.join('\n'), ok: verdicts.length > 0 && failed === 0 }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [folder, versiune, target] = process.argv.slice(2)
  if (!folder || !versiune) { console.error('folosire: node rezultat.mjs <folder> <versiune>'); process.exit(2) }
  const report = JSON.parse(readFileSync(path.join(folder, 'playwright.json'), 'utf8'))
  const { text, ok } = markdown(report, versiune, target === '--candidat')
  writeFileSync(path.join(folder, 'REZULTAT.md'), text, 'utf8')
  console.log(path.join(folder, 'REZULTAT.md'))
  process.exit(ok ? 0 : 1)
}
