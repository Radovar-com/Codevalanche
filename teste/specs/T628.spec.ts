import { test, expect } from '../fixtures/installed'
import { noMatch, searchSettings } from './areas/z-setari'

test('T628 @P3 @f:setari.cautare — Escape închide rezultatele căutării fără să închidă Setările', async ({ app }) => {
  const field = await searchSettings(app, 'zzqqxx')
  await expect(noMatch(app)).toBeVisible()
  await field.press('Escape')
  await expect(noMatch(app)).toHaveCount(0)
  await expect(app.page.locator('#codevalanche-settings-tab-general')).toBeVisible()
})
