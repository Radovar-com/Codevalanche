import { test, expect } from '../fixtures/installed'
import { holdQueue, enqueue, queued, report, messages, queueBubbles } from './areas/d'
import { approveOnce, finish, readRun } from '../lib/user-journeys'

test('T117 @P2 — Coada livrează două mesaje în ordine și fără duplicate', async ({ app }) => {
  test.setTimeout(480_000)
  const { w, runId } = await holdQueue(app, 'T117')
  const first = 'Reply exactly T117_QUEUE_FIRST. Do not use tools.'
  const second = 'Reply exactly T117_QUEUE_SECOND. Do not use tools.'
  await enqueue(app, w, first)
  await enqueue(app, w, second)
  await expect(queueBubbles(app)).toHaveCount(2)
  expect((await queued(app, w)).rows.map(row => row.payload.body)).toEqual([first, second])
  expect((await readRun(app, runId)).state!.pendingApprovalIds.length).toBeGreaterThan(0)
  await approveOnce(app, runId)
  await finish(app, runId, 'codex')
  await expect.poll(async () => {
    const rows = messages(await report(app, w))
    return ['T117_QUEUE_FIRST', 'T117_QUEUE_SECOND'].every(marker => rows.some(row => row.kind === 'agent' && row.body.trim() === marker))
  }, { timeout: 240_000 }).toBe(true)
  const saved = messages(await report(app, w))
  expect(saved.filter(row => row.kind === 'user' && [first, second].includes(row.body)).map(row => row.body)).toEqual([first, second])
  expect(saved.filter(row => row.kind === 'agent' && /^T117_QUEUE_(FIRST|SECOND)$/u.test(row.body.trim())).map(row => row.body.trim())).toEqual(['T117_QUEUE_FIRST', 'T117_QUEUE_SECOND'])
  await expect.poll(async () => { const snapshot = await queued(app, w); return snapshot.rows.length + snapshot.claims.length }).toBe(0)
})
