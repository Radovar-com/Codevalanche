import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'

test('T086 @P2 — Projects în modul listă păstrează sortarea și destinația cardului', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await app.page.getByTestId('project-tab-home').click()
  const board = app.page.getByTestId('board-projects')
  await board.getByTestId('board-view-list').click()
  await board.getByTestId('board-sort').click()
  await expect(board.getByTestId('board-project-tile')).toHaveCount(0)
  const rows = board.getByTestId('board-project-row')
  await expect(rows).toHaveCount(2)
  expect(await rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))).toEqual([alfa!.name, beta!.name])
  await rows.filter({ has: app.page.getByText(beta!.name, { exact: true }) }).click()
  await expectMarker(app, beta!, alfa!)
})
