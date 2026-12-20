import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isPlaylistSet, parsePlaylist } from './lib/playlist.mjs'
import { hasLaneExecutableEvidence, mergeLaneResults, planPlaylistLanes, runPlaylistLanes } from './lib/lanes.mjs'
import { assertPlainPath } from './lib/report-files.mjs'
import { buildRunReport, renderRomanianReport } from './lib/report.mjs'
import { laneInstallRoot } from './lib/report-preflight.mjs'
import { readRunQuarantine } from './lib/carantina.mjs'

async function runLane(lane, { exe, sha256, set, directory, host, repo }) {
  const reportDir = path.join(directory, 'banda-' + lane.number)
  const exit = await new Promise(resolve => {
    const child = spawn(host, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(repo, 'teste/run.ps1'), '-Set', set, '-Exe', exe, '-Raport', reportDir], {
      cwd: repo, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, PLAYLIST_LANE: String(lane.number), PLAYLIST_LANE_EXE_SHA256: sha256 },
    })
    child.once('error', () => resolve(null))
    child.once('close', resolve)
  })
  try {
    const owner = JSON.parse(await fs.readFile(await assertPlainPath(path.join(reportDir, '.playlist-run.json')), 'utf8'))
    const report = JSON.parse(await fs.readFile(await assertPlainPath(path.join(reportDir, 'rezultat.json')), 'utf8'))
    if (owner.schema !== 'CODEVALANCHE_PLAYLIST_REPORT_OWNER_V1' || owner.runId !== report.runId
        || report.schema !== 'CODEVALANCHE_PLAYLIST_REPORT_V1' || report.set !== set || report.invalid
        || !hasLaneExecutableEvidence(report, sha256)
        || (exit === 0) !== (report.exitCode === 0)) throw new Error('Identitate raport invalidă.')
    return report
  } catch {
    return null
  }
}

async function main([set, requestedExe, requestedReport, ...extra]) {
  if (process.platform !== 'win32' || !isPlaylistSet(set) || !requestedExe || extra.length) {
    throw new Error('Utilizare: node teste/run-lanes.mjs P1|Tot|Misiuni|Calitate-Haos <EXE instalat> [folder nou pentru raport]')
  }
  const repo = path.resolve(import.meta.dirname, '..')
  await fs.access(path.join(repo, 'node_modules/@playwright/test/cli.js'))
  const exe = await fs.realpath(await assertPlainPath(requestedExe))
  const bytes = await fs.readFile(exe)
  laneInstallRoot(exe, bytes, '', 1)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const rows = parsePlaylist(await fs.readFile(path.join(repo, 'teste/PLAYLIST.md'), 'utf8'))
  const plan = planPlaylistLanes(rows, set)
  const host = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const runId = 'benzi-' + randomUUID()
  const directory = await assertPlainPath(requestedReport || path.join(repo, '..', '_teste/rapoarte', runId))
  await fs.mkdir(path.dirname(directory), { recursive: true })
  await fs.mkdir(directory)
  const startedAt = new Date().toISOString()
  await fs.writeFile(path.join(directory, 'plan.json'), JSON.stringify({
    runId, set, startedAt, sha256, lanes: plan.map(lane => ({
      number: lane.number, cdpPort: lane.cdpPort, tests: lane.rows.map(row => row.id),
    })),
  }, null, 2) + '\n', { flag: 'wx' })
  const reports = await runPlaylistLanes(plan, lane => runLane(lane, { exe, sha256, set, directory, host, repo }))
  const evidenceWarnings = []
  for (const [index, lane] of plan.entries()) {
    if (lane.rows.length && !reports[index]) evidenceWarnings.push('Lipsește un raport valid pentru banda ' + lane.number + '.')
  }
  let results = []
  try { results = mergeLaneResults(plan, reports) }
  catch { evidenceWarnings.push('Rapoartele benzilor nu respectă împărțirea probelor.') }
  const runnerStatus = evidenceWarnings.length || reports.some(report => report && report.runnerStatus !== 'finished')
    ? 'interrupted' : 'finished'
  const quarantine = readRunQuarantine(startedAt)
  const report = buildRunReport({ rows, results, set, runId, startedAt, runnerStatus, quarantine: quarantine.entries,
    evidenceWarnings: [...evidenceWarnings, ...quarantine.warnings], playwrightReportAvailable: false })
  report.exeSha256 = sha256
  report.lanes = plan.filter(lane => lane.rows.length).map(lane => ({
    number: lane.number, total: lane.rows.length, available: Boolean(reports[lane.number - 1]),
    runId: reports[lane.number - 1]?.runId,
  }))
  await fs.writeFile(path.join(directory, 'raport.html'), renderRomanianReport(report), { flag: 'wx' })
  await fs.writeFile(path.join(directory, 'rezultat.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log('Raport comun: ' + path.join(directory, 'raport.html'))
  process.exitCode = report.exitCode
}

main(process.argv.slice(2)).catch(error => {
  console.error('Rularea pe benzi a fost refuzată. ' + (error.code ?? error.message))
  process.exitCode = 1
})
