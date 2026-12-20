import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { openProject, expectMarker } from './areas/c'

test('T088 @P2 — New din proiect păstrează workspace-ul și nu salvează un draft gol', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(alfa!.id)}/conversations`
  const before = (await api(app, route)).conversations.map((row: { id: string }) => row.id).sort()
  await app.page.getByTestId('project-tab-home').click()
  await app.page.getByTestId('sidebar-new-task').click()
  await expect.poll(() => new URL(app.page.url()).searchParams.get('workspaceId')).toBe(alfa!.id)
  await expect.poll(() => new URL(app.page.url()).searchParams.get('conversationId')).toBe('draft-new')
  await expect(app.page.getByTestId('codevalanche-composer-editor-row').locator('textarea')).toHaveValue('')
  expect((await api(app, route)).conversations.map((row: { id: string }) => row.id).sort()).toEqual(before)
  await expectMarker(app, alfa!, beta!)
})
