import { test } from '../fixtures/installed'
import { freshConversation, openConversation } from '../lib/user-journeys'
import { crashAndRecover, durableDraft, restoredDraft, robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T194 @P2 — Crash restaurează ultima revizie confirmată a draftului', async ({ app }) => {
  const workspace = await freshConversation(app, 'claude-code', 'T194')
  await openConversation(app, workspace)
  await durableDraft(app, workspace, 'T194 vechi')
  const body = 'T194 ultima revizie\nșțâîă 🧪\nNu trimite automat.'
  await durableDraft(app, workspace, body)
  await crashAndRecover(app)
  await restoredDraft(app, workspace, body)
})
