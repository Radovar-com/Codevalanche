import { test } from '../fixtures/installed'
import { previewPrerequisites, startServer, runMessage, captureTree, expectTreeGone, expectStopped } from './areas/f'

previewPrerequisites()
test('T153 @P2 — Agentul oprește Preview și își încheie tura fără proces rămas', async ({ app }) => {
  test.setTimeout(390_000)
  const server = await startServer(app, 'claude-code', 'T153')
  const tree = await captureTree(server)
  await runMessage(app, server, 'claude-code', 'Stop this project managed Preview using the application Preview stop workflow. Do not kill unrelated processes, edit files or start any server. Confirm only after it has stopped.')
  await expectStopped(app, server)
  await expectTreeGone(tree)
  await runMessage(app, server, 'claude-code', 'Reply PREVIEW_STOPPED_T153. Do not start any server or change any files.')
  await expectStopped(app, server)
})
