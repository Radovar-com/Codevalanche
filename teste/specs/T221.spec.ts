import { test, expect } from '../fixtures/installed'
import { ids, readRun } from '../lib/user-journeys'
import { interrupted, exactReply, report } from './areas/i'

test('T221 @P2 — Stop Codex în streaming păstrează parțialul și permite următoarea tură', async ({ app }) => {
  test.setTimeout(360_000)
  const { w, runId, marker } = await interrupted(app, 'codex', 'T221')
  await app.page.getByTestId(ids.stop).click()
  await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 30_000 }).toBe('cancelled')
  await expect(app.page.getByTestId(ids.stop)).not.toBeVisible()
  await exactReply(app, w, 'codex', 'AFTER_STOP_T221')
  expect((await report(app, w)).some(row => row.kind === 'agent' && row.body.includes(marker))).toBe(true)
})
