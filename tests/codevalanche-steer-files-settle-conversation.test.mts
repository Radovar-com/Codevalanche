import assert from "node:assert/strict"
import test, { mock } from "node:test"

// The engine delivers neither files nor stop-and-redirect today, so the shipped
// capability is off (codevalancheHarnessRuntimeAdapterMetadata.ts). These tests keep
// the window's side of an engine that does; what ships now is in
// tests/chat/composer-send-stability-container-mounted.test.mts.
const observer = await import("../lib/ai/codevalancheHarnessRuntimeAdapterObserver.ts")
mock.module("../lib/ai/codevalancheHarnessRuntimeAdapterObserver.ts", { namedExports: {
  hasCodevalancheHarnessNativeFollowUpInputAdapter: observer.hasCodevalancheHarnessNativeFollowUpInputAdapter,
  hasCodevalancheHarnessNativeQuestionResumeAdapter: observer.hasCodevalancheHarnessNativeQuestionResumeAdapter,
  hasCodevalancheHarnessNativeParameterWriter: observer.hasCodevalancheHarnessNativeParameterWriter,
  readCodevalancheHarnessLiveInputExtras: () => ({ steerAttachments: true, steerNow: true }),
} })
const { createAgentChatSubmitFixture } = await import("./_helpers/agentChatSubmitFixture.mts")

/**
 * A steered message's files leave the composer once the agent has them. The
 * answer can come seconds later: the files must leave the composer of the
 * message's OWN conversation, and the saved draft keeps what it holds by then
 * (files added meanwhile included), never this render's stale list.
 */
const shot = (localId: string, id: string) => ({
  localId, id, batchId: "batch_fixture", fileName: `${localId}.png`, mimeType: "image/png",
  sizeBytes: 4, kind: "image" as const, previewUrl: null, status: "ready" as const, error: null,
})

function scenario() {
  const steered = shot("shot-1", "att_1")
  const later = shot("shot-2", "att_2")
  const seed = createAgentChatSubmitFixture()
  const chat = { ...seed.entryPorts.chat, agentPrompt: "Look at this", isRunningAgent: true, pendingChatAttachments: [steered] }
  const activeConversationKeyRef = { current: "ws:conv" }
  const removed: { key: string; localIds: string[] }[] = []
  const savedAttachments: string[][] = []
  const composerDraftRef = { current: { attachments: [steered] } as never as { attachments: typeof steered[] } }
  let answer!: (delivery: "delivered") => void
  const fixture = createAgentChatSubmitFixture({
    ports: {
      activeConversationKeyRef,
      dispatchChatActionForConversation: (key, action) => {
        if (action.type === "chat/removePendingAttachments") removed.push({ key, localIds: action.localIds })
      },
      patchActiveComposerDraft: (change) => {
        const patch = typeof change === "function" ? change(composerDraftRef.current as never) : change
        if (patch?.attachments) savedAttachments.push(patch.attachments.map((file) => file.localId))
      },
    },
    entry: {
      chat,
      // As AgentChatContainer passes them.
      activeConversationKeyRef,
      dispatchChatActionForConversation: (key, action) => {
        if (action.type === "chat/removePendingAttachments") removed.push({ key, localIds: action.localIds })
      },
      // The reducer's own dispatch acts on whichever conversation is open now.
      dispatch: (action) => {
        if (action.type === "chat/removePendingAttachments") removed.push({ key: activeConversationKeyRef.current, localIds: action.localIds })
      },
      chatInputRef: { current: { value: "Look at this" } as HTMLTextAreaElement },
      agentChatRunActivity: { isRunning: true },
      followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
      desktopAgentProjection: { runId: "run_live" },
      composerDraftRef: composerDraftRef as never,
      steerRunningAgent: () => new Promise((resolve) => { answer = resolve }),
    },
  })
  return {
    send: () => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null),
    deliver: () => answer("delivered"),
    /** The person adds another file to the same box while the steer is on its way. */
    addFile: () => { composerDraftRef.current = { attachments: [steered, later] } },
    switchConversation: () => { activeConversationKeyRef.current = "ws:other" },
    removed, savedAttachments,
  }
}

test("a delivered steer's files leave the saved draft, a file added meanwhile stays", async () => {
  const s = scenario()
  const pending = s.send()
  await new Promise((resolve) => setImmediate(resolve))
  s.addFile()
  s.deliver()
  assert.equal(await pending, "accepted")
  assert.deepEqual(s.removed, [{ key: "ws:conv", localIds: ["shot-1"] }])
  assert.deepEqual(s.savedAttachments.at(-1), ["shot-2"], "the file added while the steer was on its way is kept")
})

test("after switching conversation, the steered files leave the composer of their own conversation", async () => {
  const s = scenario()
  const pending = s.send()
  await new Promise((resolve) => setImmediate(resolve))
  s.switchConversation()
  s.deliver()
  assert.equal(await pending, "accepted")
  assert.deepEqual(s.removed, [{ key: "ws:conv", localIds: ["shot-1"] }],
    "the steered conversation lets go of its files, so its next message does not send them again")
})

test("a file added to the box before leaving its conversation stays in that conversation's saved draft", async () => {
  const s = scenario()
  const pending = s.send()
  await new Promise((resolve) => setImmediate(resolve))
  s.addFile()
  s.switchConversation()
  s.deliver()
  assert.equal(await pending, "accepted")
  assert.deepEqual(s.savedAttachments.at(-1), ["shot-2"], "only the sent file leaves it")
})
