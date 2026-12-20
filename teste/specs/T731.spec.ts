import { test, expect } from '../fixtures/installed'
import { openSection } from './areas/z-setari'
import { L, reopen, sw } from './areas/z-setari-ui'

const KEY = 'codevalanche-studio-pending-feedback-diagnostics'

test('T731 @P3 @f:setari.feedback — Help: diagnosticul lăsat de ecranul de eroare completează descrierea o singură dată; analytics nu pornește singur după restart', async ({ app }) => {
  await openSection(app, 'general')
  await app.page.evaluate(([k]) => sessionStorage.setItem(k, 'Diagnostic T731: ecran alb după 3 s'), [KEY])
  let scope = await openSection(app, 'feedback')
  await expect(scope.locator('#codevalanche-feedback-description')).toHaveValue('Diagnostic T731: ecran alb după 3 s')
  await expect(scope.locator('#codevalanche-feedback-type')).toContainText(L('App performance or stability', 'Performanța sau stabilitatea aplicației'))
  expect(await app.page.evaluate(([k]) => sessionStorage.getItem(k), [KEY]), 'Diagnosticul se consumă o singură dată.').toBeNull()
  const analytics = sw(scope, L('Share usage analytics', 'Partajează statistici de utilizare'))
  const was = await analytics.getAttribute('aria-checked')
  scope = await reopen(app, 'feedback')
  await expect(scope.locator('#codevalanche-feedback-description')).toHaveValue('')
  if (was === 'false') await expect(sw(scope, L('Share usage analytics', 'Partajează statistici de utilizare')), 'Analytics oprit rămâne oprit.').toHaveAttribute('aria-checked', 'false')
})
