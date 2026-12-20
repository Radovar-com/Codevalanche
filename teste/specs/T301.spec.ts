import { test, expect } from '../fixtures/installed'
import { previewPrerequisites, expectLive, previewRoute, expectStopped, captureTree, expectTreeGone } from './areas/f'
import { startRegressionServer } from './areas/i'

previewPrerequisites()
test('T301 @P2 — Stop răspunde după afișarea Vite și închide procesul și proxy-ul', async ({ app }) => {
  test.setTimeout(180_000)
  const server = await startRegressionServer(app, 'codex', 'T301')
  await expectLive(app, server)
  const tree = await captureTree(server)
  const stopped = await app.page.evaluate(async route => {
    const response = await fetch(route, { method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }), signal: AbortSignal.timeout(5000) })
    return { status: response.status, data: await response.json() }
  }, previewRoute(server.workspace))
  expect(stopped.status).toBe(200)
  expect(stopped.data.ok).toBe(true)
  expect(stopped.data.session.workspaceId).toBe(server.workspace.id)
  expect(stopped.data.session.status).toBe('stopped')
  await expectStopped(app, server)
  await expectTreeGone(tree)
})
