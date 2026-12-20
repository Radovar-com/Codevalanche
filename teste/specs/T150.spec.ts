import { test } from '../fixtures/installed'
import { previewPrerequisites, startServer, captureTree, stopServer, expectTreeGone, expectStopped, localServer, expectPortClosed } from './areas/f'

previewPrerequisites()
test('T150 @P2 — Stop elimină serverul Vite, descendenții observați și ambele porturi', async ({ app }) => {
  test.setTimeout(270_000)
  const server = await startServer(app, 'codex', 'T150')
  const tree = await captureTree(server)
  test.skip(tree.length < 2, 'Lipsește precondiția observată: Vite nu are descendent activ în această rulare; proba de terminare a descendenților nu este PASS.')
  const internal = await localServer(app, server)
  await stopServer(app, server)
  await expectStopped(app, server)
  await expectTreeGone(tree, true)
  for (const port of internal.ports) await expectPortClosed(`http://127.0.0.1:${port}`)
})
