import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'
import { createProjectThroughUI } from '../lib/user-journeys'

test('T082 @P2 — Proiectul numit din New rămâne unic și se restaurează după restart', async ({ app }) => {
  const name = await createProjectThroughUI(app, 'T082')
  const matches = (await api(app, '/api/codevalanche/workspaces')).workspaces.filter((row: { name: string }) => row.name === name)
  expect(matches).toHaveLength(1)
  const workspace = matches[0]
  const conversationId = new URL(app.page.url()).searchParams.get('conversationId')
  expect(conversationId).toBeTruthy()
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}`
  const conversations = (await api(app, `${route}/conversations`)).conversations
  expect(conversations.filter((row: { id: string; workspaceId: string }) => row.id === conversationId && row.workspaceId === workspace.id)).toHaveLength(1)
  await api(app, `${route}/files`, 'PUT', { path: 't082.txt', content: 'PLAYLIST_T082\n', expectedPreviousContentSha256: 'absent' })
  const target = { id: workspace.id, name, key: 't082', markerPath: 't082.txt' }
  await expectMarker(app, target)
  await expect.poll(async () => {
    const raw = (await api(app, '/api/codevalanche/studio-ui-state')).studioUiState.rendererPreferences['codevalanche-studio:project-tabs:v1']
    return JSON.parse(raw ?? '{"tabs":[]}').tabs.find((row: { workspaceId: string }) => row.workspaceId === workspace.id)?.conversationId
  }).toBe(conversationId)
  await app.restart()
  // Observe restoration before any navigation can repair an incorrect selection.
  await expect(app.page.getByTestId('sidebar-project-focus')).toHaveAttribute('data-workspace-id', workspace.id, { timeout: 30_000 })
  await expectMarker(app, target)
  const restoredTabs = (await api(app, '/api/codevalanche/studio-ui-state')).studioUiState.rendererPreferences['codevalanche-studio:project-tabs:v1']
  expect(JSON.parse(restoredTabs).tabs.find((row: { workspaceId: string }) => row.workspaceId === workspace.id)?.conversationId).toBe(conversationId)
  expect((await api(app, '/api/codevalanche/workspaces')).workspaces.filter((row: { name: string }) => row.name === name)).toHaveLength(1)
  expect((await api(app, `${route}/conversations`)).conversations.filter((row: { id: string }) => row.id === conversationId)).toHaveLength(1)
})
