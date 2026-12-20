import { test, expect } from '../fixtures/installed'
import { createJob, runNow, terminal, runs, raw, automationRoute, restore, evidence } from './areas/e'

test('T136 @P2 — Cancel oprește numai rularea Automations identificată exact', async ({ app }, info) => {
  test.setTimeout(300_000)
  const job = await createJob(app, 'T136', 'codex', { instructions: 'This is an interruptible response test. Do not run commands, create files, access network or create subagents. Produce 10000 numbered sentences explaining the integers from 1 to 10000, one sentence per number. Begin immediately and continue until canceled.' })
  const admitted = await runNow(app, job)
  expect(admitted.outcome).toBe('running')
  const refused = await raw(app, `${automationRoute}/${job.automation.id}/cancel`, 'POST', { workspaceRoot: job.workspace.rootDir, runId: `${admitted.runId}_stale` })
  expect(refused.status).toBe(409)
  expect(refused.data.error).toBe('stale_run_id')
  expect((await runs(app, job)).runs.find(row => row.runId === admitted.runId)?.outcome).toBe('running')
  await app.page.getByTestId(`automation-cancel-${job.automation.id}`).click()
  const result = await terminal(app, job, admitted.runId)
  expect(result.outcome).toBe('canceled')
  expect(result.cancelRequestedAt).toBeTruthy()
  expect(result.canceledAt).toBeTruthy()
  expect(result.retryScheduledFor).toBeUndefined()
  await restore(app)
  const persisted = (await runs(app, job)).runs.find(row => row.runId === admitted.runId)
  expect(persisted).toMatchObject({ runId: admitted.runId, automationId: job.automation.id, outcome: 'canceled', cancelRequestedAt: result.cancelRequestedAt, canceledAt: result.canceledAt })
  await evidence(info, 'anulare-rulare-exacta', { refused, admitted, result, persisted })
})
