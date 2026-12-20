import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { projectTab, openProject, expectMarker } from './areas/c'

test('T099 @P2 — Restart restaurează taburile în ordine și selecția Beta fără click de reparare', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  await openProject(app, beta!)
  await expectMarker(app, beta!, alfa!)
  await expect.poll(async () => {
    const raw = (await api(app, '/api/codevalanche/studio-ui-state')).studioUiState.rendererPreferences['codevalanche-studio:project-tabs:v1']
    return JSON.parse(raw ?? '{"tabs":[]}').tabs.filter((row: { workspaceId: string }) => [alfa!.id, beta!.id].includes(row.workspaceId)).map((row: { workspaceId: string; conversationId: string }) => [row.workspaceId, row.conversationId])
  }).toEqual([[alfa!.id, alfa!.conversationId], [beta!.id, beta!.conversationId]])
  await app.restart()
  await expect(app.page.getByTestId('sidebar-project-focus')).toHaveAttribute('data-workspace-id', beta!.id, { timeout: 30_000 })
  await expect(projectTab(app, beta!)).toHaveAttribute('aria-selected', 'true')
  const baselineTabs = app.page.getByTestId('project-tab').filter({ has: app.page.getByText(/^Playlist (Alfa|Beta)$/u) })
  await expect(baselineTabs).toHaveCount(2)
  await expect(baselineTabs.nth(0).getByText(alfa!.name, { exact: true })).toBeVisible()
  await expect(baselineTabs.nth(1).getByText(beta!.name, { exact: true })).toBeVisible()
  await expect(app.page.getByTestId('sidebar-project-focus').locator(`[data-codevalanche-sidebar-row=${JSON.stringify(beta!.conversationId)}][data-selected]`)).toHaveCount(1)
  await expectMarker(app, beta!, alfa!)
})
