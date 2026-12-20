import { test } from '../fixtures/installed'
import { expectFile, writeTask } from '../lib/user-journeys'
import { captureRestorationProof, expectRestoredConversation } from '../lib/restored-conversation'
import { closeAndReopen, robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T185 @P2 — Close restaurează răspunsul Claude și fișierul său exact', async ({ app }) => {
  test.setTimeout(240_000)
  const saved = await writeTask(app, 'claude-code', 'T185', 'h-claude-close.txt')
  const proof = await captureRestorationProof(app, saved)
  await closeAndReopen(app)
  await expectRestoredConversation(app, proof)
  await expectFile(app, saved.workspace, 'h-claude-close.txt', saved.content)
})
