import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'

test('T085 @P2 — Projects filtrează numele fără rezultat Alfa rămas în listă', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await app.page.getByTestId('project-tab-home').click()
  const board = app.page.getByTestId('board-projects')
  await board.getByTestId('board-search').fill('Beta')
  await expect(board.getByTestId('board-project-tile')).toHaveCount(1)
  await expect(board.getByRole('button', { name: alfa!.name, exact: true })).toHaveCount(0)
  await board.getByRole('button', { name: beta!.name, exact: true }).click()
  await expectMarker(app, beta!, alfa!)
})
