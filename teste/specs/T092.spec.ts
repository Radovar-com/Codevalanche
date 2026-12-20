import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'

test('T092 @P2 — Eliminarea favoritului persistă fără pierderea proiectului', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await app.page.getByTestId('project-tab-home').click()
  const card = app.page.getByTestId('board-projects').locator('.cv-board-project-card').filter({ has: app.page.getByRole('button', { name: alfa!.name, exact: true }) })
  await card.getByTestId('board-project-favorite').click()
  const favorite = app.page.getByTestId('sidebar-favorites').getByTestId('sidebar-project').filter({ hasText: alfa!.name })
  await expect(favorite).toHaveCount(1)
  await favorite.getByTestId('sidebar-project-favorite').click()
  await expect(app.page.getByTestId('sidebar-favorites')).toHaveCount(0)
  await expect.poll(async () => JSON.parse((await api(app, '/api/codevalanche/studio-ui-state')).studioUiState.rendererPreferences['codevalanche-studio:pinned-projects:v1'] ?? 'null')).toEqual([])
  await app.restart()
  await app.page.getByTestId('project-tab-home').click()
  await expect(app.page.getByTestId('sidebar-favorites')).toHaveCount(0)
  const restored = app.page.getByTestId('board-projects').locator('.cv-board-project-card').filter({ has: app.page.getByRole('button', { name: alfa!.name, exact: true }) })
  await expect(restored).toHaveCount(1)
  await expect(restored.getByTestId('board-project-favorite')).toHaveAttribute('aria-pressed', 'false')
  await restored.getByRole('button', { name: alfa!.name, exact: true }).click()
  await expectMarker(app, alfa!, beta!)
})
