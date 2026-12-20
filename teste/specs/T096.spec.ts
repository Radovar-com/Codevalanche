import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { projectTab, openProject, expectMarker } from './areas/c'

test('T096 @P2 — Închiderea tabului inactiv păstrează proiectul Beta și fișierele lui', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  await openProject(app, beta!)
  await expectMarker(app, beta!, alfa!)
  const closingTab = projectTab(app, alfa!).locator('..')
  await closingTab.hover()
  await closingTab.getByTestId('project-tab-close').click()
  await expect(projectTab(app, alfa!)).toHaveCount(0)
  await expectMarker(app, beta!, alfa!)
  const list = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(alfa!.id)}/conversations`)
  expect(list.conversations.filter((row: { id: string }) => row.id === alfa!.conversationId)).toHaveLength(1)
  expect((await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(alfa!.id)}/files?${new URLSearchParams({ path: alfa!.markerPath })}`)).content).toBe('PLAYLIST_ALFA\n')
})
