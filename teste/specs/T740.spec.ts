import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { reopen, waitSetting } from './areas/z-setari-ui'

test('T740 @P3 @f:setari.voce — Voice › Avansat: pauza care încheie tura (400–3000 ms), scurtătura modului vocal se schimbă și se resetează; modelele instalate sunt afișate curat', async ({ app }) => {
  let scope = await openSection(app, 'voice')
  const advanced = scope.getByTestId('codevalanche-voice-advanced')
  await advanced.locator('summary').click()
  await expect(advanced).toHaveAttribute('open', '')
  const pause = advanced.getByTestId('codevalanche-voice-pause')
  await pause.focus()
  await app.page.keyboard.press('End')
  await waitSetting(app, s => s.voice?.turnEndSilenceMs, 3000, 'Pauza maximă 3000 ms.')
  await app.page.keyboard.press('Home')
  await waitSetting(app, s => s.voice?.turnEndSilenceMs, 400, 'Pauza minimă 400 ms.')
  await app.page.keyboard.press('ArrowRight')
  await waitSetting(app, s => s.voice?.turnEndSilenceMs, 500, 'Un pas = 100 ms.')
  const change = advanced.getByTestId('codevalanche-voice-shortcut-change')
  if (await change.count()) {
    const before = await advanced.getByTestId('codevalanche-voice-shortcut').innerText()
    await change.click()
    await advanced.getByTestId('codevalanche-shortcut-recorder').focus()
    await app.page.keyboard.press('Control+Shift+F8')
    await advanced.getByRole('button', { name: /^(Save|Salvează)$/u }).click()
    await expect(advanced.getByTestId('codevalanche-voice-shortcut')).toContainText(/F8/u)
    scope = await reopen(app, 'voice')
    await scope.getByTestId('codevalanche-voice-advanced').locator('summary').click()
    await expect(scope.getByTestId('codevalanche-voice-shortcut')).toContainText(/F8/u)
    await scope.getByTestId('codevalanche-voice-advanced').getByRole('button', { name: /^(Reset|Resetează)$/u }).click()
    await expect(scope.getByTestId('codevalanche-voice-shortcut')).toHaveText(before)
  }
  // Nu apăsăm „Elimină” pe modelele descărcate (ar șterge fișiere mari de pe PC); verificăm doar că sunt afișate curat.
  await expectNoRawText(scope.getByTestId('codevalanche-voice-advanced'), 'Voice › Avansat')
  await expect(scope.getByTestId('codevalanche-voice-pause')).toHaveValue('500')
})
