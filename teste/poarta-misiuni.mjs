#!/usr/bin/env node
// Verdictul Misiunilor, calculat doar din rezultat.json scris de runner.
//
// node teste/poarta-misiuni.mjs <raport-1> <raport-2> [...]
//
// Fiecare argument este un folder de raport (cu rezultat.json). Poarta trece
// doar dacă ultimele două rulări complete au, fiecare, T401–T420 toate
// „passed”, pe același EXE (același SHA-256). Un cod care lipsește, e sărit,
// așteaptă date sau nu a pornit este FAIL. Nimeni nu scrie verdictul de mână:
// scriptul îl calculează și îl scrie în poarta-misiuni.json lângă ultimul raport.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const CODES = Array.from({ length: 20 }, (_, i) => `T${401 + i}`)

export function readReport(dir) {
  const file = path.join(dir, 'rezultat.json')
  if (!fs.existsSync(file)) return { dir, error: 'lipsește rezultat.json', tests: [] }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { dir, data, sha256: data.tools?.installedApp?.sha256 ?? null, tests: data.tests ?? [] }
  } catch (error) {
    return { dir, error: 'rezultat.json nu se poate citi: ' + error.message, tests: [] }
  }
}

/** Un verdict pe cod din rândurile brute ale unei rulări (sau ale mai multor rulări parțiale pe același EXE). */
export function verdicts(reports) {
  const out = Object.fromEntries(CODES.map(code => [code, 'FAIL (nerulat)']))
  for (const report of reports) {
    for (const row of report.tests) {
      if (!CODES.includes(row.id)) continue
      out[row.id] = row.status === 'passed' ? 'PASS' : `FAIL (${row.status ?? 'fără stare'})`
    }
  }
  return out
}

export function gate(rounds) {
  const problems = []
  if (rounds.length < 2) problems.push(`Sunt ${rounds.length} runde; poarta cere două runde complete.`)
  const last = rounds.slice(-2)
  const shas = new Set(last.flatMap(round => round.reports.map(r => r.sha256 ?? 'necunoscut')))
  if (shas.size !== 1 || shas.has('necunoscut')) problems.push('Rundele nu sunt pe același EXE (SHA-256 diferit sau lipsă).')
  const table = last.map(round => ({ name: round.name, verdicts: verdicts(round.reports) }))
  for (const { name, verdicts: v } of table) {
    const bad = Object.entries(v).filter(([, verdict]) => verdict !== 'PASS')
    if (bad.length) problems.push(`${name}: ${20 - bad.length}/20. ${bad.map(([code, verdict]) => `${code} ${verdict}`).join(', ')}.`)
  }
  for (const round of last) for (const r of round.reports) if (r.error) problems.push(`${r.dir}: ${r.error}`)
  return { pass: problems.length === 0, problems, table, sha256: [...shas] }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Argumente: un folder = o rundă; „a+b” = o rundă din două rapoarte parțiale pe același EXE.
  const rounds = process.argv.slice(2).map(arg => ({ name: arg, reports: arg.split('+').map(readReport) }))
  const result = gate(rounds)
  for (const { name, verdicts: v } of result.table) {
    const passed = Object.values(v).filter(x => x === 'PASS').length
    console.log(`${path.basename(name)}: ${passed}/20`)
    for (const [code, verdict] of Object.entries(v)) console.log(`  ${code} ${verdict}`)
  }
  console.log(result.pass ? 'POARTA MISIUNI: DA' : 'POARTA MISIUNI: NU\n- ' + result.problems.join('\n- '))
  const lastDir = rounds.at(-1)?.reports.at(-1)?.dir
  if (lastDir && fs.existsSync(lastDir)) {
    fs.writeFileSync(path.join(lastDir, 'poarta-misiuni.json'), JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2) + '\n')
  }
  process.exit(result.pass ? 0 : 1)
}
