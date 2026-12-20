import { test, expect } from '../fixtures/installed'
import { readableAlerts } from '../lib/visible-alerts'
import { noMatch, searchSettings } from './areas/z-setari'

test('T627 @P3 @f:setari.cautare — Căutare cu diacritice, emoji, text de 2000 de caractere și simboluri regex', async ({ app }) => {
  for (const query of ['ăîșțâ 🙂', 'x'.repeat(2000), '.*(?<!a)[\\', '<script>alert(1)</script>', '   ']) {
    const field = await searchSettings(app, query)
    await expect(field).toHaveValue(query)
    if (query.trim()) await expect(noMatch(app)).toBeVisible()
    await expect(readableAlerts(app.page)).toHaveCount(0)
  }
  expect(await app.page.evaluate(() => (window as any).__xss)).toBeUndefined()
})
