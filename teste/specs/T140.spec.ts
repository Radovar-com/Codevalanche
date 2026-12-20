import { test, expect } from '../fixtures/installed'
import { createJob, runNow, successful, runs, showHistory, evidence } from './areas/e'

test('T140 @P2 — Două execuții Automations au identități distincte și istoric complet', async ({ app }, info) => {
  test.setTimeout(480_000)
  const job = await createJob(app, 'T140')
  const first = await successful(app, job, (await runNow(app, job)).runId)
  const second = await successful(app, job, (await runNow(app, job)).runId)
  expect(second.runId).not.toBe(first.runId)
  expect(second.conversationId).not.toBe(first.conversationId)
  expect(second.nativeDelivery?.deliveryId).not.toBe(first.nativeDelivery?.deliveryId)
  expect(second.definition).toEqual(first.definition)
  const history = (await runs(app, job)).runs
  expect(history).toHaveLength(2)
  expect(new Set(history.map(row => row.runId)).size).toBe(2)
  expect(history.find(row => row.runId === first.runId)?.summary).toBe(first.summary)
  await showHistory(app, job, second)
  await expect(app.page.getByTestId(`automation-run-group-${first.rootRunId ?? first.runId}`)).toContainText(first.summary!)
  await evidence(info, 'doua-executii-distincte', { filename: job.filename, token: job.token, first, second, history })
})
