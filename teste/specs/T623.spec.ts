import { test, expect } from '../fixtures/installed'
import { panel, searchSettings } from './areas/z-setari'

test('T623 @P2 @f:setari.cautare @f:setari.aspect — Căutarea „dark mode” duce la Aspect', async ({ app }) => {
  await searchSettings(app, 'dark mode')
  const hit = app.page.getByRole('button', { name: /^(Appearance|Aspect)\b/u }).first()
  await expect(hit).toBeVisible()
  await hit.click()
  await expect(panel(app, 'appearance')).toBeVisible()
  await expect(app.page.locator('[data-appearance-row="mode"]')).toBeVisible()
})
