import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { captureExternal, externalOpened, L } from './areas/z-setari-ui'

test('T734 @P3 @f:setari.profil — Profile › Distribuie: cardul arată numele, Copiază / Salvează dau un mesaj clar, X/LinkedIn/Reddit deschid adresa corectă, Escape închide', async ({ app }) => {
  const scope = await openSection(app, 'profile')
  const name = (await scope.getByTestId('codevalanche-profile-name').innerText()).trim()
  await scope.getByTestId('codevalanche-profile-share').click()
  const dialog = app.page.getByRole('dialog', { name: L('Share your activity', 'Distribuie-ți activitatea') })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('codevalanche-profile-share-card')).toContainText(name)
  const status = dialog.getByRole('status').last()
  await dialog.getByRole('button', { name: L('Copy activity image', 'Copiază imaginea activității') }).click()
  await expect(status).not.toHaveText(/^\s*$/u, { timeout: 15_000 })
  await expectNoRawText(status, 'mesajul după Copiază')
  await dialog.getByRole('button', { name: L('Save activity image as PNG', 'Salvează imaginea activității ca PNG') }).click()
  await expect(status).not.toHaveText(/^\s*$/u, { timeout: 15_000 })
  await expectNoRawText(status, 'mesajul după Salvează')
  if (await captureExternal(app)) {
    for (const [platform, host] of [['X', /^https:\/\/(x|twitter)\.com\//u], ['LinkedIn', /^https:\/\/(www\.)?linkedin\.com\//u], ['Reddit', /^https:\/\/(www\.)?reddit\.com\//u]] as const) {
      const before = (await externalOpened(app)).length
      await dialog.getByRole('button', { name: L(`Share activity on ${platform}`, `Distribuie activitatea pe ${platform}`) }).click()
      await expect.poll(async () => (await externalOpened(app)).length, { timeout: 15_000 }).toBe(before + 1)
      expect((await externalOpened(app))[before]).toMatch(host)
      await expectNoRawText(status, `mesajul după ${platform}`)
    }
  }
  await app.page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})
