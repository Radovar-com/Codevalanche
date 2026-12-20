import { test, expect } from '../fixtures/installed'
import { createJob, runNow, successful, runs, restore, showHistory, evidence } from './areas/e'

test('T139 @P2 — Rezultatul Automations și fișierul rămân accesibile după restart', async ({ app }, info) => {
  test.setTimeout(360_000)
  const job = await createJob(app, 'T139')
  const result = await successful(app, job, (await runNow(app, job)).runId)
  await restore(app)
  const rows = (await runs(app, job)).runs
  expect(rows.filter(row => row.runId === result.runId)).toHaveLength(1)
  expect(rows.find(row => row.runId === result.runId)).toMatchObject({ ...result })
  const restored = await successful(app, job, result.runId)
  await showHistory(app, job, restored)
  await evidence(info, 'rezultat-restaurat-dupa-restart', { filename: job.filename, token: job.token, before: result, restored })
})
