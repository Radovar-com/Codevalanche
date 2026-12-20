import { test, expect } from '../fixtures/installed'
import { createJob, runNow, successful, showHistory, evidence } from './areas/e'

test('T134 @P2 — Run now execută Codex și leagă fișierul exact de rezultatul nativ', async ({ app }, info) => {
  test.setTimeout(300_000)
  const job = await createJob(app, 'T134', 'codex')
  const admitted = await runNow(app, job)
  const result = await successful(app, job, admitted.runId)
  expect(result.triggerFired).toBe('manual')
  await showHistory(app, job, result)
  await evidence(info, 'codex-automation-result', { definition: job.automation, filename: job.filename, token: job.token, result })
})
