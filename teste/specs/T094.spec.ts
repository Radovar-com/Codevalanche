import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { expectMarker } from './areas/c'

test('T094 @P2 — Ordinea Favorites schimbată cu Alt săgeată persistă după restart', async ({ app }) => {
  const projects = (await seedBaseline(app)).projects
  await app.page.getByTestId('project-tab-home').click()
  for (const project of projects) {
    const card = app.page.getByTestId('board-projects').locator('.cv-board-project-card').filter({ has: app.page.getByRole('button', { name: project.name, exact: true }) })
    await card.getByTestId('board-project-favorite').click()
    await expect(card.getByTestId('board-project-favorite')).toHaveAttribute('aria-pressed', 'true')
  }
  const rows = app.page.getByTestId('sidebar-favorites').getByTestId('sidebar-project')
  await expect(rows).toHaveCount(2)
  const before = await rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-workspace-id')))
  expect(new Set(before).size).toBe(2)
  expect(before).toEqual(expect.arrayContaining(projects.map(project => project.id)))
  const target = projects.find(project => project.id === before[1])!
  const expected = [before[1], before[0]]
  // This is the shortcut declared on the real row. Static inspection suggests
  // Favorites may ignore the saved projectOrder; keep the behavioral assertion.
  await rows.nth(1).getByTestId('sidebar-project-open').press('Alt+ArrowUp')
  await expect.poll(() => rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-workspace-id')))).toEqual(expected)
  await expect.poll(async () => {
    const state = (await api(app, '/api/codevalanche/studio-ui-state')).studioUiState
    return JSON.parse(state.sidebarOrganizerState).projectOrder.ids
  }).toEqual(expected)
  await app.restart()
  await app.page.getByTestId('project-tab-home').click()
  const restored = app.page.getByTestId('sidebar-favorites').getByTestId('sidebar-project')
  await expect.poll(() => restored.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-workspace-id')))).toEqual(expected)
  await restored.filter({ hasText: target.name }).getByTestId('sidebar-project-open').click()
  await expectMarker(app, target, projects.find(project => project.id !== target.id))
})
