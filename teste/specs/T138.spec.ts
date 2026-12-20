import { test, expect } from '../fixtures/installed'
import { createJob, runNow, successful, editJob, labels, saveJobForm, runs, showHistory, evidence } from './areas/e'

test('T138 @P2 — Editarea definiției Automations nu rescrie rezultatul executat anterior', async ({ app }, info) => {
  test.setTimeout(300_000)
  const job = await createJob(app, 'T138')
  const first = await successful(app, job, (await runNow(app, job)).runId)
  const board = await editJob(app, job)
  await board.getByLabel(labels.instructions).fill(`${job.automation.instructions}\nNew intent after the completed first run: do not execute yet.`)
  const edited = await saveJobForm(app, job)
  expect(edited.revision).toBeGreaterThan(first.definition!.revision)
  const persisted = (await runs(app, job)).runs.find(row => row.runId === first.runId)!
  expect(persisted.definition).toEqual(first.definition)
  expect(persisted.summary).toBe(first.summary)
  await showHistory(app, job, persisted)
  await expect(app.page.getByTestId(`automation-run-settings-${first.runId}`)).toBeVisible()
  await evidence(info, 'istoric-imuabil-dupa-editare', { edited, original: first, persisted })
})
