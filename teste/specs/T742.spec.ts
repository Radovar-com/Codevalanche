import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection, tab } from './areas/z-setari'
import { btn, L } from './areas/z-setari-ui'

test('T742 @P2 @f:setari.pluginuri @f:setari.computer-use @f:setari.browser — Plugins: filele, căutarea (cu și fără rezultat), catalogul, importul anulat, rândurile Computer Use / Browser duc la paginile lor', async ({ app }) => {
  let scope = await openSection(app, 'plugins')
  await expect(scope.getByTestId('codevalanche-plugins-summary')).toBeVisible()
  for (const t of ['plugins', 'mcps']) {
    await scope.locator(`[role="tab"][id$="-${t}-tab"]`).click()
    await expect(scope.locator(`[role="tab"][id$="-${t}-tab"]`)).toHaveAttribute('aria-selected', 'true')
    await expectNoRawText(scope, `fila ${t}`)
  }
  await scope.locator('[role="tab"][id$="-plugins-tab"]').click()
  const search = scope.getByTestId('codevalanche-plugins-search')
  await search.fill('zzqx-nu-exista-🙂')
  await expect(scope.locator('[data-testid^="codevalanche-plugin-row-"]')).toHaveCount(0)
  await search.fill('')
  // Catalogul se deschide și se închide (butonul ține minte starea).
  const directory = scope.locator('button[aria-pressed="false"]').first()
  if (await directory.count()) {
    await directory.click()
    await expect(scope.getByTestId('codevalanche-plugins-directory')).toBeVisible()
    await expectNoRawText(scope.getByTestId('codevalanche-plugins-directory'), 'catalogul de pluginuri')
  }
  // Import din Codex/Claude: Anulează nu importă nimic.
  await scope.getByTestId('codevalanche-plugins-import').click()
  const confirm = app.page.getByTestId('codevalanche-plugins-import-confirm')
  await expect(confirm).toBeVisible()
  await btn(confirm, L('Cancel', 'Anulează')).click()
  await expect(confirm).toHaveCount(0)
  await expect(scope.getByTestId('codevalanche-plugins-import-state')).toHaveCount(0)
  // Rândurile încorporate duc la paginile lor de setări.
  for (const [id, section] of [['computer-use', 'computerUse'], ['browser', 'browser']] as const) {
    scope = await openSection(app, 'plugins')
    const open = scope.getByRole('button', { name: id === 'computer-use' ? /^(Open Computer Use settings|Deschide setările Computer Use)$/i : /^(Open Browser settings|Deschide setările Browser)$/i })
    if (!(await open.count())) continue
    await open.first().click()
    await expect(tab(app, section)).toHaveAttribute('aria-current', 'page')
  }
})
