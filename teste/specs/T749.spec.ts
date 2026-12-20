import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, readSettings, writeChange } from './areas/z-setari'
import { ERROR_CODE, L, reopen, sw, waitSetting } from './areas/z-setari-ui'

const ENABLE = L('Enable Computer Use', 'Activează Utilizarea computerului')
const CAPS: [string, string][] = [['Capture', 'Captură'], ['Accessibility', 'Accesibilitate'], ['Input', 'Control'], ['Esc stop', 'Oprire cu Esc']]

test('T749 @P2 @f:setari.computer-use — Computer Use: comutatorul pornește/oprește secțiunea; pornit arată ce permite calculatorul și listele (goale curat); oprit ascunde tot; rămâne după restart; nicio eroare brută', async ({ app }) => {
  await writeChange(app, patchBlock('computerUse', { enabled: false }))
  let scope = await openSection(app, 'computerUse')
  const root = app.page.getByTestId('codevalanche-computer-use-settings')
  await expect(root).toBeVisible()
  await expect(sw(root, ENABLE)).toHaveAttribute('aria-checked', 'false')
  await expect(root.getByText(L('Denied apps', 'Aplicații refuzate')), 'Oprit: listele de aplicații nu se arată.').toHaveCount(0)

  await sw(root, ENABLE).click()
  await expect(sw(root, ENABLE)).toHaveAttribute('aria-checked', 'true')
  await waitSetting(app, s => s.computerUse?.enabled, true, 'Computer Use pornit în setări.')
  await expect(root.getByText(L('Reading native Computer Use status…', 'Se citește starea nativă pentru Utilizarea computerului…')), 'Citirea stării se termină.').toHaveCount(0, { timeout: 20_000 })
  await expect(root.getByText(L('Always-allowed apps', 'Aplicații permise întotdeauna')).first()).toBeVisible()
  await expect(root.getByText(L('Denied apps', 'Aplicații refuzate')).first()).toBeVisible()
  for (const [en, ro] of CAPS) await expect(root.getByText(L(en, ro)).first(), `Celula „${en}” apare.`).toBeVisible()
  const empties = root.getByText(/^(No applications are (always allowed|denied)\.|Nicio aplicație nu este (permisă întotdeauna|refuzată)\.)$/u)
  const rules = root.getByRole('button', { name: /^(Remove|Elimină) /u })
  expect((await empties.count()) + (await rules.count()), 'Fiecare listă e fie goală curat, fie cu reguli.').toBeGreaterThan(0)
  await expect(root, 'Fără coduri de eroare în secțiune.').not.toContainText(ERROR_CODE)

  scope = await reopen(app, 'computerUse')
  await expect(sw(scope, ENABLE), 'Pornit rămâne după restart.').toHaveAttribute('aria-checked', 'true')

  await sw(scope, ENABLE).click()
  await waitSetting(app, s => s.computerUse?.enabled, false, 'Oprit la loc.')
  await expect(scope.getByText(L('Denied apps', 'Aplicații refuzate'))).toHaveCount(0)
  // Rapid double toggle ends in a consistent state.
  await sw(scope, ENABLE).dblclick()
  await expect(async () => {
    const shown = (await sw(scope, ENABLE).getAttribute('aria-checked')) === 'true'
    const saved = (await readSettings(app)).settings.computerUse?.enabled
    expect(saved === shown, 'Ce se vede = ce e salvat.').toBe(true)
  }).toPass({ timeout: 15_000 })
  await writeChange(app, patchBlock('computerUse', { enabled: false }))
})
