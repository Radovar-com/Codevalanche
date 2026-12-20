import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { openProject, expectMarker } from './areas/c'

test('T083 @P2 — Search în proiect nu include conversația din celălalt workspace', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  await app.page.getByTestId('sidebar-focus-search').click()
  const dialog = app.page.getByRole('dialog')
  const results = app.page.getByTestId('sidebar-search-results')
  await dialog.getByRole('searchbox').fill(beta!.conversationTitle)
  await expect(results).toHaveAttribute('aria-busy', 'false')
  await expect(results.getByRole('link')).toHaveCount(0)
  await dialog.getByRole('searchbox').fill(alfa!.conversationTitle)
  const match = results.getByRole('link').filter({ hasText: alfa!.conversationTitle })
  await expect(match).toHaveCount(1)
  await expect(results.getByRole('link')).toHaveCount(1)
  await expect(results).toHaveAttribute('aria-busy', 'false')
  const href = new URL((await match.getAttribute('href'))!, app.page.url())
  expect(href.searchParams.get('workspaceId')).toBe(alfa!.id)
  expect(href.searchParams.get('conversationId')).toBe(alfa!.conversationId)
  await match.click()
  await expect(dialog).not.toBeVisible()
  await expectMarker(app, alfa!, beta!)
})
