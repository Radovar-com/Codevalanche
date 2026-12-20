import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { parsePlaylist } from './playlist.mjs'
import { ensureRunStage, writeRunReport, assertPlainPath } from './report-files.mjs'
import { selectedLaneRows } from './lanes.mjs'
import { assertRunnerExecutable, laneInstallRoot, assertLaneExecutableHash } from './report-preflight.mjs'

async function main() {
const run = await ensureRunStage()
if (process.argv[2] === 'validate-code') {
  const rows = parsePlaylist(await readFile(path.resolve(import.meta.dirname, '../PLAYLIST.md'), 'utf8'))
  const code = process.argv[3]
  if (!/^T(?!000$)\d{3,}$/u.test(code ?? '') || !selectedLaneRows(rows, run).some(row => row.id === code)) {
    console.error('Codul cerut nu există în playlist sau nu aparține setului ales.')
    process.exitCode = 1
  }
  return
}
if (process.argv[2] === 'preflight') {
  if (!process.env.PLAYLIST_EXE) throw new Error('Nu a fost găsit executabilul instalat.')
  const exe = await realpath(process.env.PLAYLIST_EXE)
  const profileRoot = await realpath(run.profileRoot)
  const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
  for (const root of [...roots]) { try { roots.push(await realpath(root)) } catch { /* Optional Programs root is absent. */ } }
  const bytes = await readFile(exe)
  assertLaneExecutableHash(bytes, process.env.PLAYLIST_LANE_EXE_SHA256)
  const installRoot = laneInstallRoot(exe, bytes, profileRoot, run.lane)
  let receipt
  if (exe.toLowerCase().startsWith(path.join(installRoot, 'installed').toLowerCase() + path.sep)) {
    const receiptPath = await assertPlainPath(path.join(installRoot, 'control', 'test-install.json'))
    receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
  }
  assertRunnerExecutable({ exe, bytes, profileRoot: installRoot, programRoots: roots, receipt })
  console.log('Executabilul instalat declară profilul separat pentru teste.')
  return
}
const resultPath = path.join(run.report, 'rezultat.json')
const buildGuardStatus = process.env.PLAYLIST_BUILD_GUARD_STATUS
const invalidSelection = process.env.PLAYLIST_SELECTION_INVALID === '1'
const selectionWarning = 'Codul cerut nu există în setul ales. Testele nu au pornit; profilul live nu a fost resetat.'
const blockedBuild = ['active', 'unavailable'].includes(buildGuardStatus)
const buildWarning = buildGuardStatus === 'active'
  ? 'Calculatorul este ocupat de o compilare. Testele nu au pornit; profilul live nu a fost resetat.'
  : 'Nu se pot verifica compilările active. Testele nu au pornit; profilul live nu a fost resetat.'
let existing
try { existing = JSON.parse(await readFile(resultPath, 'utf8')) } catch { /* Startup/configuration can fail before reporters are constructed. */ }
if (!existing || existing.runId !== run.runId || existing.schema !== 'CODEVALANCHE_PLAYLIST_REPORT_V1') {
  const rows = parsePlaylist(await readFile(path.resolve(import.meta.dirname, '../PLAYLIST.md'), 'utf8'))
  existing = await writeRunReport(run, {
    rows, results: selectedLaneRows(rows, run).filter(row => ['T002', 'T011'].includes(row.id)).map(row => ({ id: row.id, status: 'awaiting-data', observed: 'Așteaptă datele dedicate testului; acestea nu sunt salvate în proiect sau raport.' })), startedAt: new Date().toISOString(), runnerStatus: invalidSelection ? 'invalid-selection' : blockedBuild ? 'blocked-build' : 'interrupted',
    evidenceWarnings: [invalidSelection ? selectionWarning : blockedBuild ? buildWarning : 'Rularea nu a ajuns la toate probele. Verificați condițiile de pornire și raportul Playwright, dacă a fost creat.'],
  })
}
if (invalidSelection) {
  const rows = parsePlaylist(await readFile(path.resolve(import.meta.dirname, '../PLAYLIST.md'), 'utf8'))
  existing = await writeRunReport(run, { ...existing, rows, results: existing.tests, runnerStatus: 'invalid-selection', evidenceWarnings: [selectionWarning] })
} else if (blockedBuild) {
  const rows = parsePlaylist(await readFile(path.resolve(import.meta.dirname, '../PLAYLIST.md'), 'utf8'))
  existing = await writeRunReport(run, { ...existing, rows, results: existing.tests, runnerStatus: 'blocked-build', evidenceWarnings: [buildWarning] })
} else if (Number(process.env.PLAYLIST_PLAYWRIGHT_EXIT ?? 0) !== 0 && (existing.exitCode === 0 || existing.runnerStatus === 'in-progress')) {
  const rows = parsePlaylist(await readFile(path.resolve(import.meta.dirname, '../PLAYLIST.md'), 'utf8'))
  existing = await writeRunReport(run, { ...existing, rows, results: existing.tests, runnerStatus: 'interrupted', evidenceWarnings: ['Procesul de testare nu a încheiat rularea cu succes; probele singure nu autorizează livrarea.'] })
} else {
  const rows = parsePlaylist(await readFile(path.resolve(import.meta.dirname, '../PLAYLIST.md'), 'utf8'))
  existing = await writeRunReport(run, { ...existing, rows, results: existing.tests })
}
console.log(`${existing.passed} din ${existing.total} trecute; ${existing.failed} picate; ${existing.awaitingData} așteaptă date; ${existing.missing} lipsă.`)
process.exitCode = existing.exitCode === 0 ? 0 : 1
}
main().catch(() => { console.error('Pregătirea sau verificarea raportului nu a reușit. Rularea rămâne incompletă.'); process.exitCode = 1 })
