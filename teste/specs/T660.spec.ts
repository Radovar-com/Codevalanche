import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, readSettings, writeChange } from './areas/z-setari'

test('T660 @P2 @f:setari.restaurare — Restabilește apoi Anulează nu schimbă nimic', async ({ app }) => {
  await writeChange(app, patchBlock('notifications', { sound: true }))
  const before = await readSettings(app)
  const scope = await openSection(app, 'general')
  await scope.getByRole('button', { name: /^(Restore defaults|Restabilește valorile implicite)$/u }).click()
  await scope.getByRole('button', { name: /^(Cancel|Anulează)$/u }).click()
  await app.page.waitForTimeout(1500)
  const after = await readSettings(app)
  expect(after.revision).toBe(before.revision)
  expect(after.settings.notifications.sound).toBe(true)
})
