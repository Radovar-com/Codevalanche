import { test, expect } from '../fixtures/installed'
import { project } from '../lib/user-journeys'
import { createJob, listJobs, runs, successful, showHistory, patchJob, evidence } from './areas/e'
import type { CodevalancheDesktopAutomationRun } from '../../lib/desktop/codevalancheDesktopAutomationTypes'

test('T137 @P3 — Programatorul nativ execută singur următorul minut real al automatizării', async ({ app }, info) => {
  test.setTimeout(480_000)
  const workspace = await project(app, 'alfa')
  let listing = await listJobs(app, workspace)
  // The native owner deliberately skips its first 15 seconds. Observe its
  // real background heartbeat before calculating the next scheduled minute.
  await expect.poll(async () => {
    listing = await listJobs(app, workspace)
    return listing.health?.schedulerAlive
  }, { timeout: 60_000, intervals: [250, 500, 1000] }).toBe(true)
  expect(listing.health?.schedulerAlive).toBe(true)
  expect(listing.timeZone).toBeTruthy()
  const future = new Date(Date.now() + 90_000)
  const minute = new Intl.DateTimeFormat('en-GB', { timeZone: listing.timeZone, minute: '2-digit' }).format(future).padStart(2, '0')
  const job = await createJob(app, 'T137', 'codex', { workspace, trigger: { type: 'schedule', preset: 'hourly', time: `00:${minute}` } })
  const item = (await listJobs(app, workspace)).items.find((row: any) => row.automation.id === job.automation.id)
  const due = Date.parse(item.nextRunAt)
  expect(due).toBeGreaterThan(Date.now())
  expect(due - Date.now()).toBeLessThanOrEqual(100_000)
  let admitted: CodevalancheDesktopAutomationRun | undefined
  // Observe the app's background authority. No POST tick, clock override, history write or OS schedule.
  await expect.poll(async () => {
    admitted = (await runs(app, job)).runs.find(row => row.triggerFired === 'schedule')
    return admitted?.runId
  }, { timeout: 150_000, intervals: [1000, 2000] }).toBeTruthy()
  expect(admitted!.scheduledFor).toBe(new Date(due).toISOString())
  const result = await successful(app, job, admitted!.runId)
  expect(result.triggerFired).toBe('schedule')
  expect((await runs(app, job)).runs.filter(row => row.scheduledFor === result.scheduledFor)).toHaveLength(1)
  await patchJob(app, job, { enabled: false })
  await showHistory(app, job, result)
  await evidence(info, 'executie-programata-reala', { timeZone: listing.timeZone, nextRunAt: item.nextRunAt, filename: job.filename, token: job.token, result })
})
