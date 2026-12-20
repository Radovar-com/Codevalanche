import { test, expect } from '../fixtures/installed'
import { expectFile, readRun, writeTask } from '../lib/user-journeys'
import { captureRestorationProof, expectRestoredConversation } from '../lib/restored-conversation'
import { crashAndRecover, robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T190 @P2 — Crash după tura Claude nu rescrie tura încheiată ca întreruptă', async ({ app }) => {
  test.setTimeout(240_000)
  const saved = await writeTask(app, 'claude-code', 'T190', 'h-claude-crash.txt')
  const proof = await captureRestorationProof(app, saved)
  await crashAndRecover(app)
  await expectRestoredConversation(app, proof)
  const run = await readRun(app, saved.runId)
  expect(run.state?.status).toBe('finished')
  expect(run.state?.workspace?.conversationId).toBe(saved.workspace.conversationId)
  await expectFile(app, saved.workspace, 'h-claude-crash.txt', saved.content)
})
