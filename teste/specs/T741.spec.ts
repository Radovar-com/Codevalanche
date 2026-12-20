import { test, expect } from '../fixtures/installed'
import { call, expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { btn, L, reopen } from './areas/z-setari-ui'

const NAME = `T741 MCP ăîșț ${Date.now() % 100000}`
const plugins = async (app: any) => JSON.stringify((await call(app, '/api/codevalanche-desktop/plugins')).data ?? {})

test('T741 @P2 @f:setari.pluginuri — Plugins › Adaugă MCP: Adaugă e blocat fără nume sau fără adresă/comandă, adresă greșită nu trece; serverul adăugat apare, se oprește/pornește, rămâne după restart și se elimină cu confirmare', async ({ app }) => {
  let scope = await openSection(app, 'plugins')
  await scope.locator('[role="tab"][id$="-mcps-tab"]').click()
  await scope.getByTestId('codevalanche-plugins-add').click()
  const dialog = app.page.getByRole('dialog', { name: L('Add MCP server', 'Adaugă server MCP') })
  const submit = dialog.getByTestId('codevalanche-plugins-add-submit')
  await expect(submit, 'Gol: blocat.').toBeDisabled()
  await dialog.getByTestId('codevalanche-plugins-add-name').fill('   ')
  await dialog.getByTestId('codevalanche-plugins-add-url').fill('http://127.0.0.1:9/mcp')
  await expect(submit, 'Nume doar din spații: blocat.').toBeDisabled()
  await dialog.getByTestId('codevalanche-plugins-add-name').fill(NAME)
  await dialog.getByTestId('codevalanche-plugins-add-url').fill('ftp://127.0.0.1/mcp')
  await expect(submit, 'Adresă care nu e http(s) și nicio comandă: blocat.').toBeDisabled()
  await dialog.getByTestId('codevalanche-plugins-add-url').fill('http://127.0.0.1:9/mcp')
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect(dialog).toHaveCount(0, { timeout: 15_000 })
  await expect.poll(() => plugins(app)).toContain(NAME)
  const row = scope.getByTestId('codevalanche-plugins-installed').locator('li').filter({ hasText: NAME })
  await expect(row).toHaveCount(1)
  try {
    const toggle = row.getByRole('switch', { name: L(`Enable ${NAME}`, `Activează ${NAME}`) })
    const before = await toggle.getAttribute('aria-checked')
    await toggle.click()
    await expect(toggle).not.toHaveAttribute('aria-checked', String(before), { timeout: 15_000 })
    scope = await reopen(app, 'plugins')
    await scope.locator('[role="tab"][id$="-mcps-tab"]').click()
    const again = scope.getByTestId('codevalanche-plugins-installed').locator('li').filter({ hasText: NAME })
    await expect(again.getByRole('switch')).not.toHaveAttribute('aria-checked', String(before))
    await expectNoRawText(again, 'rândul MCP adăugat')
    // Detalii → Elimină → Anulează nu șterge; Elimină → confirmare șterge.
    await again.getByRole('button', { name: NAME }).click()
    const details = app.page.getByTestId('codevalanche-plugin-details')
    await details.getByTestId('codevalanche-plugin-details-remove').click()
    const confirm = app.page.getByTestId('codevalanche-plugins-row-action-confirm')
    await btn(confirm, L('Cancel', 'Anulează')).click()
    expect(await plugins(app)).toContain(NAME)
    await details.getByTestId('codevalanche-plugin-details-remove').click()
    await app.page.getByTestId('codevalanche-plugins-row-action-confirm-go').click()
    await expect.poll(() => plugins(app)).not.toContain(NAME)
  } finally {
    // Curățenie dacă testul a picat la mijloc: nu lăsăm serverul de probă în aplicație.
    if ((await plugins(app)).includes(NAME)) {
      scope = await openSection(app, 'plugins')
      await scope.locator('[role="tab"][id$="-mcps-tab"]').click()
      await scope.getByTestId('codevalanche-plugins-installed').locator('li').filter({ hasText: NAME }).getByRole('button', { name: NAME }).click()
      await app.page.getByTestId('codevalanche-plugin-details-remove').click()
      await app.page.getByTestId('codevalanche-plugins-row-action-confirm-go').click()
    }
  }
})
