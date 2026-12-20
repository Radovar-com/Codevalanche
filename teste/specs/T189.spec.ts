import { test } from '../fixtures/installed'
import { expectFile, seedBaseline } from '../lib/user-journeys'
import { prepareProjectTabs, switchProjectTab } from './helpers/project-switch'
import { crashAndRecover, createFile, robustnessPrerequisites, selectedProject } from './areas/h'

robustnessPrerequisites()

test('T189 @P2 — Crash cu Beta selectat nu amestecă fișiere cu același nume din Alfa', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  await createFile(app, alfa!, 'same-name.txt', 'T189_ALFA_ONLY\n')
  await createFile(app, beta!, 'same-name.txt', 'T189_BETA_ONLY\n')
  await prepareProjectTabs(app.page, [alfa!, beta!])
  await switchProjectTab(app.page, beta!, alfa!)
  await crashAndRecover(app)
  await selectedProject(app, beta!)
  await expectFile(app, beta!, 'same-name.txt', 'T189_BETA_ONLY\n')
  await expectFile(app, alfa!, 'same-name.txt', 'T189_ALFA_ONLY\n')
  await switchProjectTab(app.page, alfa!, beta!)
  await switchProjectTab(app.page, beta!, alfa!)
})
