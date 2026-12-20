import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'
import { previewPrerequisites, startServer, previewRoute, expectLive, openProject, ids, stopServer } from './areas/f'

previewPrerequisites()
test('T146 @P2 — Schimbarea la un proiect fără server nu preia Preview-ul celuilalt', async ({ app }) => {
  test.setTimeout(240_000)
  const server = await startServer(app, 'codex', 'T146')
  const beta = (await seedBaseline(app)).projects.find(row => row.key === 'beta')!
  await openProject(app, beta)
  expect((await api(app, previewRoute(beta))).session.status).toBe('idle')
  const toggle = app.page.getByTestId('codevalanche-pane-bar-browser')
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
  await expect(app.page.getByTestId(ids.previewFrame)).not.toBeVisible()
  await expect(app.page.getByTestId('codevalanche-browser-home-preview-row')).toHaveCount(0)
  await expectLive(app, server, false)
  await openProject(app, server.workspace)
  await expectLive(app, server)
  await stopServer(app, server)
})
