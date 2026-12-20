import { test, expect } from '../fixtures/installed'
import { readableAlerts } from '../lib/visible-alerts'
import { VISIBLE_SECTIONS, openSettings, panel, tab } from './areas/z-setari'

test('T629 @P2 @f:setari.cautare @f:ui.fara-coduri-brute — 3 ture rapide prin toate secțiunile Setărilor: ultima rămâne activă, fără erori', async ({ app }) => {
  await openSettings(app)
  for (let round = 0; round < 3; round++) for (const section of VISIBLE_SECTIONS) await tab(app, section).click()
  const last = VISIBLE_SECTIONS[VISIBLE_SECTIONS.length - 1]
  await expect(tab(app, last)).toHaveAttribute('aria-current', 'page')
  await expect(panel(app, last)).toBeVisible()
  for (const section of VISIBLE_SECTIONS.slice(0, -1)) await expect(panel(app, section)).toBeHidden()
  await expect(readableAlerts(app.page)).toHaveCount(0)
})
