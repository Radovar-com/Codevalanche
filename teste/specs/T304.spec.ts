import { test, expect } from '../fixtures/installed'
import { seedBaseline, expectFile, health } from '../lib/user-journeys'

test('T304 @P2 — Redeschiderile repetate nu refuză cache-ul volatil al profilului QA', async ({ app }) => {
  test.setTimeout(240_000)
  const baseline = await seedBaseline(app)
  for (let attempt = 0; attempt < 5; attempt++) {
    const previousPid = app.pid
    await app.restart()
    const pulse = await health(app)
    expect(pulse.pid).not.toBe(previousPid)
    expect(pulse.started).toBe(true)
    for (const workspace of baseline.projects) await expectFile(app, workspace, workspace.markerPath, `PLAYLIST_${workspace.key.toUpperCase()}\n`)
  }
})
