import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, readSettings, writeChange } from './areas/z-setari'

const restore = /^(Restore defaults|Restabilește valorile implicite)$/u
const confirm = /^(Restore 1 preference|Restabilește 1 preferință|Restore \d+ preferences|Restabilește \d+ preferințe)$/u

test('T659 @P2 @f:setari.restaurare @f:setari.general — General › Restabilește valorile implicite readuce sunetul notificărilor la oprit', async ({ app }) => {
  await writeChange(app, patchBlock('notifications', { sound: true }))
  const scope = await openSection(app, 'general')
  await scope.getByRole('button', { name: restore }).click()
  await scope.getByRole('button', { name: confirm }).click()
  await expect.poll(async () => (await readSettings(app)).settings.notifications.sound).toBe(false)
  await app.restart()
  expect((await readSettings(app)).settings.notifications.sound).toBe(false)
})
