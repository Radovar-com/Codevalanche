import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const schema = 'CODEVALANCHE_PLAYLIST_REPORT_V1'
const limitMs = 40 * 60_000
const terminal = new Set(['passed', 'failed', 'skipped'])
const missingProvenance = [
  'Commitul sursă, starea copiei de lucru și SHA-256 pentru PLAYLIST.md și sursele runnerului/probelor.',
  'Versiunile schemelor și SHA-256 pentru fixture-uri, datele dedicate și starea inițială a profilurilor de test.',
  'Identitatea EXE observată per bandă și lista codurilor per bandă nu sunt în raportul agregat; el raportează hashul comun, totalurile și runId-urile.',
]

function require(condition, label, message) {
  if (!condition) throw new Error(label + ': ' + message)
}

function registerRunId(id, seen, label) {
  require(typeof id === 'string' && /^[a-z0-9_-]{1,80}$/iu.test(id), label, 'runId lipsă sau invalid.')
  const key = id.toLowerCase()
  require(!seen.has(key), label, 'runId refolosit: ' + id + '.')
  seen.add(key)
}

function normalizeHash(value, label) {
  require(typeof value === 'string' && /^[a-f0-9]{64}$/iu.test(value), label, 'SHA-256 EXE lipsă sau invalid.')
  return value.toLowerCase()
}

function duration(report, label) {
  const instant = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value)) return NaN
    const ms = Date.parse(value)
    const normalized = value.length === 20 ? value.replace('Z', '.000Z') : value
    return Number.isFinite(ms) && new Date(ms).toISOString() === normalized ? ms : NaN
  }
  const elapsed = instant(report.finishedAt) - instant(report.startedAt)
  require(Number.isSafeInteger(elapsed) && elapsed > 0, label, 'durată invalidă; sunt necesare două marcaje UTC în ordine.')
  return elapsed
}

function checkLanes(report, seen, label) {
  require(Array.isArray(report.lanes) && report.lanes.length === 4, label, 'sunt necesare exact patru benzi raportate.')
  const numbers = new Set()
  let total = 0
  for (const lane of report.lanes) {
    require([1, 2, 3, 4].includes(lane?.number) && !numbers.has(lane.number), label, 'numere de bandă duplicate sau invalide.')
    const laneLabel = label + ', banda ' + lane.number
    require(lane.available === true && Number.isSafeInteger(lane.total) && lane.total > 0, laneLabel, 'lipsește un raport disponibil și nevid.')
    registerRunId(lane.runId, seen, laneLabel)
    numbers.add(lane.number)
    total += lane.total
  }
  require(total === report.total, label, 'totalul benzilor diferă de totalul raportului.')
}

function readReport(report, parallel, seen, label) {
  require(report?.schema === schema && report.invalid === false, label, 'raport invalid sau schemă necunoscută.')
  require(report.set === 'Tot' && report.selectionCode === undefined, label, 'este necesar setul Tot integral.')
  require(report.runnerStatus === 'finished', label, 'raportul trebuie să fie finalizat.')
  registerRunId(report.runId, seen, label)
  require(report.missing === 0, label, 'există probe lipsă sau contorul lor lipsește.')
  require(Array.isArray(report.tests) && Number.isSafeInteger(report.total) && report.total > 0
    && report.tests.length === report.total, label, 'totalul declarat nu corespunde listei de probe.')

  const verdicts = new Map()
  const counts = { passed: 0, failed: 0, skipped: 0, awaitingData: 0 }
  for (const row of report.tests) {
    require(typeof row?.id === 'string' && /^T(?!000$)\d{3,}$/u.test(row.id), label, 'cod de probă invalid.')
    require(!verdicts.has(row.id), label, 'cod de probă duplicat: ' + row.id + '.')
    require(terminal.has(row.status), label, 'lipsește verdictul terminal pentru ' + row.id + '.')
    verdicts.set(row.id, row.status)
    counts[row.status]++
  }
  for (const [key, value] of Object.entries(counts)) {
    require(report[key] === value, label, 'contor inconsecvent: ' + key + '.')
  }
  // In V1 "complete" means every case passed, not that every case has a verdict.
  const allPassed = counts.passed === report.total
  require(report.complete === allPassed && report.exitCode === (allPassed ? 0 : 1), label, 'indicatorii complete și exitCode nu corespund verdictelor.')

  const elapsed = duration(report, label)
  const observed = report.tools?.installedApp
  let hash
  if (parallel) {
    checkLanes(report, seen, label)
    require(elapsed < limitMs, label, 'durata celor patru benzi trebuie să fie sub 40 min.')
    hash = normalizeHash(report.exeSha256, label)
    if (observed !== undefined) require(normalizeHash(observed?.sha256, label) === hash, label, 'SHA-256 EXE contradictoriu în raport.')
  } else {
    require(report.lanes === undefined, label, 'un raport serial nu poate fi un raport agregat pe benzi.')
    require(observed?.observed === true && observed.runId === report.runId, label, 'identitatea EXE nu a fost observată pentru rularea serială.')
    hash = normalizeHash(observed.sha256, label)
    if (report.exeSha256 !== undefined) require(normalizeHash(report.exeSha256, label) === hash, label, 'SHA-256 EXE contradictoriu în raport.')
  }
  return { hash, elapsed, verdicts, runId: report.runId }
}

function compareVerdicts(reference, candidate, label) {
  for (const id of [...new Set([...reference.keys(), ...candidate.keys()])].sort()) {
    const before = reference.get(id)
    const after = candidate.get(id)
    require(before === after, label, id + ' diferă: ' + (before ?? 'cod absent') + ' / ' + (after ?? 'cod absent') + '.')
  }
}

export function compareTotPairs(pairs) {
  require(Array.isArray(pairs) && pairs.length === 2, 'Comparație', 'sunt necesare exact două perechi serial/4 benzi.')
  const seen = new Set()
  let baseline
  const results = pairs.map((pair, index) => {
    const label = 'Perechea ' + (index + 1)
    const serial = readReport(pair?.serial, false, seen, label + ', serial')
    const parallel = readReport(pair?.parallel, true, seen, label + ', 4 benzi')
    baseline ??= serial
    require(serial.hash === baseline.hash && parallel.hash === baseline.hash, label, 'SHA-256 EXE diferit între rapoarte.')
    compareVerdicts(baseline.verdicts, serial.verdicts, label + ', serial față de referință')
    compareVerdicts(serial.verdicts, parallel.verdicts, label + ', serial față de 4 benzi')
    return {
      serialRunId: serial.runId, parallelRunId: parallel.runId, lanes: 4,
      serialDurationMs: serial.elapsed, parallelDurationMs: parallel.elapsed,
    }
  })
  return { equivalent: true, exeSha256: baseline.hash, total: baseline.verdicts.size, pairs: results, missingProvenance: [...missingProvenance] }
}

async function readInput(file, index) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    throw new Error('Raportul ' + (index + 1) + ' nu a putut fi citit (' + error.code + ').')
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/u, ''))
  } catch {
    throw new Error('Raportul ' + (index + 1) + ' nu conține JSON valid.')
  }
}

async function main(files) {
  if (files.length !== 4) throw new Error('Utilizare: node teste/compara-benzi.mjs <serial1.json> <benzi1.json> <serial2.json> <benzi2.json>')
  const [serial1, parallel1, serial2, parallel2] = await Promise.all(files.map(readInput))
  const result = compareTotPairs([{ serial: serial1, parallel: parallel1 }, { serial: serial2, parallel: parallel2 }])
  console.log(JSON.stringify(result, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error('Dovada echivalenței a fost refuzată. ' + error.message)
    process.exitCode = 1
  })
}
