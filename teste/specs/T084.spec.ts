import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'

test('T084 @P2 — Search global înlocuiește rezultatul gol cu conversația Beta exactă', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await app.page.getByTestId('project-tab-home').click()
  // New-bar Search has no stable test ID; these are its actual EN/RO labels.
  await app.page.getByTestId('codevalanche-studio-conversation-sidebar').getByRole('button', { name: /^(Search|Caută)$/u }).click()
  const dialog = app.page.getByRole('dialog')
  const input = dialog.getByRole('searchbox')
  const results = app.page.getByTestId('sidebar-search-results')
  await input.fill('PLAYLIST_T084_NO_SUCH_CONVERSATION')
  await expect(results).toHaveAttribute('aria-busy', 'false')
  await expect(results.getByRole('link')).toHaveCount(0)
  await input.fill(beta!.conversationTitle)
  const match = results.getByRole('link').filter({ hasText: beta!.conversationTitle })
  await expect(match).toHaveCount(1)
  await expect(results.getByRole('link')).toHaveCount(1)
  await expect(results).toHaveAttribute('aria-busy', 'false')
  await expect(results.getByRole('link').filter({ hasText: alfa!.conversationTitle })).toHaveCount(0)
  const href = new URL((await match.getAttribute('href'))!, app.page.url())
  expect(href.searchParams.get('workspaceId')).toBe(beta!.id)
  expect(href.searchParams.get('conversationId')).toBe(beta!.conversationId)
  await match.click()
  await expectMarker(app, beta!, alfa!)
})
