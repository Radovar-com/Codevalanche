import { test, expect } from '../fixtures/installed'
import { mission } from './areas/z-misiuni'
import { openSection } from './areas/z-setari'
import { btn, checkedState, L, reopen } from './areas/z-setari-ui'

const ICONS_KEY = 'codevalanche-studio:project-icons:v1'
const iconOf = (app: any, id: string) => app.page.evaluate(([k, id]: string[]) => { try { return JSON.parse(localStorage.getItem(k) ?? '{}')?.[id] ?? JSON.parse(localStorage.getItem(k) ?? '{}')?.icons?.[id] ?? null } catch { return 'stricat' } }, [ICONS_KEY, id])

async function choose(app: any, scope: any, name: string) {
  await scope.getByTestId('project-settings-picker').click()
  await app.page.getByRole('option', { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u') }).click()
}

test('T725 @P2 @f:setari.proiecte @f:proiecte.pictograma — Settings › Projects: iconiță (monogramă), „Folosește automată”, regulile Claude, copertă și fundal se deschid și se închid curat', async ({ app }) => {
  const w = await mission(app, 'T725')
  let scope = await openSection(app, 'projects')
  await choose(app, scope, w.name)
  await expect(scope.getByText(L('Automatic', 'Automată'))).toBeVisible()
  // Anulează nu schimbă nimic.
  await scope.getByTestId('project-settings-choose-icon').click()
  let dialog = app.page.getByTestId('project-icon-dialog')
  await expect(dialog).toBeVisible()
  await btn(dialog, L('Cancel', 'Anulează')).click()
  await expect(dialog).toHaveCount(0)
  expect(await iconOf(app, w.id)).toBeNull()
  // Monogramă: 8 caractere maxim, se salvează.
  await scope.getByTestId('project-settings-choose-icon').click()
  dialog = app.page.getByTestId('project-icon-dialog')
  await dialog.getByTestId('project-icon-tab-monogram').click()
  const letters = dialog.getByLabel(L('Letters', 'Litere'))
  await letters.fill('ABCDEFGHIJ')
  await expect(letters).toHaveValue('ABCDEFGH')
  await letters.fill('Ș7')
  await dialog.getByTestId('project-icon-save').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => iconOf(app, w.id)).toMatchObject({ kind: 'monogram' })
  await expect(btn(scope, L('Use automatic', 'Folosește automată'))).toBeVisible()
  scope = await reopen(app, 'projects')
  await choose(app, scope, w.name)
  await expect(btn(scope, L('Use automatic', 'Folosește automată')), 'Iconița aleasă rămâne după restart.').toBeVisible()
  await btn(scope, L('Use automatic', 'Folosește automată')).click()
  await expect(scope.getByText(L('Automatic', 'Automată'))).toBeVisible()
  await expect.poll(() => iconOf(app, w.id)).toBeNull()
  // Regulile Claude din folderul proiectului: comutatorul se schimbă și rămâne după restart.
  const rules = scope.getByTestId('project-settings-claude-rules')
  if (await rules.count()) {
    const before = await checkedState(rules)
    await rules.click()
    await expect(rules).toHaveAttribute('aria-checked', String(!before))
    scope = await reopen(app, 'projects')
    await choose(app, scope, w.name)
    await expect(scope.getByTestId('project-settings-claude-rules')).toHaveAttribute('aria-checked', String(!before))
  }
  // Copertă și fundal: alegerea se deschide și Escape o închide fără eroare.
  for (const label of [L('Choose cover', 'Alege coperta'), L('Choose background', 'Alege fundalul')]) {
    await btn(scope, label).click()
    await expect(app.page.getByRole('dialog')).toBeVisible()
    await app.page.keyboard.press('Escape')
    await expect(app.page.getByRole('dialog')).toHaveCount(0)
  }
})
