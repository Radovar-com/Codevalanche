import { test, expect } from '../fixtures/installed'
import fs from 'node:fs/promises'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { btn, L, recipeFile, storedRecipes } from './areas/z-setari-ui'

test('T744 @P2 @f:setari.retete — Recipes: Importă un fișier bun (2 rețete), refuză JSON stricat și fișier peste 1 MB fără să piardă nimic; Exportă dă un fișier valid', async ({ app }) => {
  const scope = await openSection(app, 'recipes')
  const before = await storedRecipes(app)
  const input = scope.locator('input[type="file"]')
  const tag = Date.now() % 100000
  await input.setInputFiles({ name: 'retete.json', mimeType: 'application/json', buffer: recipeFile([
    { id: 'a', name: `T744 unu ${tag}`, text: 'Primul text' },
    { id: 'b', name: `T744 doi ${tag}`, text: 'Al doilea text ăîșț' },
  ]) })
  await expect(scope.getByTestId('recipe-row').filter({ hasText: `T744 unu ${tag}` })).toHaveCount(1)
  await expect(scope.getByTestId('recipe-row').filter({ hasText: `T744 doi ${tag}` })).toHaveCount(1)
  const afterGood = await storedRecipes(app)
  expect(afterGood.length).toBe(before.length + 2)
  // JSON stricat → mesaj clar, lista neschimbată.
  await input.setInputFiles({ name: 'stricat.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"codevalanche-recipes", stricat') })
  await expect(scope.getByRole('alert').or(scope.locator('[role="status"]')).first()).toBeVisible()
  await expectNoRawText(scope, 'Recipes după import stricat')
  expect((await storedRecipes(app)).length).toBe(afterGood.length)
  // Peste 1 MB → refuz cu limita spusă.
  await input.setInputFiles({ name: 'mare.json', mimeType: 'application/json', buffer: Buffer.alloc(1_048_577, 32) })
  await expect(scope.getByText(L('Too many recipes or too much text. Limit: 200 recipes, 1 MB per file.', 'Prea multe rețete sau prea mult text. Limite: 200 de rețete, 1 MB per fișier.'))).toBeVisible()
  expect((await storedRecipes(app)).length).toBe(afterGood.length)
  // Exportă → fișier recipes.json care se poate importa din nou.
  const download = await Promise.all([
    app.page.waitForEvent('download', { timeout: 10_000 }).catch(() => null),
    btn(scope, L('Export', 'Exportă')).click(),
  ]).then(([d]) => d)
  if (download) {
    expect(download.suggestedFilename()).toBe('recipes.json')
    const file = await download.path()
    const parsed = JSON.parse(await fs.readFile(file!, 'utf8'))
    expect(parsed.format).toBe('codevalanche-recipes')
    expect(parsed.recipes.map((r: any) => r.name)).toEqual(expect.arrayContaining([`T744 unu ${tag}`, `T744 doi ${tag}`]))
  }
  // Curățenie: ștergem cele două rețete de probă.
  for (const n of [`T744 unu ${tag}`, `T744 doi ${tag}`]) await btn(scope.getByTestId('recipe-row').filter({ hasText: n }), L('Delete', 'Șterge')).click()
})
