import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, writeChange } from './areas/z-setari'
import { ERROR_CODE, L, reopen, waitSetting } from './areas/z-setari-ui'

const DIR_OK = 'C:\\Users\\Public\\Codevalanche-T752'

test('T752 @P2 @f:setari.browser — Browser › Descărcări: secțiunea apare doar când descărcările nu sunt blocate; locație relativă refuzată (revine), absolută salvată, goală = implicit; „Întreabă unde salvează” doar la „Întreabă mai întâi”; o regulă de site „Permite” deschide secțiunea și cu blocare', async ({ app }) => {
  await writeChange(app, patchBlock('browser', { downloads: 'block', downloadDirectory: '', askWhereToSaveDownloads: false, siteOverrides: [] }))
  let scope = await openSection(app, 'browser')
  const root = () => app.page.getByTestId('codevalanche-browser-settings')
  const section = () => root().getByTestId('codevalanche-browser-settings-downloads-section')
  await expect(section(), 'Blocat: nicio secțiune de descărcări.').toHaveCount(0)

  await root().getByTestId('codevalanche-browser-settings-downloads-consent').click()
  await app.page.getByRole('option', { name: L('Allow', 'Permite') }).click()
  await waitSetting(app, s => s.browser?.downloads, 'allow', 'Descărcări permise.')
  await expect(section()).toBeVisible()
  await expect(root().getByTestId('codevalanche-browser-settings-ask-where-to-save'), '„Permite” salvează direct, fără întrebare.').toHaveCount(0)

  const dir = section().getByTestId('codevalanche-browser-settings-download-directory')
  await expect(dir).toHaveValue('')
  await dir.fill('descarcari\\relativ')
  await dir.press('Tab')
  await expect(dir, 'Calea relativă e refuzată și câmpul revine.').toHaveValue('')
  await waitSetting(app, s => s.browser?.downloadDirectory, '', 'Nimic salvat pentru calea relativă.')
  await dir.fill(`   ${DIR_OK}   `)
  await dir.press('Enter')
  await waitSetting(app, s => s.browser?.downloadDirectory, DIR_OK, 'Calea absolută salvată, fără spații.')
  await expect(dir).toHaveValue(DIR_OK)
  await dir.fill('x'.repeat(10))
  await dir.press('Tab')
  await expect(dir, 'Altă cale relativă revine la cea salvată.').toHaveValue(DIR_OK)

  await root().getByTestId('codevalanche-browser-settings-downloads-consent').click()
  await app.page.getByRole('option', { name: L('Ask first', 'Întreabă mai întâi') }).click()
  await waitSetting(app, s => s.browser?.downloads, 'ask', 'Descărcări: întreabă.')
  const ask = root().getByTestId('codevalanche-browser-settings-ask-where-to-save')
  await expect(ask).toHaveAccessibleName(L('Ask where to save each file', 'Întreabă unde să salveze fiecare fișier'))
  await ask.click()
  await waitSetting(app, s => s.browser?.askWhereToSaveDownloads, true, '„Întreabă unde salvează” pornit.')

  // Download history: either clean empty state or rows with a readable status.
  await expect(section().getByText(L('Reading browsing data…', 'Se citesc datele de navigare…'))).toHaveCount(0, { timeout: 20_000 })
  const rows = section().getByTestId('codevalanche-browser-settings-download-row')
  if (await rows.count() === 0) await expect(section().getByText(L('No downloads yet.', 'Nicio descărcare încă.'))).toBeVisible()
  await expect(root()).not.toContainText(ERROR_CODE)

  scope = await reopen(app, 'browser')
  await expect(scope.getByTestId('codevalanche-browser-settings-download-directory')).toHaveValue(DIR_OK)
  await expect(scope.getByTestId('codevalanche-browser-settings-ask-where-to-save')).toHaveAttribute('aria-checked', 'true')

  await dir.fill('')
  await dir.press('Tab')
  await waitSetting(app, s => s.browser?.downloadDirectory, '', 'Gol = locația implicită.')

  // Blocked globally but one site allowed → section still shown.
  await writeChange(app, patchBlock('browser', { downloads: 'block', siteOverrides: [{ origin: 'https://example.com', openWebsites: 'inherit', downloads: 'allow' }] }))
  scope = await reopen(app, 'browser')
  await expect(section(), 'Un site cu „Permite” păstrează secțiunea vizibilă.').toBeVisible()
  await writeChange(app, patchBlock('browser', { downloads: 'block', downloadDirectory: '', askWhereToSaveDownloads: false, siteOverrides: [] }))
})
