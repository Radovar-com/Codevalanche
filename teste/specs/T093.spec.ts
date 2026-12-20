import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'

test('T093 @P2 — Steaua din Projects se sincronizează cu Favorites după restart', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await app.page.getByTestId('project-tab-home').click()
  const board = app.page.getByTestId('board-projects')
  const card = board.locator('.cv-board-project-card').filter({ has: app.page.getByRole('button', { name: beta!.name, exact: true }) })
  await card.getByTestId('board-project-favorite').click()
  await expect(card.getByTestId('board-project-favorite')).toHaveAttribute('aria-pressed', 'true')
  await expect(app.page.getByTestId('sidebar-favorites').getByTestId('sidebar-project').filter({ hasText: beta!.name })).toHaveCount(1)
  await expect.poll(async () => JSON.parse((await api(app, '/api/codevalanche/studio-ui-state')).studioUiState.rendererPreferences['codevalanche-studio:pinned-projects:v1'] ?? '[]')).toEqual([beta!.id])
  await app.restart()
  await app.page.getByTestId('project-tab-home').click()
  const restored = app.page.getByTestId('board-projects').locator('.cv-board-project-card').filter({ has: app.page.getByRole('button', { name: beta!.name, exact: true }) })
  await expect(restored.getByTestId('board-project-favorite')).toHaveAttribute('aria-pressed', 'true')
  await restored.getByRole('button', { name: beta!.name, exact: true }).click()
  await expectMarker(app, beta!, alfa!)
})
