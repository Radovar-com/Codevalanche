import { test, expect } from '../fixtures/installed'
import { previewPrerequisites, startServer, projectTab, openProject, expectLive, stopServer } from './areas/f'

previewPrerequisites()
test('T152 @P2 — Închiderea tabului proiectului păstrează Preview-ul până la Stop', async ({ app }) => {
  test.setTimeout(240_000)
  const server = await startServer(app, 'codex', 'T152')
  await projectTab(app, server.workspace).locator('..').getByTestId('project-tab-close').click()
  await expect(projectTab(app, server.workspace)).toHaveCount(0)
  await expectLive(app, server, false)
  await openProject(app, server.workspace)
  await expectLive(app, server)
  await stopServer(app, server)
})
