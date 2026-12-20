import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'

test('T091 @P2 — Favoritul Alfa este unic după restart și deschide fișierul Alfa', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await app.page.getByTestId('project-tab-home').click()
  const card = app.page.getByTestId('board-projects').locator('.cv-board-project-card').filter({ has: app.page.getByRole('button', { name: alfa!.name, exact: true }) })
  await card.getByTestId('board-project-favorite').click()
  const favorites = app.page.getByTestId('sidebar-favorites')
  await expect(favorites.getByTestId('sidebar-project').filter({ hasText: alfa!.name })).toHaveCount(1)
  await expect.poll(async () => JSON.parse((await api(app, '/api/codevalanche/studio-ui-state')).studioUiState.rendererPreferences['codevalanche-studio:pinned-projects:v1'] ?? '[]')).toEqual([alfa!.id])
  await app.restart()
  await app.page.getByTestId('project-tab-home').click()
  const restored = app.page.getByTestId('sidebar-favorites').getByTestId('sidebar-project').filter({ hasText: alfa!.name })
  await expect(restored).toHaveCount(1)
  await expect(restored.getByTestId('sidebar-project-favorite')).toHaveAttribute('aria-pressed', 'true')
  await restored.getByTestId('sidebar-project-open').click()
  await expectMarker(app, alfa!, beta!)
})
