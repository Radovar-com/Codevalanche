import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { resolveRunTestProfile } from '../lib/playlist.mjs'
import { ensureRunStage, writeRunReport } from '../lib/report-files.mjs'
import { publishRunReport } from '../lib/report-progress.mjs'

test('killing only the reporter fixture after onTestEnd preserves incomplete JSON, RO HTML and evidence', async () => {
  const runId = `contract-progress-${randomUUID()}`
  const profile = resolveRunTestProfile()
  const reportDir = path.join(profile, 'contracts', runId, 'export')
  const child = fork(path.join(import.meta.dirname, 'report-progress-child.mjs'), [], {
    execArgv: ['--experimental-strip-types'],
    env: { ...process.env, PLAYLIST_RUN_ID: runId, PLAYLIST_SET: 'P1', PLAYLIST_LANE_PARTITION: '', PLAYLIST_REPORT_DIR: reportDir, PLAYLIST_STAGE_DIR: '', PLAYLIST_PROFILE_ROOT: '' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let diagnostic = ''
  child.stderr.on('data', chunk => { diagnostic += chunk.toString().slice(0, 1000) })
  let timer
  try {
    const ready = await Promise.race([
      once(child, 'message').then(([message]) => message),
      once(child, 'exit').then(() => { throw new Error(`Reporter fixture exited before its record: ${diagnostic}`) }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Reporter fixture did not record the test.')), 10_000) }),
    ])
    assert.equal(ready.phase, 'test-end-recorded')
    const exited = once(child, 'exit')
    child.kill()
    await exited
    const report = JSON.parse(await fs.readFile(path.join(reportDir, 'rezultat.json'), 'utf8'))
    assert.equal(report.runId, runId)
    assert.equal(report.runnerStatus, 'in-progress')
    assert.equal(report.failed, 1)
    assert.equal(report.awaitingData, 2, 'Static skipped prerequisites survive without claiming their execution.')
    assert.equal(report.complete, false)
    assert.equal(report.exitCode, 1)
    assert.ok(report.missing > 0)
    assert.equal(report.playwrightReportAvailable, false)
    assert.equal(report.tools.installedApp, undefined, 'A reporter fixture cannot fabricate installed-app launch proof.')
    const row = report.tests.find(item => item.id === 'T001')
    assert.equal(row.evidence.length, 1)
    assert.match(await fs.readFile(path.join(reportDir, row.evidence[0].path), 'utf8'), /no installed app/u)
    assert.match(await fs.readFile(path.join(reportDir, 'raport.html'), 'utf8'), /incompletă/u)
    await assert.rejects(fs.access(path.join(reportDir, 'playwright', 'index.html')), { code: 'ENOENT' })
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited }
  }
})

test('incremental publication preserves an earlier run directory with or without its owner marker', async () => {
  const runId = `contract-preserve-${randomUUID()}`
  const run = await ensureRunStage({ ...process.env, PLAYLIST_RUN_ID: runId, PLAYLIST_SET: 'P1', PLAYLIST_LANE_PARTITION: '', PLAYLIST_STAGE_DIR: '', PLAYLIST_PROFILE_ROOT: '' })
  await writeRunReport(run, { rows: [{ id: 'T001', priority: 'P1', action: 'Contract', expected: 'No app' }], results: [], runnerStatus: 'in-progress' })
  const destination = path.join(run.profileRoot, 'contracts', runId, 'prior-report')
  await fs.mkdir(destination, { recursive: true })
  const prior = '{"runId":"prior-contract","doNotOverwrite":true}\n'
  await fs.writeFile(path.join(destination, 'rezultat.json'), prior)
  await assert.rejects(publishRunReport(run, { destination }))
  assert.equal(await fs.readFile(path.join(destination, 'rezultat.json'), 'utf8'), prior)
  await fs.writeFile(path.join(destination, '.playlist-run.json'), JSON.stringify({ schema: 'CODEVALANCHE_PLAYLIST_REPORT_OWNER_V1', runId: 'prior-contract' }))
  await assert.rejects(publishRunReport(run, { destination }))
  assert.equal(await fs.readFile(path.join(destination, 'rezultat.json'), 'utf8'), prior)
})

test('even all recorded results cannot complete a checkpoint before final suite completion', async () => {
  const runId = `contract-checkpoint-${randomUUID()}`
  const run = await ensureRunStage({ ...process.env, PLAYLIST_RUN_ID: runId, PLAYLIST_SET: 'P1', PLAYLIST_LANE_PARTITION: '', PLAYLIST_STAGE_DIR: '', PLAYLIST_PROFILE_ROOT: '' })
  const destination = path.join(run.profileRoot, 'contracts', runId, 'export')
  await writeRunReport(run, { rows: [{ id: 'T001', priority: 'P1', action: 'Contract', expected: 'No app' }], results: [{ id: 'T001', status: 'passed' }], runnerStatus: 'in-progress' })
  await publishRunReport(run, { destination, checkpoint: '0001-T001' })
  const report = JSON.parse(await fs.readFile(path.join(destination, 'rezultat.json'), 'utf8'))
  assert.equal(report.passed, 1)
  assert.equal(report.complete, false)
  assert.equal(report.exitCode, 1)
})
