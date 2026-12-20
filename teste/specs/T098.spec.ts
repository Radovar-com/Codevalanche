import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { projectTab, openProject, expectMarker } from './areas/c'

test('T098 @P2 — Lista taburilor caută Beta și Enter selectează numai acel workspace', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await openProject(app, alfa!)
  await openProject(app, beta!)
  await projectTab(app, alfa!).click()
  await app.page.getByTestId('project-tab-open-list').click()
  const list = app.page.getByTestId('project-tab-list')
  await list.getByTestId('project-tab-list-search').fill('Beta')
  await expect(list.getByTestId('project-tab-list-row')).toHaveCount(1)
  await expect(list.getByTestId('project-tab-list-row')).toContainText(beta!.name)
  await expect(list.getByTestId('project-tab-list-row').filter({ hasText: alfa!.name })).toHaveCount(0)
  await list.getByTestId('project-tab-list-search').press('Enter')
  await expect(list).not.toBeVisible()
  await expectMarker(app, beta!, alfa!)
})
