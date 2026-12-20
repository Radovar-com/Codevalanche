import { test, expect } from '../fixtures/installed'
import { project } from '../lib/user-journeys'
import { iconMap, denyStorage, restoreStorage } from './areas/i'

test('T224 @P2 — Save icon păstrează dialogul și alegerea când stocarea locală refuză', async ({ app }) => {
  const w = await project(app)
  await app.page.getByTestId('project-tab-home').click()
  const card = app.page.getByTestId('board-projects').locator('.cv-board-project-card').filter({ has: app.page.getByRole('button', { name: w.name, exact: true }) })
  await card.locator('.cv-board-project-menu').getByRole('button').click()
  await app.page.getByTestId('project-menu-settings').click()
  await app.page.getByTestId('project-settings-choose-icon').click()
  const dialog = app.page.getByTestId('project-icon-dialog')
  await dialog.getByTestId('project-icon-tab-emoji').click()
  const chosen = dialog.getByRole('radiogroup', { name: 'Emoji', exact: true }).getByRole('radio').nth(2)
  const emoji = await chosen.getAttribute('aria-label')
  await chosen.click()
  const before = await iconMap(app)
  await denyStorage(app, 'codevalanche-studio:project-icons:v1')
  let hits = 0
  try {
    await dialog.getByTestId('project-icon-save').click()
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('alert')).toContainText(/icon|pictogram/iu)
    await expect(chosen).toHaveAttribute('aria-checked', 'true')
    expect(await iconMap(app)).toEqual(before)
  } finally { hits = await restoreStorage(app) }
  expect(hits).toBeGreaterThan(0)
  await dialog.getByTestId('project-icon-save').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(async () => (await iconMap(app))[w.id]).toEqual({ kind: 'emoji', emoji })
  await app.restart()
  expect((await iconMap(app))[w.id]).toEqual({ kind: 'emoji', emoji })
})
