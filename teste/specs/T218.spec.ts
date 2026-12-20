import { test, expect } from '../fixtures/installed'
import { readRun } from '../lib/user-journeys'
import { prepare, exactReply, report } from './areas/i'

test('T218 @P2 — Codex încheie două ture și ambele răspunsuri rămân unice după restart', async ({ app }) => {
  test.setTimeout(420_000)
  const w = await prepare(app, 'codex', 'T218')
  const first = await exactReply(app, w, 'codex', 'FIRST_T218')
  const second = await exactReply(app, w, 'codex', 'SECOND_T218')
  expect(second).not.toBe(first)
  await app.restart()
  for (const runId of [first, second]) expect((await readRun(app, runId)).state?.status).toBe('finished')
  const saved = await report(app, w)
  for (const marker of ['FIRST_T218', 'SECOND_T218']) expect(saved.filter(row => row.kind === 'agent' && row.body.trim() === marker)).toHaveLength(1)
})
