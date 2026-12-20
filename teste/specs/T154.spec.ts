import { test, expect } from '../fixtures/installed'
import { api } from '../lib/user-journeys'
import { managedServerIdentity } from '../lib/managed-server-identity'
import { previewPrerequisites, startServer, runMessage, captureTree, expectTreeGone, expectStopped, stopServer, previewRoute, expectLive, unchangedFiles } from './areas/f'

previewPrerequisites()
test('T154 @P2 — După Stop, agentul creează o lansare nouă a aceluiași proiect', async ({ app }) => {
  test.setTimeout(390_000)
  const server = await startServer(app, 'codex', 'T154')
  const tree = await captureTree(server)
  await stopServer(app, server)
  await expectStopped(app, server)
  await expectTreeGone(tree)
  await runMessage(app, server, 'codex', 'Start this existing project again through the managed Preview workflow. Let its manager allocate ports. Do not install, edit or start an unmanaged server. Leave it running after your completed turn.')
  const next = managedServerIdentity((await api(app, previewRoute(server.workspace))).session, server.workspace.id)
  expect(next.launchId).not.toBe(server.identity.launchId)
  expect(next.startedAt).not.toBe(server.identity.startedAt)
  // OS PID and released port may be reused; launchId and startedAt must change.
  const restarted = { ...server, identity: next }
  await expectLive(app, restarted)
  await unchangedFiles(app, restarted)
  await stopServer(app, restarted)
})
