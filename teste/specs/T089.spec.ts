import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { createProjectThroughUI } from '../lib/user-journeys'

test('T089 @P2 — Missions caută și redeschide coordonatorul proiectului creat', async ({ app }) => {
  const name = await createProjectThroughUI(app, 'T089')
  const workspaceId = new URL(app.page.url()).searchParams.get('workspaceId')!
  const conversationId = new URL(app.page.url()).searchParams.get('conversationId')!
  expect(workspaceId).toBeTruthy()
  expect(conversationId).toBeTruthy()
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}`
  const stored = (await api(app, `${route}/conversations`)).conversations.filter((row: { id: string }) => row.id === conversationId)
  expect(stored).toHaveLength(1)
  expect(stored[0].workspaceId).toBe(workspaceId)
  expect(stored[0].coordinatorIntent).toBeTruthy()
  await app.page.getByTestId('project-tab-home').click()
  await app.page.getByTestId('sidebar-board-missions').click()
  const board = app.page.getByTestId('board-missions')
  await board.getByTestId('board-search').fill(name)
  const group = board.getByTestId('board-mission-group').filter({ has: app.page.getByRole('heading', { name, exact: true }) })
  await expect(group).toHaveCount(1)
  await expect(group.getByTestId('board-mission')).toHaveCount(1)
  await group.getByTestId('board-mission').click()
  await expect.poll(() => new URL(app.page.url()).searchParams.get('workspaceId')).toBe(workspaceId)
  await expect.poll(() => new URL(app.page.url()).searchParams.get('conversationId')).toBe(conversationId)
  await expect(app.page.getByTestId('sidebar-project-focus')).toHaveAttribute('data-workspace-id', workspaceId)
  expect((await api(app, '/api/codevalanche/workspaces')).workspaces.filter((row: { name: string }) => row.name === name)).toHaveLength(1)
})
