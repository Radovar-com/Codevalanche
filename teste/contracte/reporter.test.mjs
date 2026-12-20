import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import RomanianReporter from '../reporters/romanian.ts'
import { parsePlaylist } from '../lib/playlist.mjs'
import { ensureRunStage } from '../lib/report-files.mjs'

test('real reporter writes Romanian counts and retains awaiting-data without claiming an EXE run', async () => {
  const names = ['PLAYLIST_RUN_ID', 'PLAYLIST_SET', 'PLAYLIST_STAGE_DIR', 'PLAYLIST_PROFILE_ROOT']
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]))
  try {
    process.env.PLAYLIST_RUN_ID = `contract-reporter-${randomUUID()}`
    process.env.PLAYLIST_SET = 'P1'
    delete process.env.PLAYLIST_STAGE_DIR; delete process.env.PLAYLIST_PROFILE_ROOT
    const run = await ensureRunStage()
    const rows = parsePlaylist(await fs.readFile(path.resolve(import.meta.dirname, '../PLAYLIST.md'), 'utf8')).filter(row => row.priority === 'P1')
    const reporter = new RomanianReporter()
    reporter.onBegin({ metadata: { tools: { playwright: 'contract-fixture' } } }, {})
    for (const row of rows) {
      const waiting = ['T002', 'T011'].includes(row.id)
      const attachments = row.id === 'T001' ? [{ name: 'installed-app-observed', body: Buffer.from(JSON.stringify({ exe: 'C:/Synthetic/Programs/Codevalanche.exe', sha256: 'a'.repeat(64), pid: 1234, runId: run.runId, observed: true })) }] : []
      await reporter.onTestEnd({ location: { file: `${row.id}.spec.ts` }, annotations: waiting ? [{ type: 'awaiting-data', description: 'Așteaptă date dedicate.' }] : [], expectedStatus: waiting ? 'skipped' : 'passed' }, { status: waiting ? 'skipped' : 'passed', duration: 1, attachments })
    }
    const outcome = await reporter.onEnd({ status: 'passed' })
    const report = JSON.parse(await fs.readFile(path.join(run.report, 'rezultat.json'), 'utf8'))
    assert.equal(report.failed, 0)
    assert.equal(report.awaitingData, 2)
    assert.equal(report.passed, rows.length - 2)
    assert.equal(report.complete, false)
    assert.equal(report.exitCode, 1)
    assert.equal(outcome.status, 'failed')
    assert.equal(report.playwrightReportAvailable, false)
    assert.equal(report.tools.installedApp.sha256, 'a'.repeat(64))
    assert.equal(report.tools.installedApp.runId, run.runId)
    assert.deepEqual(report.tools.installedApp.pids, [1234])
    assert.match(await fs.readFile(path.join(run.report, 'raport.html'), 'utf8'), /Așteaptă date/u)
  } finally {
    for (const name of names) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]
  }
})

test('listing-only reporter does not turn discovery into a failed application run', async () => {
  const reporter = new RomanianReporter({ listOnly: true })
  assert.equal(await reporter.onEnd({ status: 'passed' }), undefined)
})

test('a requested single test has its own complete report without shrinking an unfiltered Tot run', async () => {
  const names = ['PLAYLIST_RUN_ID', 'PLAYLIST_SET', 'PLAYLIST_CODE', 'PLAYLIST_STAGE_DIR', 'PLAYLIST_PROFILE_ROOT']
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]))
  try {
    for (const code of ['T113', undefined]) {
      process.env.PLAYLIST_RUN_ID = `contract-selection-${randomUUID()}`
      process.env.PLAYLIST_SET = 'Tot'
      if (code) process.env.PLAYLIST_CODE = code; else delete process.env.PLAYLIST_CODE
      delete process.env.PLAYLIST_STAGE_DIR; delete process.env.PLAYLIST_PROFILE_ROOT
      const run = await ensureRunStage()
      const reporter = new RomanianReporter()
      reporter.onBegin({ metadata: { tools: { playwright: 'contract-only-no-exe' } } }, {})
      await reporter.onTestEnd({ location: { file: 'T113.spec.ts' }, annotations: [], expectedStatus: 'passed' },
        { status: 'passed', duration: 1, attachments: [] })
      const outcome = await reporter.onEnd({ status: 'passed' })
      const report = JSON.parse(await fs.readFile(path.join(run.report, 'rezultat.json'), 'utf8'))
      if (code) {
        assert.equal(report.total, 1)
        assert.equal(report.missing, 0)
        assert.equal(report.complete, true)
        assert.equal(report.selectionCode, 'T113')
        assert.equal(outcome.status, 'passed')
      } else {
        assert.ok(report.total > 200)
        assert.ok(report.missing > 200)
        assert.equal(report.complete, false)
        assert.equal(outcome.status, 'failed')
      }
      assert.equal(report.tools.installedApp, undefined)
    }
  } finally {
    for (const name of names) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]
  }
})
