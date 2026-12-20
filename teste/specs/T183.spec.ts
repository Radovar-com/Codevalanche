import { test } from '../fixtures/installed'
import { expectFile, seedBaseline } from '../lib/user-journeys'
import { prepareProjectTabs, switchProjectTab } from './helpers/project-switch'
import { robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T183 @P2 — Tranzițiile rapide Home și proiect nu readuc sursa proiectului anterior', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await prepareProjectTabs(app.page, [alfa!, beta!])
  for (const target of [beta!, alfa!, beta!, alfa!]) {
    await app.page.getByTestId('project-tab-home').click()
    await app.page.getByTestId('project-tab').filter({ has: app.page.getByText(target.name, { exact: true }) }).click()
  }
  await switchProjectTab(app.page, alfa!, beta!)
  await expectFile(app, alfa!, alfa!.markerPath, 'PLAYLIST_ALFA\n')
})
