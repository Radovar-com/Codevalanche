import { test, expect } from '../fixtures/installed'
import { project } from '../lib/user-journeys'
import { createJob, openJobs, card, savedJob, restore, evidence, listJobs, futureDailyTime } from './areas/e'

test('T130 @P2 — Oprirea și reactivarea unei programări se păstrează după restart', async ({ app }, info) => {
  const workspace = await project(app, 'alfa')
  const time = futureDailyTime((await listJobs(app, workspace)).timeZone)
  const job = await createJob(app, 'T130', 'codex', { workspace, trigger: { type: 'schedule', preset: 'daily', time } })
  await openJobs(app, job.workspace)
  await card(app, job).getByRole('switch').click()
  await expect.poll(async () => (await savedJob(app, job)).enabled).toBe(false)
  await restore(app)
  expect((await savedJob(app, job)).enabled).toBe(false)
  expect((await listJobs(app, job.workspace)).items.find((row: any) => row.automation.id === job.automation.id).nextRunAt).toBeNull()
  await openJobs(app, job.workspace)
  await card(app, job).getByRole('switch').click()
  await expect.poll(async () => (await savedJob(app, job)).enabled).toBe(true)
  const item = (await listJobs(app, job.workspace)).items.find((row: any) => row.automation.id === job.automation.id)
  expect(Number.isFinite(Date.parse(item.nextRunAt))).toBe(true)
  await evidence(info, 'programare-reactivata', item)
})
