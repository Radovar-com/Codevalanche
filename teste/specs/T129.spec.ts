import { test, expect } from '../fixtures/installed'
import { createJob, editJob, evidence, labels, savedJob, runs } from './areas/e'

test('T129 @P2 — Anularea editării Automations nu schimbă definiția și nu pornește o rulare', async ({ app }, info) => {
  const job = await createJob(app, 'T129')
  const board = await editJob(app, job)
  await board.getByLabel(labels.name).fill('PLAYLIST_T129_NESALVAT')
  await board.getByLabel(labels.instructions).fill('PLAYLIST_T129_INTENT_NESALVAT')
  await board.getByRole('button', { name: labels.cancel }).click()
  expect(await savedJob(app, job)).toEqual(job.automation)
  expect((await runs(app, job)).runs).toEqual([])
  await editJob(app, job)
  await expect(board.getByLabel(labels.name)).toHaveValue(job.automation.name)
  await evidence(info, 'definitie-neschimbata-dupa-anulare', job.automation)
})
