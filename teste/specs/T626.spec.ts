import { test, expect } from '../fixtures/installed'
import { noMatch, panel, searchSettings, tab } from './areas/z-setari'

test('T626 @P2 @f:setari.cautare — Căutare fără rezultat: mesaj clar, pagina curentă rămâne', async ({ app }) => {
  await searchSettings(app, 'zzqqxx-nu-exista')
  await expect(noMatch(app)).toBeVisible()
  await expect(tab(app, 'general')).toHaveAttribute('aria-current', 'page')
  await expect(panel(app, 'general')).toBeVisible()
})
