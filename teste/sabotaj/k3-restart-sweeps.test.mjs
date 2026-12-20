import assert from 'node:assert/strict'
import { test } from 'node:test'
import { postQuitResumeSweeps, postQuitResumeWitness } from './k3-restart-sweeps.ts'

const startedAt = Date.parse('2026-12-02T09:00:00.000Z')
const timestamp = milliseconds => new Date(startedAt + milliseconds).toISOString()
const line = (milliseconds, elapsed, name, record) =>
  `${timestamp(milliseconds)} +${elapsed.toFixed(3)}ms [info] [codevalanche-desktop] ${name} ${JSON.stringify(record)}\r\n`
const boot = (milliseconds = 100, flags = { enabled: true, resumeSweep: true }) =>
  line(milliseconds, 90, 'background beat', flags)
const ledger = (outcome = 'ok') => line(125, 110, 'boot.native.fn3-parked-work', {
  schema: 'codevalanche.desktop.boot-timeline@1', event: 'native.fn3-parked-work', utc: timestamp(125), elapsedMs: 110, outcome,
})
const sweep = (elapsed, tenant = 'local-dev', refusal = null) =>
  line(elapsed + 10, elapsed, 'background resume sweep', { tenant, report: { scanned: 1, candidates: 0, refusal } })

test('two clean guest sweeps on the restarted instance bracket the resume pass', () => {
  assert.deepEqual(postQuitResumeSweeps(boot() + ledger() + sweep(15100) + sweep(75104), startedAt), [
    { utc: timestamp(15110), elapsedMs: 15100 },
    { utc: timestamp(75114), elapsedMs: 75104 },
  ])
})

test('the K3 witness exports only the four scheduler facts and replays after redaction', () => {
  const log = boot(100, { enabled: true, resumeSweep: true, path: 'synthetic-private-path' }) + ledger()
    + line(15110, 15100, 'background resume sweep', {
      tenant: 'local-dev', report: { refusal: null, text: 'synthetic-private-text' },
    }) + sweep(75104)
  const witness = postQuitResumeWitness(log, startedAt)
  assert.equal(witness.lines.length, 4)
  const redacted = witness.lines.join('\n')
  assert.doesNotMatch(redacted, /synthetic-private|scanned|candidates/u)
  assert.deepEqual(postQuitResumeWitness(redacted, startedAt), witness)
})

test('a previous launch or a disabled scheduler cannot supply the proof', () => {
  assert.deepEqual(postQuitResumeSweeps(boot(-100) + ledger() + sweep(15100) + sweep(75104), startedAt), [])
  for (const flags of [{ enabled: false, resumeSweep: true }, { enabled: true, resumeSweep: false }]) {
    assert.deepEqual(postQuitResumeSweeps(boot(100, flags) + ledger() + sweep(15100) + sweep(75104), startedAt), [])
  }
})

test('a missing or unavailable parked ledger cannot prove that restart-resume ran', () => {
  assert.deepEqual(postQuitResumeSweeps(boot() + sweep(15100) + sweep(75104), startedAt), [])
  assert.deepEqual(postQuitResumeSweeps(boot() + ledger('unavailable') + sweep(15100) + sweep(75104), startedAt), [])
})

test('another tenant, a refused sweep and duplicate or too-close guest sweeps do not finish the pair', () => {
  const logs = boot() + ledger() + sweep(15100) + sweep(75101, 'acct-other') + sweep(75102, 'local-dev', 'tenant_session_missing')
    + sweep(15100) + sweep(75099)
  assert.deepEqual(postQuitResumeSweeps(logs, startedAt), [{ utc: timestamp(15110), elapsedMs: 15100 }])
})

test('a second boot marker makes the isolated log ambiguous', () => {
  assert.deepEqual(postQuitResumeSweeps(boot() + ledger() + sweep(15100) + boot(25000) + sweep(75104), startedAt), [])
})

test('malformed rows and non-scheduler messages do not count as sweep receipts', () => {
  const malformed = `${timestamp(75110)} +75100.000ms [info] [codevalanche-desktop] background resume sweep {"tenant":\r\n`
  const lookalike = line(75110, 75100, 'unrelated background resume sweep', { tenant: 'local-dev', report: { refusal: null } })
  const incomplete = line(75111, 75101, 'background resume sweep', { tenant: 'local-dev', report: {} })
  assert.deepEqual(postQuitResumeSweeps(boot() + ledger() + sweep(15100) + malformed + lookalike + incomplete, startedAt),
    [{ utc: timestamp(15110), elapsedMs: 15100 }])
})
