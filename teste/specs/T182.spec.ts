import { test, expect } from '../fixtures/installed'
import { expectFile, seedBaseline } from '../lib/user-journeys'
import { prepareProjectTabs, switchProjectTab } from './helpers/project-switch'
import { robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T182 @P2 — Schimbările rapide de proiect se încheie în Beta cu fișierul Beta', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await prepareProjectTabs(app.page, [alfa!, beta!])
  for (const target of [alfa!, beta!, alfa!, beta!, alfa!, beta!, alfa!, beta!]) {
    await app.page.getByTestId('project-tab').filter({ has: app.page.getByText(target.name, { exact: true }) }).click()
  }
  await switchProjectTab(app.page, beta!, alfa!)
  await expectFile(app, beta!, beta!.markerPath, 'PLAYLIST_BETA\n')
  await expectFile(app, alfa!, alfa!.markerPath, 'PLAYLIST_ALFA\n')
  await expect(app.page.getByTestId('project-tab').filter({ has: app.page.getByText(beta!.name, { exact: true }) })).toHaveCount(1)
})
