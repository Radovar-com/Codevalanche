import { test, expect } from '../fixtures/installed'
import { openSection } from './areas/z-setari'
import { btn, L, reopen, storedRecipes } from './areas/z-setari-ui'

const NAME = `T743 Rețetă ăîșț ${Date.now() % 100000}`

test('T743 @P2 @f:setari.retete — Recipes: Adaugă (câmpuri goale refuzate, nume max 100), Editează, Șterge cu Anulează care o pune la loc, totul rămâne după restart', async ({ app }) => {
  let scope = await openSection(app, 'recipes')
  await btn(scope, L('Add recipe', 'Adaugă rețetă')).click()
  let dialog = app.page.getByRole('dialog', { name: L('New recipe', 'Rețetă nouă') })
  const name = dialog.getByLabel(L('Name', 'Nume'))
  const text = dialog.getByLabel(L('Request', 'Cerere'))
  await name.fill('   ')
  await text.fill('Ceva')
  await btn(dialog, L('Save', 'Salvează')).click()
  await expect(dialog.getByText(L('Fill in every field before continuing.', 'Completează toate câmpurile înainte de a continua.'))).toBeVisible()
  await name.fill('N'.repeat(120))
  await expect(name).toHaveValue('N'.repeat(100))
  await name.fill(NAME)
  await text.fill('Rezumă fișierul {fișier} în 3 rânduri 🙂')
  await btn(dialog, L('Save', 'Salvează')).click()
  await expect(dialog).toHaveCount(0)
  const row = scope.getByTestId('recipe-row').filter({ hasText: NAME })
  await expect(row).toHaveCount(1)
  await expect.poll(async () => (await storedRecipes(app)).some(r => r.name === NAME)).toBe(true)
  // Editează.
  await btn(row, L('Edit', 'Editează')).click()
  dialog = app.page.getByRole('dialog', { name: L('Edit recipe', 'Editează rețeta') })
  await dialog.getByLabel(L('Request', 'Cerere')).fill('Text nou T743')
  await btn(dialog, L('Save', 'Salvează')).click()
  await expect(row).toContainText('Text nou T743')
  scope = await reopen(app, 'recipes')
  const again = scope.getByTestId('recipe-row').filter({ hasText: NAME })
  await expect(again).toContainText('Text nou T743')
  // Șterge → Anulează o pune la loc, în aceeași poziție.
  const order = await scope.getByTestId('recipe-row').allInnerTexts()
  await btn(again, L('Delete', 'Șterge')).click()
  await expect(scope.getByTestId('recipe-row').filter({ hasText: NAME })).toHaveCount(0)
  await app.page.getByRole('button', { name: L('Undo', 'Anulează') }).click()
  await expect(scope.getByTestId('recipe-row').filter({ hasText: NAME })).toHaveCount(1)
  expect(await scope.getByTestId('recipe-row').allInnerTexts()).toEqual(order)
  // Ștergere definitivă (fără Anulează) rămâne după restart.
  await btn(scope.getByTestId('recipe-row').filter({ hasText: NAME }), L('Delete', 'Șterge')).click()
  scope = await reopen(app, 'recipes')
  await expect(scope.getByTestId('recipe-row').filter({ hasText: NAME })).toHaveCount(0)
})
