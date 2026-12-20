import { test, expect } from '../fixtures/installed'
import { api, enterGuest, ids } from '../lib/user-journeys'

test('T305 @P2 — Profilul QA nou are setări oficiale editabile', async ({ app }) => {
  const result = await api(app, '/api/codevalanche-desktop/settings')
  expect(result.loadState).toBe('file')
  expect(result.settingsAuthority.state).toBe('settings_file')
  expect(result.writable).toBe(true)
  expect(result.error).toBeNull()
  expect(result.settings.schemaVersion).toBe('1.0.0')
  expect(result.settings.modelFavorites.items).toEqual([])
  await enterGuest(app)
  await app.page.getByTestId(ids.sidebar).getByRole('button', { name: /^(Settings|Setări)$/u }).click()
  await app.page.locator('#codevalanche-settings-tab-providers').click()
  await app.page.getByTestId('settings-ai-row-favorites').click()
  await expect(app.page.getByTestId('codevalanche-model-favorite-add')).toBeVisible()
})
