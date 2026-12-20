import { test, expect } from '../fixtures/installed'
import { api } from '../lib/user-journeys'
import { previewPrerequisites, startServer, captureTree, expectTreeGone, expectPortClosed, localServer, previewRoute, ids } from './areas/f'

previewPrerequisites()
test('T151 @P2 — Close închide Preview-ul deținut și nu restaurează un server orfan', async ({ app }) => {
  test.setTimeout(300_000)
  const server = await startServer(app, 'claude-code', 'T151')
  const tree = await captureTree(server)
  const internal = await localServer(app, server)
  await app.page.getByTestId(ids.windowButton('close')).filter({ visible: true }).click({ noWaitAfter: true })
  await app.waitForExit(30_000)
  expect(app.isRunning()).toBe(false)
  await expectTreeGone(tree)
  await expectPortClosed(server.identity.url)
  for (const port of internal.ports) await expectPortClosed(`http://127.0.0.1:${port}`)
  await app.restart()
  const restored = (await api(app, previewRoute(server.workspace))).session
  expect(restored.workspaceId).toBe(server.workspace.id)
  expect(['idle', 'stopped']).toContain(restored.status)
  expect(restored.pid).toBeNull()
  expect(restored.url).toBeNull()
})
