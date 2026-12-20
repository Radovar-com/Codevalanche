import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { btn, captureExternal, externalOpened, L, reopen, waitSetting } from './areas/z-setari-ui'

test('T728 @P2 @f:setari.despre @f:update.verificare — About: versiunea, istoricul lansărilor, licențele terțe (cu Înapoi), linkurile legale și descărcarea automată a actualizărilor', async ({ app }) => {
  let scope = await openSection(app, 'about')
  const version = scope.locator('[data-about-version-update] code')
  await expect(version).toHaveText(/^v\d+\.\d+\.\d+/u)
  await expectNoRawText(scope.locator('[data-about-version-update]'), 'rândul Versiune și actualizare')
  // Licențele terțe se încarcă (nu eroare) și Înapoi revine pe About.
  await btn(scope, L('View notices', 'Vezi licențele')).click()
  const notices = app.page.getByTestId('codevalanche-desktop-about-third-party-notices')
  await expect(notices).toBeVisible()
  await expect(notices.getByRole('status')).toHaveCount(0, { timeout: 20_000 })
  await expect(notices.getByRole('alert')).toHaveCount(0)
  expect((await notices.innerText()).length, 'Licențele au conținut real.').toBeGreaterThan(500)
  await btn(notices, L('Back', 'Înapoi')).first().click()
  await expect(app.page.getByTestId('codevalanche-desktop-about-release-history')).toBeVisible()
  // Linkurile externe: adresele corecte; clicurile nu deschid ferestre pe PC.
  scope = await openSection(app, 'about')
  const links = scope.getByRole('link', { name: L('Open in browser', 'Deschide în browser') })
  await expect(links).toHaveCount(2)
  expect(await links.evaluateAll(a => a.map(x => (x as HTMLAnchorElement).href))).toEqual(['https://codevalanche.com/privacy.html', 'https://codevalanche.com/terms.html'])
  if (await captureExternal(app)) {
    await scope.locator('[data-action="show-release-history"]').click()
    await links.first().click()
    await expect.poll(() => externalOpened(app)).toEqual(['https://codevalanche.com/changelog.html', 'https://codevalanche.com/privacy.html'])
  }
  // Descărcarea automată: se poate opri și rămâne oprită după restart (pornirea depinde de canalul de actualizări).
  const auto = scope.locator('[data-action="toggle-automatic-update-download"]')
  if (await auto.isEnabled() && (await auto.getAttribute('aria-checked')) === 'true') {
    await auto.click()
    await waitSetting(app, s => s.updates?.automaticDownload, false, 'automaticDownload oprit')
    scope = await reopen(app, 'about')
    await expect(scope.locator('[data-action="toggle-automatic-update-download"]')).toHaveAttribute('aria-checked', 'false')
    if (await scope.locator('[data-action="toggle-automatic-update-download"]').isEnabled()) {
      await scope.locator('[data-action="toggle-automatic-update-download"]').click()
      await waitSetting(app, s => s.updates?.automaticDownload, true, 'automaticDownload repornit')
    }
  }
})
