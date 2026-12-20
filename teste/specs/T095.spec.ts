import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { projectTab, openProject, expectMarker } from './areas/c'

test('T095 @P2 — Deschiderea repetată din Home nu dublează tabul proiectului', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  await openProject(app, beta!)
  await openProject(app, alfa!)
  await openProject(app, alfa!)
  await expect(projectTab(app, alfa!)).toHaveCount(1)
  await expect(projectTab(app, beta!)).toHaveCount(1)
  await expectMarker(app, alfa!, beta!)
  await expect.poll(async () => {
    const raw = (await api(app, '/api/codevalanche/studio-ui-state')).studioUiState.rendererPreferences['codevalanche-studio:project-tabs:v1']
    return JSON.parse(raw ?? '{"tabs":[]}').tabs.filter((row: { workspaceId: string }) => [alfa!.id, beta!.id].includes(row.workspaceId)).map((row: { workspaceId: string }) => row.workspaceId)
  }).toEqual([alfa!.id, beta!.id])
})
