import assert from "node:assert/strict"
import test from "node:test"
import { composerFixture, readyFile } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatFollowUpQueueActions, createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import type { StudioAction, StudioChatPendingAttachment, StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"

for (const isRunning of [true, false]) {
  test(`a waiting handover excludes files already admitted by its predecessor (running: ${isRunning})`, async () => {
    const composer = composerFixture()
    const firstFile = readyFile("first")
    const secondFile = readyFile("second")
    const newerFile = readyFile("newer")
    let chat = { ...composer.chat, isRunningAgent: isRunning, agentPrompt: "FIRST",
      pendingChatAttachments: [firstFile], composerReferences: ["@first"] }
    const firstAnswer = Promise.withResolvers<boolean>()
    const enqueued: StudioChatPromptDraft[] = []
    const dispatch = (action: StudioAction) => {
      if (action.type === "chat/setPrompt") chat = { ...chat, agentPrompt: action.prompt }
      if (action.type === "chat/setComposerReferences") chat = { ...chat, composerReferences: action.references }
      if (action.type === "chat/removePendingAttachments") chat = { ...chat,
        pendingChatAttachments: chat.pendingChatAttachments.filter((file: StudioChatPendingAttachment) => !action.localIds.includes(file.localId)) }
    }
    composer.input.dispatch = dispatch
    composer.input.queueAuthority.enqueue = async (draft: StudioChatPromptDraft) => {
      enqueued.push(structuredClone(draft))
      return draft.body === "FIRST" ? await firstAnswer.promise : true
    }
    const firstController = composer.render({ ...composer.input, chat })
    const fixture = createAgentChatSubmitFixture({ followUp: {
      getConversationChatState: () => chat, agentChatRunActivity: { isRunning },
      dispatchChatActionForConversation: (_key, action) => dispatch(action),
      handleQueueAgentPrompt: firstController.handleQueueAgentPrompt,
    } })
    const first = fixture.followUpActions.queueFollowUpPrompt("run_live", "FIRST", null, undefined)
    chat = { ...chat, agentPrompt: "SECOND", pendingChatAttachments: [firstFile, secondFile], composerReferences: ["@second"] }
    // Each committed render has its own input object, as the real hook does.
    const secondController = composer.render({ ...composer.input, chat })
    const secondActions = createAgentChatFollowUpQueueActions({ ...fixture.followUpPorts,
      handleQueueAgentPrompt: secondController.handleQueueAgentPrompt })
    const second = secondActions.queueFollowUpPrompt("queue_not_empty", "SECOND", null, undefined)
    assert.equal(enqueued.length, 1, "the second handover waits for the first result")
    chat = { ...chat, agentPrompt: "THIRD", pendingChatAttachments: [...chat.pendingChatAttachments, newerFile], composerReferences: ["@newer"] }
    composer.render({ ...composer.input, chat })
    firstAnswer.resolve(true)
    assert.deepEqual(await Promise.all([first, second]), ["accepted", "accepted"])
    assert.deepEqual(enqueued.map(draft => ({ body: draft.body, files: draft.attachments.map(file => file.localId), references: draft.references })), [
      { body: "FIRST", files: ["first"], references: ["@first"] },
      { body: "SECOND", files: ["second"], references: ["@second"] },
    ])
    assert.equal(chat.agentPrompt, "THIRD")
    assert.deepEqual(chat.pendingChatAttachments.map((file: StudioChatPendingAttachment) => file.localId), ["newer"])
    assert.deepEqual(chat.composerReferences, ["@newer"])
  })
}
