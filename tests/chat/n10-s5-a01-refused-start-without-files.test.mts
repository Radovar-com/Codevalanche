// n10 S5-A01 (sol-5, REVIZIE-A-S5-P2): a start sent WITHOUT files and refused because the
// conversation was busy joins the durable queue with exactly the files it was sent with: none.
// Before, its empty list was dropped on the way, so the door took the box's files of the moment
// it was refused: a file the person had added since for the NEXT message left with it, or a file
// still uploading held it back. Real controller, real follow-up actions, real door.
import assert from "node:assert/strict"
import test from "node:test"
import { composerFixture, readyFile } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { buildAgentChatRefusedStartSend, queueAgentChatRefusedStart, releaseAgentChatLostFollowUpDoor } from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"
import type { StudioAction, StudioChatPendingAttachment, StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"

for (const status of ["ready", "uploading"] as const) {
  test(`n10_s5_a01 a refused start sent without files reaches the queue with none; a file added since stays in the box (${status})`, async () => {
    const composer = composerFixture()
    // A was sent with no files and is still the view's running prompt; then B went into the box for the next message.
    const fileB = readyFile("B", status === "uploading" ? { id: null, status: "uploading" } : {})
    let chat = { ...composer.chat, isRunningAgent: true, agentPrompt: "A", pendingChatAttachments: [fileB] as StudioChatPendingAttachment[],
      pendingPrompt: { body: "A", attachments: [] } }
    const enqueued: StudioChatPromptDraft[] = []
    const dispatch = (action: StudioAction) => {
      if (action.type === "chat/setPrompt") chat = { ...chat, agentPrompt: action.prompt }
      if (action.type === "chat/setComposerReferences") chat = { ...chat, composerReferences: action.references }
      if (action.type === "chat/removePendingAttachments") chat = { ...chat,
        pendingChatAttachments: chat.pendingChatAttachments.filter((file: StudioChatPendingAttachment) => !action.localIds.includes(file.localId)) }
    }
    composer.input.dispatch = dispatch
    composer.input.queueAuthority.enqueue = async (draft: StudioChatPromptDraft) => { enqueued.push(structuredClone(draft)); return true }
    const controller = composer.render({ ...composer.input, chat })
    const fixture = createAgentChatSubmitFixture({ followUp: {
      getConversationChatState: () => chat, agentChatRunActivity: { isRunning: true },
      dispatchChatActionForConversation: (_key, action) => dispatch(action),
      handleQueueAgentPrompt: controller.handleQueueAgentPrompt,
    } })
    const key = fixture.followUpPorts.activeConversationKey
    try {
      const send = buildAgentChatRefusedStartSend({ body: "A", createdAt: "2026-11-14T23:00:00.000Z", executionContext: undefined, nativePermission: undefined, attachments: [] })
      assert.equal(queueAgentChatRefusedStart(key, send), true, "the real door takes it")
      const handOver = fixture.followUpPorts.queueHandOverChainRef.current.get(key)
      assert.ok(handOver, "the refused message entered the handover chain")
      await handOver
      assert.deepEqual(enqueued.map(draft => ({ body: draft.body, files: draft.attachments.map(file => file.localId) })), [{ body: "A", files: [] }],
        "A is queued, with the files it was sent with: none")
      assert.deepEqual(composer.errors.filter(error => error !== null), [], "nothing held A back (null only clears the line)")
      assert.deepEqual(chat.pendingChatAttachments.map((file: StudioChatPendingAttachment) => file.localId), ["B"], "B stays in the box for the next message")
    } finally {
      releaseAgentChatLostFollowUpDoor(key)
    }
  })
}
