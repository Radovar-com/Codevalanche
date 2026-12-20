import { test, expect } from '../fixtures/installed'
import { createJob, runNow, successful, showHistory, evidence } from './areas/e'

test('T135 @P2 — Run now execută Claude și păstrează providerul și permisiunea alese', async ({ app }, info) => {
  test.setTimeout(300_000)
  const job = await createJob(app, 'T135', 'claude-code')
  const admitted = await runNow(app, job)
  const result = await successful(app, job, admitted.runId)
  expect(result.definition?.harnessId).toBe('claude-code')
  expect(result.definition?.nativePermission?.value).toBe('bypassPermissions')
  await showHistory(app, job, result)
  await evidence(info, 'claude-automation-result', { definition: job.automation, filename: job.filename, token: job.token, result })
})
