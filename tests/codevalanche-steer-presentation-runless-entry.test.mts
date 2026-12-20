import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
import type { StudioAction, StudioChatLocalEntry } from "../app/studio/_state/studioReducer.ts"

registerRepositoryImportResolution()
const { createAgentChatSteerPresentation } = await import("../app/studio/_components/containers/agentChatSteerPresentation.ts")
const { projectCodevalancheStudioConversationTurns } = await import("../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")

/**
 * A steered message sent from the box while the run's prompt was already read
 * back from the server (`message:desktop-run-user:<run>`, relatedId <run>).
 * The "sending" entry used to carry the run id, so the projection joined it to
 * the prompt by `run:<run>:user`: the steer vanished and its read-status line
 * was drawn on the prompt. Driven through the REAL presentation and projection.
 */

const RUN = "run_7_c0ff"
const KEY = "workspace_1:conversation_1"

test("a steer sent from the box stands as its own turn next to the server's prompt", () => {
  const added: StudioChatLocalEntry[] = []
  const presentation = createAgentChatSteerPresentation({
    conversationKey: KEY, conversationId: "conversation_1", modelId: "codex:gpt-6-luna",
    chatInputRef: { current: null },
    getConversationChatState: () => ({ agentPrompt: "", localEntries: added }),
    dispatchChatActionForConversation: (_key: string, action: StudioAction) => {
      if (action.type === "chat/addLocalEntries") added.push(...(action.entries as StudioChatLocalEntry[]))
    },
    patchStoredComposerDraft: () => {},
    setReceipts: () => {},
  })
  presentation.project({ runId: RUN, message: "the browser stopped", messageId: "m1" }, "sending")
  assert.equal(added.length, 1)
  const steer = added[0]!
  assert.equal(steer.id, `desktop-run-steer:${RUN}:m1`)
  assert.ok(!steer.runId, "the steer entry is runless, like the steer route's row and the outbox's acceptance")

  const prompt: StudioChatLocalEntry = {
    id: "desktop-user-d1", role: "user", title: "You", body: "Read the project.", createdAt: "2026-10-29T09:00:00.000Z",
    modelId: "codex:gpt-6-luna", runId: RUN,
  }
  const live: StudioChatLocalEntry = {
    id: "desktop-assistant-d1", role: "assistant", title: "Codex", body: "Reading.", createdAt: "2026-10-29T09:00:01.000Z",
    modelId: "codex:gpt-6-luna", runId: RUN, status: "responding",
  }
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [{
      id: `message:desktop-run-user:${RUN}`, kind: "user", title: "Prompt", body: "Read the project.",
      createdAt: "2026-10-29T09:00:00.000Z", relatedId: RUN, status: "neutral",
    }],
    localEntries: [prompt, live, { ...steer, createdAt: "2026-10-29T09:05:00.000Z" }],
  })
  // Maintainer, 5 Dec 2026: the live run's stretch after the message stays open under it (empty until the run writes), for its later steps.
  assert.deepEqual(turns.map((turn) => turn.body), ["Read the project.", "Reading.", "the browser stopped", ""])
  assert.notEqual(turns[0]!.localEntryId, steer.id, "the prompt bubble does not take the steer's id (and with it the steer's receipt)")
  assert.equal(turns[2]!.localEntryId, steer.id)

  const capturedAt = "2026-10-29T09:05:03.000Z"
  presentation.project({ runId: RUN, message: "the browser stopped", messageId: "m2" }, "sending", undefined, undefined, capturedAt)
  assert.equal(added[1]?.createdAt, capturedAt, "the second spoken steer keeps its own capture time, even when the words repeat")
})
