import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { openProject, expectMarker } from './areas/c'

test('T100 @P2 — Plus filtrează conversațiile și Enter deschide identitatea Beta exactă', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  await app.page.getByTestId('project-tab-new').click()
  const board = app.page.getByTestId('board-open')
  await board.getByTestId('board-open-filter-task').click()
  await expect(board.getByTestId('board-open-filter-task')).toHaveAttribute('aria-pressed', 'true')
  await board.getByTestId('board-search').fill(beta!.conversationTitle)
  const rows = board.getByTestId('board-open-row')
  await expect(rows).toHaveCount(1)
  await expect(rows).toHaveAttribute('data-kind', 'task')
  await expect(rows).toHaveAttribute('aria-label', beta!.conversationTitle)
  await expect(rows).toContainText(beta!.name)
  await board.getByTestId('board-search').press('Enter')
  await expect(board).not.toBeVisible()
  await expect.poll(() => new URL(app.page.url()).searchParams.get('workspaceId')).toBe(beta!.id)
  await expect.poll(() => new URL(app.page.url()).searchParams.get('conversationId')).toBe(beta!.conversationId)
  await expectMarker(app, beta!, alfa!)
})
