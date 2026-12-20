import { test, expect } from '../fixtures/installed'
import { modelsInventory } from '../lib/user-journeys'
import { settings } from './areas/i'
import { installConnectionWizardTiming } from './helpers/connection-wizard-timing'

test('T207 @P2 — Add connection montează lista în sub 300 ms de la click', async ({ app }) => {
  await settings(app)
  const before = (await modelsInventory(app)).entries.map(row => row.connectionId).sort()
  await app.page.evaluate(installConnectionWizardTiming)
  await app.page.getByTestId('settings-ai-add').click()
  await expect.poll(() => app.page.evaluate(() => (window as any).__playlistIWizardTiming.ready)).toBeGreaterThan(0)
  const measured = await app.page.evaluate(() => { const state = (window as any).__playlistIWizardTiming; return state.ready - state.started })
  expect(measured).toBeGreaterThanOrEqual(0)
  expect(measured).toBeLessThan(300)
  expect((await modelsInventory(app)).entries.map(row => row.connectionId).sort()).toEqual(before)
})
