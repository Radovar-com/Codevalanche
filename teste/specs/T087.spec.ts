import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'

test('T087 @P2 — Tasks redeschide taskul nefolosit fără conversații duplicate', async ({ app }) => {
  const baseline = await seedBaseline(app)
  await app.page.getByTestId('project-tab-home').click()
  await app.page.getByTestId('sidebar-board-conversations').click()
  await app.page.getByTestId('board-conversations').getByTestId('board-new').click()
  await expect(app.page.getByTestId('sidebar-individual-tasks')).toBeVisible()
  await expect.poll(async () => {
    const selected = app.page.getByTestId('sidebar-individual-tasks').locator('[data-codevalanche-sidebar-row][data-selected]')
    if (await selected.count() !== 1) return false
    return new URL(app.page.url()).searchParams.get('conversationId') === await selected.getAttribute('data-codevalanche-sidebar-row')
  }).toBe(true)
  const location = new URL(app.page.url())
  const workspaceId = location.searchParams.get('workspaceId')
  const conversationId = location.searchParams.get('conversationId')
  expect(workspaceId).toBeTruthy()
  expect(conversationId).toBeTruthy()
  expect(baseline.projects.map(project => project.id)).not.toContain(workspaceId)
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspaceId!)}/conversations`
  const before = (await api(app, route)).conversations
  const matches = before.filter((row: { id: string }) => row.id === conversationId)
  expect(matches).toHaveLength(1)
  expect(matches[0].workspaceId).toBe(workspaceId)
  expect(matches[0].projectlessTaskBinding.workspaceId).toBe(workspaceId)
  await app.page.getByTestId('project-tab-home').click()
  await app.page.getByTestId('sidebar-board-conversations').click()
  await app.page.getByTestId('board-conversations').getByTestId('board-new').click()
  await expect.poll(() => new URL(app.page.url()).searchParams.get('conversationId')).toBe(conversationId)
  expect((await api(app, route)).conversations.map((row: { id: string }) => row.id).sort()).toEqual(before.map((row: { id: string }) => row.id).sort())
  await app.restart()
  const tasks = app.page.getByTestId('sidebar-individual-tasks')
  await expect(tasks.locator(`[data-codevalanche-sidebar-row=${JSON.stringify(conversationId)}][data-selected]`)).toHaveCount(1)
  expect((await api(app, route)).conversations.filter((row: { id: string }) => row.id === conversationId)).toHaveLength(1)
})
