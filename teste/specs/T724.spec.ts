import { test, expect } from '../fixtures/installed'
import { api } from '../lib/user-journeys'
import { expectNoRawText } from './areas/z-comun'
import { mission } from './areas/z-misiuni'
import { openSection } from './areas/z-setari'
import { btn, L, reopen } from './areas/z-setari-ui'

const SAVE = L('Save', 'Salvează')
const nameOf = async (app: any, id: string) => (await api(app, '/api/codevalanche/workspaces')).workspaces.find((w: any) => w.id === id)?.name

test('T724 @P2 @f:setari.proiecte @f:proiecte.validare-nume — Settings › Projects: alegi proiectul, îl redenumești (Enter și Save), limitele numelui, rămâne după restart', async ({ app }) => {
  const w = await mission(app, 'T724')
  let scope = await openSection(app, 'projects')
  const picker = scope.getByTestId('project-settings-picker')
  await picker.click()
  await app.page.getByRole('option', { name: new RegExp(w.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u') }).click()
  const field = scope.getByTestId('project-settings-name')
  await expect(field).toHaveValue(w.name)
  await expect(btn(scope, SAVE), 'Fără schimbare, nu apare Save.').toHaveCount(0)
  await field.fill('     ')
  await expect(btn(scope, SAVE), 'Doar spații: nu apare Save.').toHaveCount(0)
  await field.fill('x'.repeat(130))
  await expect(field, 'Numele are cel mult 120 de caractere.').toHaveValue('x'.repeat(120))
  const emoji = `T724 ăîșț 🚀 ${Date.now()}`
  await field.fill(`  ${emoji}  `)
  await btn(scope, SAVE).click()
  await expect.poll(() => nameOf(app, w.id), { message: 'Numele salvat e fără spațiile de la margini.' }).toBe(emoji)
  await expect(btn(scope, SAVE)).toHaveCount(0)
  const second = `${emoji} doi`
  await field.fill(second)
  await field.press('Enter')
  await expect.poll(() => nameOf(app, w.id)).toBe(second)
  await expectNoRawText(scope, 'Settings › Projects după redenumire')
  scope = await reopen(app, 'projects')
  await scope.getByTestId('project-settings-picker').click()
  await app.page.getByRole('option', { name: new RegExp(second.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u') }).click()
  await expect(scope.getByTestId('project-settings-name')).toHaveValue(second)
})
