import { test, expect } from '../fixtures/installed'
import { panel, searchSettings } from './areas/z-setari'

test('T625 @P2 @f:setari.cautare @f:setari.git — Căutarea „terminal” duce la pagina Git, unde e shell-ul', async ({ app }) => {
  await searchSettings(app, 'terminal')
  const hit = app.page.getByRole('button', { name: /^(Terminal)\b/u }).first()
  await expect(hit).toBeVisible()
  await hit.click()
  await expect(panel(app, 'sourceControl')).toBeVisible()
  await expect(app.page.getByTestId('terminal-settings-group')).toBeVisible()
})
