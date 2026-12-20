import assert from "node:assert/strict"
import test from "node:test"

import { clearAgentChatSubmittedComposerDraft } from "../../app/studio/_components/containers/agentChatSubmittedDraftRestore.ts"

// Product Skills selection was retired in b562892d0, so the submitted-draft
// owner no longer has a per-turn skill selection to clear. What remains live
// is the composer-content ownership below.
for (const scenario of [
  { name: "queued acceptance", originatesFromQueueDrain: true, currentBody: "QA-DRAFT-20260913", isContentCurrent: true },
  { name: "a newer direct-submit draft", originatesFromQueueDrain: false, currentBody: "QA-DRAFT-20260913", isContentCurrent: true },
  { name: "a same-text edit after submission", originatesFromQueueDrain: false, currentBody: "submitted", isContentCurrent: false },
]) {
  test(`${scenario.name} preserves unsent composer content and its context`, () => {
    let body = scenario.currentBody
    const cleared = clearAgentChatSubmittedComposerDraft({
      ...scenario,
      submittedBody: "submitted",
      runContext: { conversationId: "conversation-a", conversationKey: "workspace:conversation-a" },
      activeConversationKey: "workspace:conversation-a",
      renderedConversationId: "conversation-a",
      clearActiveInput: () => { body = "" },
      patchActiveComposerDraft: patch => { body = patch.body },
      patchStoredComposerDraft: (_conversation, patch) => { body = patch.body },
    })
    assert.equal(body, scenario.currentBody)
    assert.equal(cleared, false)
  })
}
