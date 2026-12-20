import { test, expect } from '../fixtures/installed'
import { panel, searchSettings } from './areas/z-setari'

test('T624 @P2 @f:setari.cautare @f:setari.general — „limba” și „language” găsesc aceeași pagină General', async ({ app }) => {
  for (const query of ['limba', 'language', 'LANGUAGE', 'limbă']) {
    await searchSettings(app, query)
    const hit = app.page.getByRole('button', { name: /^(General)\b/u }).first()
    await expect(hit, `Căutarea „${query}” trebuie să ofere General.`).toBeVisible()
    await hit.click()
    await expect(panel(app, 'general')).toBeVisible()
    await expect(app.page.getByTestId('codevalanche-language-settings')).toBeVisible()
  }
})
