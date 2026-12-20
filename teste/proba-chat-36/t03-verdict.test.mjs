import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ownStartedRun } from './t03-verdict.mjs'
const prompt = 'T03-B: verified message'
const start = (id, body, conversationId = 'c') => ({
  kind: 'run.started', runId: id, payload: { workspace: { conversationId }, studioSendV1: { prompt: body } },
})
const a = start('A', 'T03-A: old request')
const b = start('B', prompt)
test('a live A and the queued B bubble do not prove B was started', () => {
  assert.equal(ownStartedRun([a, { kind: 'queue.enqueue', payload: { prompt } }], 'c', prompt), null)
  assert.equal(ownStartedRun([a, b], 'c', prompt, ['A']), 'B')
  assert.equal(ownStartedRun([a, b], 'c', prompt, ['A', 'B']), null)
})
test('other conversations, reused words, duplicate starts and already finished runs fail closed', () => {
  for (const events of [[start('B', prompt, 'elsewhere')], [start('B', prompt + ' extra')],
    [b, start('other', prompt)], [b, { runId: 'B', kind: 'run.finished' }]]) {
    assert.equal(ownStartedRun(events, 'c', prompt), null)
  }
})
test('a queued send counts only when the matching run actually starts', () => {
  const queued = { kind: 'run.started', runId: 'C', payload: { workspace: { conversationId: 'c', queueRequest: { prompt } } } }
  assert.equal(ownStartedRun([a, queued], 'c', prompt, ['A']), 'C')
})
test('the interrupted provider can await a recovery choice without a run terminal', () => {
  const interruption = { runId: 'B', kind: 'tool.failed', payload: { error: { code: 'external_agent_interrupted_by_runtime_restart' } } }
  assert.equal(ownStartedRun([b, interruption], 'c', prompt), null)
  assert.equal(ownStartedRun([b, { ...interruption, runId: 'A' }], 'c', prompt), 'B')
  assert.equal(ownStartedRun([b, { runId: 'B', kind: 'run.cancel.requested' }], 'c', prompt), null)
})

test('a started but unissued send cannot count as settled or as provider activity', async () => {
  const { recoveryProof } = await import('./t03-verdict.mjs')
  const proof = (...events) => recoveryProof([b, ...events], 'c', prompt)
  assert.equal(proof().resting, false)
  assert.equal(proof().entered, false)
  const failed = { runId: 'B', kind: 'run.failed', payload: { reason: 'fn3_reservation_not_owned' } }
  assert.equal(proof({ ...failed, runId: 'A' }).resting, false)
  assert.equal(proof(failed).resting, true)
  assert.equal(proof({ runId: 'B', kind: 'run.cancel.requested' }, failed).resting, false)
  assert.equal(proof(start('B2', prompt), failed).resting, false)
  const entered = { runId: 'B', kind: 'tool.provider_entered', payload: { capabilityId: 'external_agent.run', providerId: 'external-agent', toolCallId: 'external_B' } }
  assert.equal(proof(entered).entered, true)
  assert.equal(proof({ ...entered, runId: 'other' }).entered, false)
  assert.equal(proof({ ...entered, payload: { ...entered.payload, toolCallId: 'foreign' } }).entered, false)
  assert.equal(proof(entered, failed).resting, false)
  const cut = { runId: 'B', kind: 'tool.failed', payload: { ...entered.payload, error: { code: 'external_agent_interrupted_by_runtime_restart' } } }
  assert.equal(proof(entered, cut).resting, true)
})
