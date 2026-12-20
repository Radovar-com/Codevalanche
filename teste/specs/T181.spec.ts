import { test, expect } from '../fixtures/installed'
import { expectFile, health, seedBaseline } from '../lib/user-journeys'
import { robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T181 @P2 — Pornirea unui proces nou păstrează inventarul și fișierele celor două proiecte', async ({ app }) => {
  const baseline = await seedBaseline(app)
  const previousPid = app.pid
  await app.stop()
  await app.waitForExit(30_000)
  expect(app.isRunning()).toBe(false)
  await app.restart()
  let pulse = await health(app)
  await expect.poll(async () => {
    pulse = await health(app)
    return typeof pulse.homeReadyMs === 'number' && pulse.homeReadyMs > 0
  }, { timeout: 15_000 }).toBe(true)
  expect(pulse.pid).toBe(app.pid)
  expect(app.pid).not.toBe(previousPid)
  expect(pulse.started).toBe(true)
  expect(pulse.rustActive).toBe(true)
  expect(pulse.nodeRunning).toBe(false)
  expect(pulse.homeReadyMs).toBeGreaterThan(0)
  expect(pulse.homeReadyMs).toBeLessThan(5000)
  expect(pulse.version).toMatch(/^\d+\.\d+\.\d+/u)
  for (const workspace of baseline.projects) await expectFile(app, workspace, workspace.markerPath, `PLAYLIST_${workspace.key.toUpperCase()}\n`)
})
