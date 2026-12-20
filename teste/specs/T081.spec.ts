import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'

test('T081 @P2 — Home deschide o singură identitate Alfa cu fișierul său exact', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  const listed = await api(app, '/api/codevalanche/workspaces')
  for (const project of [alfa!, beta!]) {
    expect(listed.workspaces.filter((row: { id: string; name: string }) => row.id === project.id && row.name === project.name)).toHaveLength(1)
  }
  await app.page.getByTestId('project-tab-home').click()
  await expect(app.page.getByTestId('project-tab-home')).toHaveAttribute('aria-selected', 'true')
  const board = app.page.getByTestId('board-projects')
  await expect(board.getByRole('button', { name: alfa!.name, exact: true })).toHaveCount(1)
  await expect(board.getByRole('button', { name: beta!.name, exact: true })).toHaveCount(1)
  await board.getByRole('button', { name: alfa!.name, exact: true }).click()
  await expectMarker(app, alfa!, beta!)
})
