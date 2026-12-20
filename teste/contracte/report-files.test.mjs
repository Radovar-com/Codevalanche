import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { runEnvironment, ensureRunStage, copyReportEvidence, collectApplicationJournal, writeRunReport } from '../lib/report-files.mjs'

test('run staging is exactly profile/artifacts/run-id, never live or a foreign profile', () => {
  const env = { APPDATA: 'C:/Synthetic/Roaming', PLAYLIST_RUN_ID: 'guard', PLAYLIST_SET: 'P1' }
  const run = runEnvironment(env)
  assert.match(run.stage.replaceAll('\\', '/'), /creator-desktop-test\/artifacts\/guard$/u)
  for (const override of [{ PLAYLIST_STAGE_DIR: path.join(run.profileRoot, 'live') }, { PLAYLIST_PROFILE_ROOT: 'C:/Synthetic/Roaming/creator-desktop' }, { PLAYLIST_RUN_ID: '../outside' }, { PLAYLIST_CODE: '../T001' }]) {
    assert.throws(() => runEnvironment({ ...env, ...override }))
  }
})

test('a single-test selection cannot hide failure, another test result or an out-of-set code', async () => {
  const run = await ensureRunStage({ ...process.env, PLAYLIST_RUN_ID: `contract-scope-${randomUUID()}`, PLAYLIST_SET: 'Tot', PLAYLIST_CODE: 'T113', PLAYLIST_STAGE_DIR: undefined, PLAYLIST_PROFILE_ROOT: undefined })
  const rows = [
    { id: 'T113', priority: 'P2', action: 'Contract', expected: 'No app' },
    { id: 'T114', priority: 'P2', action: 'Contract', expected: 'No app' },
  ]
  const failed = await writeRunReport(run, { rows, results: [{ id: 'T113', status: 'failed' }] })
  assert.equal(failed.failed, 1)
  assert.equal(failed.exitCode, 1)
  const unexpected = await writeRunReport(run, { rows, results: [{ id: 'T113', status: 'passed' }, { id: 'T114', status: 'passed' }] })
  assert.equal(unexpected.invalid, true)
  assert.equal(unexpected.complete, false)
  assert.equal(unexpected.exitCode, 1)
  await assert.rejects(writeRunReport({ ...run, set: 'P1' }, { rows, results: [] }), /nu aparține selecției/u)
})

test('copied text evidence is redacted and evidence outside staging is never copied', async () => {
  const run = await ensureRunStage({ ...process.env, PLAYLIST_RUN_ID: `contract-files-${randomUUID()}`, PLAYLIST_SET: 'P1', PLAYLIST_STAGE_DIR: undefined, PLAYLIST_PROFILE_ROOT: undefined })
  const source = path.join(run.stage, 'contract.json')
  await fs.writeFile(source, JSON.stringify({ token: 'synthetic-private', safe: 7 }))
  const result = await copyReportEvidence(run, 'T001', [{ name: 'Contract fixture', path: source }, { name: 'Outside', path: path.join(import.meta.dirname, '../../package.json') }])
  assert.equal(result.evidence.length, 1)
  assert.equal(result.warnings.length, 1)
  const copied = JSON.parse(await fs.readFile(path.join(run.report, result.evidence[0].path), 'utf8'))
  assert.equal(copied.token, '[ascuns]')
  assert.equal(copied.safe, 7)
  // Preserve all contract evidence under the dedicated profile; no cleanup outside it.
})

test('the app journal collector joins restart segments and filters other tests/run IDs', async () => {
  const run = await ensureRunStage({ ...process.env, PLAYLIST_RUN_ID: `contract-journal-${randomUUID()}`, PLAYLIST_SET: 'P1', PLAYLIST_STAGE_DIR: undefined, PLAYLIST_PROFILE_ROOT: undefined })
  // A nested synthetic profile is solely a collector unit fixture, never an app launch.
  const profileRoot = path.join(run.stage, 'synthetic-profile')
  const live = path.join(profileRoot, 'live')
  await fs.mkdir(live, { recursive: true })
  const now = Date.now()
  const row = { time: new Date(now).toISOString(), runId: run.runId, testId: 'T001', action: 'test.begin', screen: 'native' }
  await fs.writeFile(path.join(live, 'playlist-actions-alpha.jsonl'), JSON.stringify(row) + '\n' + JSON.stringify({ ...row, testId: 'T003' }) + '\n')
  await fs.writeFile(path.join(live, 'playlist-actions-beta.jsonl'), JSON.stringify({ ...row, action: 'window-close' }) + '\n')
  const result = await collectApplicationJournal({ profileRoot, runId: run.runId, testId: 'T001', startedAt: now - 1000, finishedAt: now + 1000 })
  assert.equal(result.actions.length, 2)
  assert.deepEqual(result.actions.map(item => item.action).sort(), ['test.begin', 'window-close'])
})
