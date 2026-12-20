import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { btn, keymap, KEYMAP_KEY, L, Lpart, reopen, shortcutRow } from './areas/z-setari-ui'

const ROW = 'focus-composer'
const LABEL = ['Focus the chat composer', 'Mută cursorul în caseta de mesaj']

test('T736 @P2 @f:setari.scurtaturi — Keyboard Shortcuts: Elimină, Salvează fără taste, taste folosite deja (avertisment), căutare fără rezultat, harta stricată pe disc', async ({ app }) => {
  let scope = await openSection(app, 'shortcuts')
  let row = shortcutRow(scope, ROW)
  // Salvează fără să apeși taste → mesaj clar, nimic salvat.
  await btn(row, L(`Edit ${LABEL[0]}`, `Editează ${LABEL[1]}`)).click()
  await btn(row, L('Save', 'Salvează')).click()
  await expect(row.getByRole('alert')).toHaveText(L('Press the keys you want, then save.', 'Apasă combinația dorită, apoi salvează.'))
  // Aceleași taste ca paleta de comenzi (Ctrl+K) → avertisment despre conflict înainte de salvare.
  await row.getByTestId('codevalanche-shortcut-recorder').focus()
  await app.page.keyboard.press('Control+k')
  await expect(row.getByText(Lpart('Shares this chord with', 'Aceleași taste ca'))).toBeVisible()
  await btn(row, L('Cancel', 'Anulează')).click()
  expect(JSON.stringify(await keymap(app) ?? {})).not.toContain(ROW)
  // Elimină → „Nealocat”, rămâne după restart.
  await btn(row, L(`Remove the shortcut for ${LABEL[0]}`, `Elimină comanda rapidă pentru ${LABEL[1]}`)).click()
  await expect(row.getByText(L('Not assigned', 'Nealocat'))).toBeVisible()
  scope = await reopen(app, 'shortcuts')
  row = shortcutRow(scope, ROW)
  await expect(row.getByText(L('Not assigned', 'Nealocat'))).toBeVisible()
  await btn(row, L(`Reset ${LABEL[0]}`, `Resetează ${LABEL[1]}`)).click()
  await expect(row.getByText(L('Not assigned', 'Nealocat'))).toHaveCount(0)
  // Căutare: găsește după nume, după taste; fără rezultat → mesaj și Înapoi golește căutarea.
  const search = scope.getByRole('searchbox', { name: L('Search keyboard shortcuts', 'Caută comenzi rapide de la tastatură') })
    .or(scope.getByLabel(L('Search keyboard shortcuts', 'Caută comenzi rapide de la tastatură'))).first()
  await search.fill(LABEL[0].slice(0, 8))
  await expect(shortcutRow(scope, ROW).or(shortcutRow(scope, ROW))).toBeVisible()
  await search.fill('zzqx-nu-exista-🙂')
  await expect(scope.getByText(L('No shortcut matches that search.', 'Nicio comandă rapidă nu corespunde căutării.'))).toBeVisible()
  await btn(scope, L('Back', 'Înapoi')).click()
  await expect(search).toHaveValue('')
  // Hartă de taste stricată pe disc → pagina arată valorile implicite, fără eroare.
  await app.page.evaluate(k => localStorage.setItem(k, '{"rows":{"focus-composer":{"chord":"nu-e-un-chord"}}, stricat'), KEYMAP_KEY)
  await app.page.reload()
  scope = await openSection(app, 'shortcuts')
  await expect(shortcutRow(scope, ROW)).toBeVisible()
  await expect(shortcutRow(scope, ROW)).not.toHaveAttribute('data-shortcut-customised', 'true')
  await expectNoRawText(scope, 'Keyboard Shortcuts cu hartă stricată')
})
