import { test } from '../fixtures/installed'
import { freshConversation, openConversation } from '../lib/user-journeys'
import { closeAndReopen, durableDraft, restoredDraft, robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T193 @P2 — Close restaurează draftul Unicode fără a îl trimite', async ({ app }) => {
  const workspace = await freshConversation(app, 'codex', 'T193')
  await openConversation(app, workspace)
  const body = 'T193 draft netrimis șțâîă 🧪\nA doua linie rămâne exactă.'
  await durableDraft(app, workspace, body)
  await closeAndReopen(app)
  await restoredDraft(app, workspace, body)
})
