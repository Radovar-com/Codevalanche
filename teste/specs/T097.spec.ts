import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { projectTab, openProject, expectMarker } from './areas/c'

test('T097 @P2 — Recently closed redeschide conversația Alfa și scoate dublura din istoric', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  await openProject(app, beta!)
  const closingTab = projectTab(app, alfa!).locator('..')
  await closingTab.hover()
  await closingTab.getByTestId('project-tab-close').click()
  await app.page.getByTestId('project-tab-open-list').click()
  const list = app.page.getByTestId('project-tab-list')
  await list.getByTestId('project-tab-list-search').fill(alfa!.name)
  await expect(list.getByTestId('project-tab-list-row')).toHaveCount(0)
  const closed = list.getByTestId('project-tab-list-closed-row').filter({ hasText: alfa!.name })
  await expect(closed).toHaveCount(1)
  await closed.click()
  await expectMarker(app, alfa!, beta!)
  await expect.poll(() => new URL(app.page.url()).searchParams.get('conversationId')).toBe(alfa!.conversationId)
  await app.page.getByTestId('project-tab-open-list').click()
  await app.page.getByTestId('project-tab-list-search').fill(alfa!.name)
  await expect(app.page.getByTestId('project-tab-list-row').filter({ hasText: alfa!.name })).toHaveCount(1)
  await expect(app.page.getByTestId('project-tab-list-closed-row').filter({ hasText: alfa!.name })).toHaveCount(0)
})
