import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, readSettings, writeChange } from './areas/z-setari'
import { btn, ERROR_CODE, L, reopen, waitSetting } from './areas/z-setari-ui'

test('T753 @P2 @f:setari.browser — Browser › Site-uri reținute: listă goală curată; site-uri valide apar o singură dată (dubluri și adrese greșite ignorate); „Uită” cere confirmare, „Anulează” păstrează, „Uită” scoate site-ul și rămâne după restart', async ({ app }) => {
  await writeChange(app, patchBlock('browser', { siteOverrides: [] }))
  let scope = await openSection(app, 'browser')
  const root = () => app.page.getByTestId('codevalanche-browser-settings')
  const rows = () => root().getByTestId('codevalanche-browser-settings-site-override')
  await expect(rows()).toHaveCount(0)
  await expect(root().getByText(L('No remembered sites.', 'Niciun site reținut.'))).toBeVisible()

  await writeChange(app, patchBlock('browser', { siteOverrides: [
    { origin: 'https://example.com/some/page?q=1', openWebsites: 'allow', downloads: 'inherit' },
    { origin: 'https://EXAMPLE.com', openWebsites: 'block', downloads: 'allow' },
    { origin: 'https://ăîș-test.org', openWebsites: 'inherit', downloads: 'block' },
    { origin: 'ftp://files.example.net', openWebsites: 'allow', downloads: 'allow' },
    { origin: 'not a url', openWebsites: 'allow', downloads: 'allow' },
    { origin: 'https://nothing-saved.example', openWebsites: 'inherit', downloads: 'inherit' },
  ] }))
  const saved = (await readSettings(app)).settings.browser.siteOverrides as { origin: string }[]
  expect(saved.some(o => o.origin === 'https://example.com')).toBe(true)
  expect(saved.filter(o => o.origin === 'https://example.com'), 'Dublura e unită.').toHaveLength(1)
  expect(saved.some(o => /ftp:|not a url|nothing-saved/u.test(o.origin)), 'Adresele greșite și site-urile fără nicio regulă nu se păstrează.').toBe(false)
  expect(saved).toHaveLength(2)

  scope = await reopen(app, 'browser')
  await expect(rows()).toHaveCount(2)
  const example = rows().filter({ hasText: 'https://example.com' })
  await expect(example).toContainText(/(Opening websites|Deschiderea site-urilor): (Block|Blochează)/u)
  await expect(example).toContainText(/(Downloads|Descărcări): (Allow|Permite)/u)
  await expect(root()).not.toContainText(ERROR_CODE)

  const forget = btn(example, L('Forget https://example.com', 'Uită https://example.com'))
  await forget.click()
  const confirm = app.page.getByTestId('codevalanche-browser-settings-forget-site-confirm')
  await expect(confirm).toContainText(L('Forget this site?', 'Uiți acest site?'))
  await expect(confirm).toContainText('https://example.com')
  await btn(confirm, L('Cancel', 'Anulează')).click()
  await expect(confirm).toHaveCount(0)
  await expect(rows(), '„Anulează” păstrează site-ul.').toHaveCount(2)

  await forget.click()
  await btn(app.page.getByTestId('codevalanche-browser-settings-forget-site-confirm'), L('Forget', 'Uită')).click()
  await expect(rows()).toHaveCount(1)
  await waitSetting(app, s => (s.browser?.siteOverrides ?? []).length, 1, 'Un site rămas în setări.')
  scope = await reopen(app, 'browser')
  await expect(rows(), 'Uitarea rămâne după restart.').toHaveCount(1)
  await expect(rows().filter({ hasText: 'https://example.com' })).toHaveCount(0)
  await writeChange(app, patchBlock('browser', { siteOverrides: [] }))
  void scope
})
