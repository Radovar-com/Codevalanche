import { test, expect } from '../fixtures/installed'
import { previewPrerequisites, startServer, expectLive, stopServer, expectStopped, captureTree, expectTreeGone, openProject } from './areas/f'

previewPrerequisites()
test('T145 @P2 — Oprirea Preview Alfa păstrează serverul și markerul Beta', async ({ app }) => {
  test.setTimeout(420_000)
  const alfa = await startServer(app, 'codex', 'T145')
  const beta = await startServer(app, 'claude-code', 'T145')
  expect(alfa.workspace.id).not.toBe(beta.workspace.id)
  expect(alfa.identity.pid).not.toBe(beta.identity.pid)
  expect(alfa.identity.port).not.toBe(beta.identity.port)
  const tree = await captureTree(alfa)
  await expectLive(app, alfa, false)
  await expectLive(app, beta)
  await stopServer(app, alfa)
  await expectStopped(app, alfa)
  await expectTreeGone(tree)
  await expectLive(app, beta)
  await openProject(app, alfa.workspace)
  await expectStopped(app, alfa)
  await expectLive(app, beta, false)
  await stopServer(app, beta)
})
