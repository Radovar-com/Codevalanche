import { test, expect } from '../fixtures/installed'
import { openSection } from './areas/z-setari'
import { btn, ERROR_CODE, L } from './areas/z-setari-ui'

test('T754 @P2 @f:setari.browser — Browser › Istoric de navigare: se deschide din Setări și „Înapoi la Browser” revine; căutare fără rezultat → mesaj + „Înapoi” golește; filtrele Toate/Agent/Persoană se aleg; „Șterge datele” cere confirmare, „Anulează” nu șterge, confirmarea lasă istoricul gol', async ({ app }) => {
  await openSection(app, 'browser')
  const root = app.page.getByTestId('codevalanche-browser-settings')
  await root.getByTestId('codevalanche-browser-settings-history-link').click()
  const page = app.page.locator('[aria-labelledby="codevalanche-browser-history-title"]')
  await expect(page).toBeVisible()
  await expect(page.getByRole('heading', { name: L('Browsing history', 'Istoric de navigare') })).toBeVisible()
  await expect(page.getByText(L('Reading browsing data…', 'Se citesc datele de navigare…'))).toHaveCount(0, { timeout: 20_000 })
  await expect(page).not.toContainText(ERROR_CODE)

  const rows = page.getByTestId('codevalanche-browser-settings-history-row')
  const before = await rows.count()
  if (before === 0) await expect(page.getByText(L('No pages visited yet.', 'Nicio pagină vizitată încă.'))).toBeVisible()

  const search = page.getByRole('searchbox', { name: L('Search browsing history', 'Caută în istoricul de navigare') })
    .or(page.getByRole('textbox', { name: L('Search browsing history', 'Caută în istoricul de navigare') })).first()
  await search.fill('zzz-nicio-pagina-T754-ăîș')
  if (before > 0) {
    await expect(page.getByText(L('No pages match that search.', 'Nicio pagină nu corespunde căutării.'))).toBeVisible()
    await btn(page, L('Back', 'Înapoi')).click()
    await expect(search, '„Înapoi” golește căutarea.').toHaveValue('')
    await expect(rows.first()).toBeVisible()
  } else {
    await expect(page.getByText(L('No pages visited yet.', 'Nicio pagină vizitată încă.')), 'Fără istoric, căutarea nu arată erori.').toBeVisible()
    await search.fill('')
  }

  const filters = page.getByRole('radiogroup', { name: L('Opened by', 'Deschisă de') })
  for (const id of ['agent', 'person', 'all']) {
    const radio = filters.getByRole('radio').nth(['all', 'agent', 'person'].indexOf(id))
    await radio.click()
    await expect.poll(() => radio.evaluate(el => el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true' || el.getAttribute('data-state') === 'on' || el.getAttribute('data-state') === 'checked'), `Filtrul „${id}” e ales.`).toBe(true)
    await expect(page).not.toContainText(ERROR_CODE)
  }
  await expect(filters).toBeVisible()

  const clear = page.getByTestId('codevalanche-browser-settings-clear-data')
  if (await clear.isEnabled()) {
    await clear.click()
    const confirm = app.page.getByTestId('codevalanche-browser-settings-clear-data-confirm')
    await expect(confirm).toContainText(L('Clear browsing data?', 'Ștergi datele de navigare?'))
    await btn(confirm, L('Cancel', 'Anulează')).click()
    await expect(confirm).toHaveCount(0)
    await expect(rows, '„Anulează” nu șterge nimic.').toHaveCount(before)
    // Test profile only: clearing its browsing data is safe.
    await clear.click()
    await btn(app.page.getByTestId('codevalanche-browser-settings-clear-data-confirm'), L('Clear data', 'Șterge datele')).click()
    await expect(rows).toHaveCount(0, { timeout: 15_000 })
    await expect(page.getByText(L('No pages visited yet.', 'Nicio pagină vizitată încă.'))).toBeVisible()
    await expect(page).not.toContainText(ERROR_CODE)
  }

  await page.getByTestId('codevalanche-browser-history-back').click()
  await expect(page).toHaveCount(0)
  await expect(root.getByTestId('codevalanche-browser-settings-history-link'), 'Revine la secțiunea Browser.').toBeVisible()
})
