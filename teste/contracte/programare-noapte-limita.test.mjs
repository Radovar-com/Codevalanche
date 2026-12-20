import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Reads the installer as text only: no Task Scheduler call, no profile write.
const installer = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'Instaleaza-Programare.ps1')
const source = fs.readFileSync(installer, 'utf8')

// ISO 8601 duration of the Task Scheduler subset (PnDTnHnMnS), in minutes.
function minutes(duration) {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration)
  assert.ok(match && duration !== 'P' && duration !== 'PT', `durată nevalidă: ${duration}`)
  const [, d = 0, h = 0, m = 0, s = 0] = match.map(v => v ?? 0)
  return Number(d) * 1440 + Number(h) * 60 + Number(m) + Number(s) / 60
}

// QA13 Tot (6 nov 2026) a durat 2 h 41 min 30 s în JSON-ul raportului, iar
// setul Tot a crescut după aceea (T601–T754). Sarcina înregistrată pe PC are
// PT8H. Scriptul din repo instala PT2H: o reinstalare oprea rularea de noapte
// la jumătate, fără raport, cu procesele copil rămase.
const LONGEST_MEASURED_TOT_MINUTES = 2 * 60 + 41.5

test('rularea de noapte Tot nu este oprită de Task Scheduler înaintea duratei măsurate', () => {
  const limit = /<ExecutionTimeLimit>([^<]+)<\/ExecutionTimeLimit>/.exec(source)
  assert.ok(limit, 'scriptul trebuie să fixeze explicit ExecutionTimeLimit (implicitul Windows este 72 h)')
  assert.ok(minutes(limit[1]) >= 2 * LONGEST_MEASURED_TOT_MINUTES,
    `ExecutionTimeLimit=${limit[1]} oprește Tot; cea mai lungă rulare Tot măsurată: ${LONGEST_MEASURED_TOT_MINUTES} min`)
})

test('o a doua pornire nu dublează rularea care încă merge', () => {
  assert.match(source, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/)
})
