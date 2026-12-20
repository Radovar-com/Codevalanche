import { test, expect } from '../fixtures/installed'
import { previewPrerequisites, startServer, runMessage, expectLive, captureTree, processes, localServer, stopServer } from './areas/f'

previewPrerequisites()
test('T142 @P2 — O nouă cerere de pornire reutilizează serverul gestionat existent', async ({ app }) => {
  test.setTimeout(360_000)
  const server = await startServer(app, 'claude-code', 'T142')
  const tree = await captureTree(server)
  const inventory = await localServer(app, server)
  await runMessage(app, server, 'claude-code', 'Start the existing project Preview again through its managed workflow. Reuse the already-running managed Preview. Do not stop, restart, edit, install or create a second server. Confirm it is ready.')
  await expectLive(app, server)
  expect((await localServer(app, server)).ports).toEqual(inventory.ports)
  const current = await processes()
  const parent = tree.find(row => row.pid === server.identity.pid)!
  expect(current.find(row => row.pid === parent.pid)?.createdAt).toBe(parent.createdAt)
  const root = server.workspace.rootDir.replaceAll('\\', '/').toLowerCase()
  const viteProcesses = current.filter(row => row.command.replaceAll('\\', '/').toLowerCase().includes(root) && /vite[\\/]bin[\\/]vite\.js/iu.test(row.command))
  expect(viteProcesses.map(row => ({ pid: row.pid, createdAt: row.createdAt }))).toEqual([{ pid: parent.pid, createdAt: parent.createdAt }])
  await stopServer(app, server)
})
