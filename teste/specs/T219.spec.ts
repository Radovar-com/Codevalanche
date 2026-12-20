import { test, expect } from '../fixtures/installed'
import { readRun } from '../lib/user-journeys'
import { prepare, exactReply, report } from './areas/i'

test('T219 @P2 — Claude încheie două ture și ambele răspunsuri rămân unice după restart', async ({ app }) => {
  test.setTimeout(420_000)
  const w = await prepare(app, 'claude-code', 'T219')
  const first = await exactReply(app, w, 'claude-code', 'FIRST_T219')
  const second = await exactReply(app, w, 'claude-code', 'SECOND_T219')
  expect(second).not.toBe(first)
  await app.restart()
  for (const runId of [first, second]) expect((await readRun(app, runId)).state?.status).toBe('finished')
  const saved = await report(app, w)
  for (const marker of ['FIRST_T219', 'SECOND_T219']) expect(saved.filter(row => row.kind === 'agent' && row.body.trim() === marker)).toHaveLength(1)
})
