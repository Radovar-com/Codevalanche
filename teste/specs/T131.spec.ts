import { test, expect } from '../fixtures/installed'
import { project } from '../lib/user-journeys'
import { createJob, editJob, saveJobForm, evidence, listJobs, futureDailyTime, card } from './areas/e'

test('T131 @P2 — Schimbarea orei Automations recalculează următoarea rulare', async ({ app }, info) => {
  const workspace = await project(app, 'alfa')
  const initial = await listJobs(app, workspace)
  const time = futureDailyTime(initial.timeZone)
  const job = await createJob(app, 'T131', 'codex', { workspace, trigger: { type: 'schedule', preset: 'daily', time: time === '03:11' ? '03:12' : '03:11' }, enabled: false })
  const board = await editJob(app, job)
  await board.getByLabel(/^(At time|La ora)$/u).fill(time)
  const saved = await saveJobForm(app, job)
  expect(saved.trigger).toEqual({ type: 'schedule', preset: 'daily', time })
  expect(saved.revision).toBeGreaterThan(job.automation.revision)
  expect(saved.enabled).toBe(false)
  const listing = await listJobs(app, job.workspace)
  expect(listing.items.find((row: any) => row.automation.id === saved.id).nextRunAt).toBeNull()
  await card(app, job).getByRole('switch').click()
  await expect.poll(async () => (await listJobs(app, job.workspace)).items.find((row: any) => row.automation.id === saved.id).nextRunAt).toBeTruthy()
  const enabled = (await listJobs(app, job.workspace)).items.find((row: any) => row.automation.id === saved.id)
  const displayedTime = new Intl.DateTimeFormat('en-GB', { timeZone: listing.timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(new Date(enabled.nextRunAt))
  expect(displayedTime).toBe(time)
  expect(Date.parse(enabled.nextRunAt)).toBeGreaterThan(Date.now() + 5 * 60 * 60_000)
  await evidence(info, 'ora-salvata-si-urmatoarea-rulare', { saved, enabled })
})
