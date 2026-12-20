import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection, readSettings } from './areas/z-setari'
import { L, reopen, waitSetting } from './areas/z-setari-ui'

test('T738 @P2 @f:setari.voce — Voice › Vorbire în text: fiecare variantă din „Unde se transcrie” se salvează cu explicația ei; limba vorbită aleasă rămâne după restart', async ({ app }) => {
  let scope = await openSection(app, 'voice')
  const route = scope.getByTestId('codevalanche-voice-route-select')
  await route.click()
  const options = app.page.getByRole('option')
  const count = await options.count()
  expect(count, 'Cel puțin două variante (pe calculator și cu cheie).').toBeGreaterThanOrEqual(2)
  await app.page.keyboard.press('Escape')
  const seen = new Set<string>()
  for (let i = 0; i < count; i++) {
    await route.click()
    await app.page.getByRole('option').nth(i).click()
    await expect.poll(async () => (await readSettings(app)).settings.voice?.route).toMatch(/^(local|groq|openai)$/u)
    const saved = (await readSettings(app)).settings.voice.route
    seen.add(saved)
    await expect(scope.getByTestId('codevalanche-voice-route-hint')).toBeVisible()
    await expectNoRawText(scope.getByTestId('codevalanche-voice-route-hint'), `explicația pentru ${saved}`)
    const key = scope.locator(`[data-testid^="codevalanche-voice-key-"]`)
    if (await key.count()) { // butonul de cheie se deschide și se închide; nu scriem nicio cheie
      await key.click()
      await expect(key).toHaveAttribute('aria-expanded', 'true')
      await key.click()
      await expect(key).toHaveAttribute('aria-expanded', 'false')
    }
  }
  expect(seen.size, 'Fiecare variantă salvează altă valoare.').toBe(count)
  // Revenim pe calculator (fără cost).
  await route.click()
  await app.page.getByRole('option').first().click()
  await waitSetting(app, s => s.voice?.route, 'local', 'Prima variantă e cea locală.')
  // Limba vorbită.
  const language = scope.getByRole('combobox', { name: L('Language you speak', 'Limba în care vorbești') })
  await language.click()
  await app.page.getByRole('option', { name: /Română|Romanian/u }).click()
  await waitSetting(app, s => [s.voice?.dictationLanguage, s.voice?.dictationLanguageChosen], ['ro', true], 'Limba română aleasă explicit.')
  scope = await reopen(app, 'voice')
  await expect(scope.getByRole('combobox', { name: L('Language you speak', 'Limba în care vorbești') })).toContainText(/Română|Romanian/u)
})
