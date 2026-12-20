import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { ensureRunStage, collectNativeRunFailureWitness, copyReportEvidence } from '../lib/report-files.mjs'

const nativeRun = 'run_1_11111111-1111-4111-8111-111111111111'
const at = Date.UTC(2026, 10, 7, 4, 0, 0)
async function fixture() {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-native-witness-'))
  const env = { APPDATA: path.join(temporary, 'Roaming'), PLAYLIST_RUN_ID: `contract-${randomUUID()}`, PLAYLIST_SET: 'Tot' }
  const run = await ensureRunStage(env)
  await fs.mkdir(path.join(run.profileRoot, 'control'), { recursive: true })
  await fs.writeFile(path.join(run.profileRoot, 'control', 'session.json'), JSON.stringify({ schema: 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1', profile: 'creator-desktop-test', runId: run.runId, pid: 4321 }))
  const journal = path.join(run.profileRoot, 'live', 'agent-events-v2', 'events.jsonl')
  const input = { profileRoot: run.profileRoot, runId: run.runId, testId: 'T144', pid: 4321, startedAt: at, finishedAt: at + 10_000 }
  const event = (seq, kind, payload = {}) => ({ v: 1, runId: nativeRun, seq, ts: new Date(at + 1000).toISOString(), kind, payloadV: 1, payload })
  const write = async text => { await fs.mkdir(path.dirname(journal), { recursive: true }); await fs.writeFile(journal, text) }
  return { temporary, env, run, input, journal, event, write }
}

test('owned native journal is projected without prompts, accounts, output or arbitrary codes', async () => {
  const f = await fixture()
  const rows = [
    f.event(1, 'run.started', { goal: 'fixture-private-prompt', actor: { account: 'fixture-private-account' }, status: 'running' }),
    f.event(2, 'tool.requested', { capabilityId: 'external_agent.run', input: { prompt: 'fixture-private-prompt', env: { key: 'fixture-private-key' } } }),
    f.event(3, 'evidence.added', { kind: 'native_tool_request', content: JSON.stringify({ method: 'item/tool/call', params: { tool: 'browser_snapshot', arguments: { url: 'https://fixture.invalid/private', key: 'fixture-private-key' } } }) }),
    f.event(4, 'tool.stdout', { chunk: 'fixture-private-output', toolName: 'sk-proj-fixture-private-secret' }),
    f.event(5, 'tool.failed', { capabilityId: 'native.tool.call', error: { code: 'process_failed', message: 'C:/fixture-private/path' } }),
    f.event(6, 'run.failed', { reason: 'sk-proj-fixture-private-secret', status: 'fixture-private-status' }),
  ]
  await f.write(rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  const result = await collectNativeRunFailureWitness(f.input, f.env)
  assert.equal(result.events.length, 6)
  assert.equal(result.events[2].toolName, 'browser_snapshot')
  assert.equal(result.events[4].errorCode, 'process_failed')
  assert.equal(result.events[5].reason, 'other')
  assert.equal(result.events[5].status, 'other')
  const allowed = new Set(['runId', 'seq', 'kind', 'status', 'reason', 'errorCode', 'capabilityId', 'toolName'])
  for (const row of result.events) assert.ok(Object.keys(row).every(key => allowed.has(key)))
  assert.doesNotMatch(JSON.stringify(result), /fixture-private|sk-proj-|fixture\.invalid|C:\//u)
  assert.equal(result.partial, false)
})

test('foreign profile, batch run and owned-process marker are refused', async () => {
  const f = await fixture()
  await f.write(JSON.stringify(f.event(1, 'run.started')) + '\n')
  await assert.rejects(collectNativeRunFailureWitness({ ...f.input, profileRoot: path.join(f.temporary, 'foreign') }, f.env))
  await assert.rejects(collectNativeRunFailureWitness({ ...f.input, runId: 'foreign-run' }, f.env))
  await assert.rejects(collectNativeRunFailureWitness({ ...f.input, pid: 9999 }, f.env))
})

test('journal hard links and redirected journal directories are refused', async () => {
  const hard = await fixture()
  await fs.mkdir(path.dirname(hard.journal), { recursive: true })
  const outside = path.join(hard.temporary, 'shared-events.jsonl')
  await fs.writeFile(outside, JSON.stringify(hard.event(1, 'run.started')) + '\n')
  await fs.link(outside, hard.journal)
  await assert.rejects(collectNativeRunFailureWitness(hard.input, hard.env))
  const redirected = await fixture()
  const target = path.join(redirected.temporary, 'redirected')
  await fs.mkdir(target, { recursive: true })
  await fs.writeFile(path.join(target, 'events.jsonl'), JSON.stringify(redirected.event(1, 'run.started')) + '\n')
  await fs.mkdir(path.join(redirected.run.profileRoot, 'live'), { recursive: true })
  await fs.symlink(target, path.dirname(redirected.journal), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(collectNativeRunFailureWitness(redirected.input, redirected.env))
})

test('large append-only tails retain complete latest events and mark a partial trailing record', async () => {
  const f = await fixture()
  await f.write('fixture-private-oversized-line'.repeat(100_000) + '\n' + JSON.stringify(f.event(40, 'tool.started', { capabilityId: 'external_agent.run' })) + '\n' + JSON.stringify(f.event(41, 'run.failed', { reason: 'process_failed' })) + '\n' + '{"kind":"fixture-private-incomplete')
  const result = await collectNativeRunFailureWitness(f.input, f.env)
  assert.deepEqual(result.events.map(row => row.seq), [40, 41])
  assert.equal(result.partial, true)
  assert.equal(result.truncated, true)
  assert.doesNotMatch(JSON.stringify(result), /fixture-private/u)
})

test('event budget and time window exclude stale, future and invalid identifiers', async () => {
  const f = await fixture()
  const rows = Array.from({ length: 700 }, (_, index) => f.event(index + 1, 'tool.stdout', { chunk: 'fixture-private-output' }))
  rows.push({ ...f.event(701, 'run.finished'), ts: new Date(at - 20_000).toISOString() })
  rows.push({ ...f.event(702, 'run.finished'), ts: new Date(at + 20_000).toISOString() })
  rows.push({ ...f.event(703, 'run.finished'), runId: 'C:/fixture-private/path' })
  await f.write(rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  const result = await collectNativeRunFailureWitness(f.input, f.env)
  assert.equal(result.events.length, 512)
  assert.equal(result.events.at(-1).seq, 700)
  assert.equal(result.truncated, true)
  assert.doesNotMatch(JSON.stringify(result), /fixture-private/u)
})

test('path-backed native witness is copied by the actual Romanian report evidence collector', async () => {
  const f = await fixture()
  await f.write(JSON.stringify(f.event(1, 'run.started')) + '\n')
  const witness = await collectNativeRunFailureWitness(f.input, f.env)
  const file = path.join(f.run.stage, 'native-run-failure.json')
  await fs.writeFile(file, JSON.stringify(witness))
  const copied = await copyReportEvidence(f.run, 'T144', [{ name: 'Starea nativă la eșec', path: file }])
  assert.equal(copied.evidence.length, 1)
  const result = JSON.parse(await fs.readFile(path.join(f.run.report, copied.evidence[0].path), 'utf8'))
  assert.equal(result.events[0].runId, nativeRun)
})
