import { test, expect } from '../fixtures/installed'
import { openSection, readSettings } from './areas/z-setari'
import { btn, flip, L, reopen, sw, waitSetting } from './areas/z-setari-ui'

const ENABLED = L('Keyboard shortcut for Quick Ask', 'Scurtătură de tastatură pentru Întrebare rapidă')
const CHANGE = L('Change', 'Schimbă')

test('T737 @P2 @f:setari.quick-ask @f:setari.scurtaturi — Quick Ask: oprit/pornit; o combinație bună se salvează; Ctrl+K și Ctrl+Alt+K sunt refuzate cu motivul; Escape anulează; Folosește implicita', async ({ app }) => {
  let scope = await openSection(app, 'shortcuts')
  const card = scope.getByTestId('codevalanche-quick-ask-settings')
  if ((await sw(card, ENABLED).getAttribute('aria-checked')) !== 'true') await flip(app, card, ENABLED, s => s.quickAsk?.enabled)
  const kbd = card.getByTestId('codevalanche-quick-ask-shortcut')
  const change = btn(card, CHANGE)
  // Refuzuri (nimic salvat).
  const before = (await readSettings(app)).settings.quickAsk?.shortcut
  await change.click()
  await app.page.keyboard.press('Control+k')
  await expect(card.getByRole('alert')).toHaveText(L('Hold two of Ctrl, Alt and Shift with that key.', 'Ține apăsate două dintre Ctrl, Alt și Shift împreună cu tasta aceea.'))
  await app.page.keyboard.press('Control+Alt+k')
  await expect(card.getByRole('alert')).toHaveText(L('Ctrl+Alt with a letter or digit types characters on many keyboards. Add Shift.', 'Ctrl+Alt cu o literă sau o cifră scrie caractere pe multe tastaturi. Adaugă Shift.'))
  await app.page.keyboard.press('Escape')
  await expect(kbd).toHaveText(before)
  expect((await readSettings(app)).settings.quickAsk?.shortcut).toBe(before)
  // Combinație bună.
  await change.click()
  await app.page.keyboard.press('Control+Shift+F7')
  await waitSetting(app, s => s.quickAsk?.shortcut, 'Ctrl+Shift+F7', 'Combinația bună se salvează.')
  await expect(kbd).toHaveText('Ctrl+Shift+F7')
  scope = await reopen(app, 'shortcuts')
  const again = scope.getByTestId('codevalanche-quick-ask-settings')
  await expect(again.getByTestId('codevalanche-quick-ask-shortcut')).toHaveText('Ctrl+Shift+F7')
  await btn(again, L('Use default', 'Folosește implicita')).click()
  await waitSetting(app, s => s.quickAsk?.shortcut, 'Ctrl+Alt+Space', 'Implicita revine.')
  await expect(btn(again, L('Use default', 'Folosește implicita')), 'Pe implicită, butonul nu mai are efect.').toBeDisabled()
  // Oprit → butonul Schimbă nu se poate folosi; rămâne oprit după restart.
  expect(await flip(app, again, ENABLED, s => s.quickAsk?.enabled)).toBe(false)
  await expect(btn(again, CHANGE)).toBeDisabled()
  scope = await reopen(app, 'shortcuts')
  await expect(sw(scope.getByTestId('codevalanche-quick-ask-settings'), ENABLED)).toHaveAttribute('aria-checked', 'false')
  await flip(app, scope.getByTestId('codevalanche-quick-ask-settings'), ENABLED, s => s.quickAsk?.enabled)
})
