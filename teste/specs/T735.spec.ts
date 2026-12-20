import { test, expect } from '../fixtures/installed'
import { freshConversation, openConversation } from '../lib/user-journeys'
import { openSection } from './areas/z-setari'
import { btn, L, reopen, shortcutRow } from './areas/z-setari-ui'

const PALETTE = 'command-palette'
const EDIT = L('Edit Open the command palette', 'Editează Deschide paleta de comenzi')
const RESET = L('Reset Open the command palette', 'Resetează Deschide paleta de comenzi')

test('T735 @P2 @f:setari.scurtaturi — Keyboard Shortcuts: schimbi tastele paletei de comenzi; tastele noi chiar o deschid, cele vechi nu; după restart la fel; Resetează revine', async ({ app }) => {
  const w = await freshConversation(app, 'codex', 'T735')
  let scope = await openSection(app, 'shortcuts')
  const row = shortcutRow(scope, PALETTE)
  await btn(row, EDIT).click()
  const recorder = row.getByTestId('codevalanche-shortcut-recorder')
  await recorder.focus()
  await app.page.keyboard.press('Control+Shift+J')
  await expect(recorder).toContainText(/J/u)
  await btn(row, L('Save', 'Salvează')).click()
  await expect(row).toHaveAttribute('data-shortcut-customised', 'true')
  await expect(row.getByText(L('Changed', 'Schimbat'))).toBeVisible()
  const palette = app.page.getByTestId('codevalanche-studio-command-palette')
  const check = async () => {
    await openConversation(app, w)
    await app.page.keyboard.press('Control+k')
    await expect(palette, 'Tastele vechi nu mai deschid paleta.').toHaveCount(0)
    await app.page.keyboard.press('Control+Shift+J')
    await expect(palette, 'Tastele noi deschid paleta.').toBeVisible()
    await app.page.keyboard.press('Escape')
    await expect(palette).toHaveCount(0)
  }
  await check()
  await app.restart()
  await check()
  scope = await openSection(app, 'shortcuts')
  await btn(shortcutRow(scope, PALETTE), RESET).click()
  await expect(shortcutRow(scope, PALETTE)).not.toHaveAttribute('data-shortcut-customised', 'true')
  await openConversation(app, w)
  await app.page.keyboard.press('Control+k')
  await expect(palette, 'După Resetează, Ctrl+K deschide din nou paleta.').toBeVisible()
  await app.page.keyboard.press('Escape')
})
