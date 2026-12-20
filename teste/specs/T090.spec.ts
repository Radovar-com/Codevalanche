import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { projectTab, openProject, expectMarker } from './areas/c'

test('T090 @P2 — Automations schimbă ledgerul afișat fără a schimba proiectul curent', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  await expectMarker(app, alfa!, beta!)
  const alfaRoute = `/api/codevalanche-desktop/automations?${new URLSearchParams({ workspaceRoot: alfa!.rootDir })}`
  const betaRoute = `/api/codevalanche-desktop/automations?${new URLSearchParams({ workspaceRoot: beta!.rootDir })}`
  const beforeAlfa = await api(app, alfaRoute)
  const beforeBeta = await api(app, betaRoute)
  expect(beforeAlfa.items).toEqual([])
  expect(beforeBeta.items).toEqual([])
  await app.page.getByTestId('project-tab-home').click()
  await app.page.getByTestId('sidebar-board-automations').click()
  const board = app.page.getByTestId('board-automations')
  // Scope currently has an accessible label but no stable test ID.
  const scope = board.getByRole('combobox', { name: /^(Runs in|Rulează în)$/u })
  await expect(scope).toContainText(alfa!.name)
  const response = app.page.waitForResponse(answer => {
    const url = new URL(answer.url())
    return answer.request().method() === 'GET' && url.pathname === '/api/codevalanche-desktop/automations' && url.searchParams.get('workspaceRoot') === beta!.rootDir
  })
  await scope.click()
  await app.page.getByRole('option').filter({ hasText: beta!.name }).click()
  const loaded = await response
  expect(loaded.ok()).toBe(true)
  const payload = await loaded.json()
  expect(payload.ok).toBe(true)
  expect(payload.items).toEqual(beforeBeta.items)
  await expect(scope).toContainText(beta!.name)
  expect(new URL(app.page.url()).searchParams.get('workspaceId')).toBe(alfa!.id)
  await expect(board.getByTestId('automation-toggle-runs')).toHaveCount(0)
  expect((await api(app, alfaRoute)).items).toEqual(beforeAlfa.items)
  await app.page.getByTestId('project-tab-home').click()
  await projectTab(app, alfa!).click()
  await expectMarker(app, alfa!, beta!)
})
