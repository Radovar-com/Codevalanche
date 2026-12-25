import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { composerFixture, readyFile } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import { createInitialStudioState, studioReducer, type StudioAction, type StudioChatPendingAttachment,
  type StudioChatPromptDraft, type StudioChatState } from "../../app/studio/_state/studioReducer.ts"
import { resolveConversationSwitchChatState, resolveStudioConversationChatAction } from "../../app/studio/_components/containers/useStudioConversationChatStates.ts"
import { mergeRestoredComposerDraftAttachments } from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { toStudioUiComposerDraft } from "../../app/studio/_components/containers/studioDurableUiStateClient.ts"
import { buildQueueIntentIdempotencyKey } from "../../app/studio/_components/containers/agentChatQueueClientModel.ts"
import {
  countAgentChatPendingQueuedPrompts,
  resolveAgentChatQueueHold,
  resolveAgentChatQueuePauseReason,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"

const dir = "app/studio/_components/containers/"
const workspace = { id: "ws", updatedAt: "2026-12-23T10:00:00.000Z" }
const context = (id: string) => ({ workspaceId: "ws", conversationId: id, conversationKey: "ws:" + id, selectedPath: null, projectContext: null })
const file = (id: string) => readyFile(id, { fileName: "note.txt", batchId: "batch" }) as StudioChatPendingAttachment
const ids = (files: { localId: string; id: string | null }[] = []) => files.map(f => [f.localId, f.id])

// Each renderer owns a hook host, web store, reducer, conversation slices and
// durable client boundary. Capture the real projection before transport.
function renderer() {
  const host = createHookHost()
  const f = composerFixture()
  const memory = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
  }
  function inWindow<T>(operation: () => T): T {
    const old = Object.getOwnPropertyDescriptor(globalThis, "window")
    Object.defineProperty(globalThis, "window", { configurable: true, value: Object.assign(new EventTarget(), { localStorage }) })
    try { return operation() } finally {
      if (old) Object.defineProperty(globalThis, "window", old)
      else Reflect.deleteProperty(globalThis, "window")
    }
  }
  type Write = { workspaceId: string; conversationId: string; draft: ReturnType<typeof toStudioUiComposerDraft> }
  const writes: Write[] = []
  const hooks = loadWholeModule(dir + "useStudioComposerDraft.ts", {
    react: host.react,
    "./studioDurableUiStateClient.ts": {
      toStudioUiComposerDraft,
      saveStudioWorkspaceComposerDraft: (entry: Write) => writes.push(structuredClone(entry)),
      noteStudioComposerDraftTooLongToSave: () => assert.fail("draft projection failed"),
    },
  })
  const slices = new Map<string, StudioChatState>()
  const active = { current: "" }
  let state = createInitialStudioState({ previewSession: null, chatModelOptions: f.chat.chatModelOptions,
    selectedChatModelId: f.chat.selectedChatModelId })
  const dispatch = (action: StudioAction) => { state = studioReducer(state, action) }
  const scoped = (key: string, action: StudioAction) => {
    const change = resolveStudioConversationChatAction({ activeConversationKey: active.current,
      conversationKey: key, currentChat: state.chat, savedConversationChatStates: slices, studioState: state, action })
    if (change.type === "dispatch-active") dispatch(change.action)
    else slices.set(key, change.chat)
  }
  function open(id: string) {
    const key = "ws:" + id
    if (active.current !== key) {
      if (active.current) slices.set(active.current, state.chat)
      const saved = slices.get(key)
      state = { ...state, chat: saved
        ? resolveConversationSwitchChatState({ baseChat: state.chat, savedChat: saved, workspaceId: "ws", conversationId: id })
        : { ...state.chat, ...structuredClone(f.chat), agentPrompt: "", pendingChatAttachments: [], composerReferences: [] } }
      active.current = key
    }
    const chat = state.chat
    const draft = inWindow(() => host.render(() => hooks.useStudioComposerDraft({
      storageSubject: { tenantId: "t", userId: "u" }, workspaceId: "ws", conversationId: id, selectedWorkspace: workspace,
      workspaceRevisionRef: { current: "commit:none|updated:" + workspace.updatedAt },
      getDraftInputs: () => ({ body: chat.agentPrompt, attachments: chat.pendingChatAttachments, attachmentBatchId: chat.attachmentBatchId,
        modelId: "codex:synthetic", mode: "write", reasoningEffort: "medium" }),
    })))
    const patch = (change: unknown) => inWindow(() => draft.patchActiveComposerDraft(change))
    // As in AgentChatContainer, dispatch addresses the displayed reducer.
    const controller = f.render({ ...f.input, chat, conversationId: id, selectedWorkspaceId: "ws",
      dispatch, patchActiveComposerDraft: patch })
    const ports = {
      activeConversationKeyRef: active, dispatchChatActionForConversation: scoped,
      getConversationChatState: (requested: string) => requested === active.current ? state.chat : slices.get(requested)!,
      patchActiveComposerDraft: patch, handleQueueAgentPrompt: controller.handleQueueAgentPrompt,
    }
    return { ports, current: () => draft.composerDraftRef.current }
  }
  function compose(id: string, body: string, attachments: StudioChatPendingAttachment[]) {
    const box = open(id)
    dispatch({ type: "chat/setPrompt", prompt: body })
    dispatch({ type: "chat/setPendingAttachments", attachments })
    box.ports.patchActiveComposerDraft({ body, attachments, attachmentBatchId: "batch" })
    return open(id)
  }
  return { open, compose, chat: () => state.chat, queue: f.input.queueAuthority, writes,
    last: (id: string) => writes.findLast(w => w.workspaceId === "ws" && w.conversationId === id)?.draft }
}

test("late queue admission releases only the original conversation's file, including on return", async () => {
  const win = renderer()
  const b = file("B"), c = file("C"), d = file("D")
  const reply = Promise.withResolvers<boolean>()
  const requests: StudioChatPromptDraft[] = []
  win.queue.enqueue = async (row: StudioChatPromptDraft) => { requests.push(structuredClone(row)); return reply.promise }
  const source = win.compose("one", "B", [b])
  const { followUpActions } = createAgentChatSubmitFixture({ context: context("one"), followUp: source.ports })
  const send = followUpActions.queueFollowUpPrompt("run_live", "B", null, undefined)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].conversationId, "one")
  assert.deepEqual(ids(requests[0].attachments), ids([b]))
  assert.equal(win.chat().agentPrompt, "")
  win.compose("one", "C", [b, c])
  const other = win.compose("two", "C", [d])
  const before = structuredClone(other.current())
  const count = win.writes.length
  reply.resolve(true)
  assert.equal(await send, "accepted")
  assert.deepEqual(other.current(), before)
  assert.deepEqual(ids(win.chat().pendingChatAttachments), ids([d]))
  assert.deepEqual(win.writes.slice(count).map(w => w.conversationId), ["one"])
  assert.deepEqual(ids(win.last("two")?.attachments), ids([d]))
  assert.equal(win.last("one")?.body, "C")
  assert.deepEqual(ids(win.last("one")?.attachments), ids([c]))
  const reopened = win.open("one").current()
  assert.equal(reopened.body, "C")
  assert.deepEqual(ids(reopened.attachments), ids([c]))
  // Same merge as useAgentChatDraftContinuity: chips cached on the old screen
  // participate even when the durable draft is already correct.
  const restored = mergeRestoredComposerDraftAttachments({
    restored: reopened.attachments, restoredBatchId: reopened.attachmentBatchId,
    live: win.chat().pendingChatAttachments, liveBatchId: win.chat().attachmentBatchId,
    runningTurn: win.chat().pendingPrompt?.attachments ?? null,
  })
  assert.deepEqual({ visible: ids(restored.composer), saved: ids(restored.draft) }, { visible: ids([c]), saved: ids([c]) })
})

test("Send again in two windows uses one queue identity and leaves each newer box alone", async () => {
  // Both renderers already have the same bubble when both gestures begin.
  // Keep the registries separate; neither gesture can use the other's door.
  function participant(name: string) {
    const win = renderer()
    const own = file(name)
    const box = win.compose("shared", "same words", [own])
    const lost = loadWholeModule(dir + "agentChatLostFollowUps.ts")
    const follow = loadWholeModule(dir + "agentChatFollowUpQueueActions.ts", {
      "./agentChatLostFollowUps": lost,
      "./agentChatQueueAuthorityClient": {
        countAgentChatPendingQueuedPrompts,
        resolveAgentChatQueueHold,
        resolveAgentChatQueuePauseReason,
      },
    })
    const reply = Promise.withResolvers<boolean>()
    const attempts: Array<{ row: StudioChatPromptDraft; repeated: boolean }> = []
    win.queue.enqueue = async (row: StudioChatPromptDraft, _priority: string, options: { repeated: boolean }) => {
      attempts.push({ row: structuredClone(row), repeated: options.repeated })
      return reply.promise
    }
    const { followUpPorts } = createAgentChatSubmitFixture({ context: context("shared"), followUp: box.ports })
    const observed: boolean[] = []
    follow.createAgentChatFollowUpQueueActions({
      ...followUpPorts,
      handleQueueAgentPrompt: (...args: Parameters<typeof followUpPorts.handleQueueAgentPrompt>) => {
        observed.push(args[3]?.boxIsNewer === true)
        return followUpPorts.handleQueueAgentPrompt(...args)
      },
    })
    const before = structuredClone(box.current())
    const count = win.writes.length
    const check = () => {
      assert.deepEqual(box.current(), before)
      assert.equal(win.writes.length, count)
      assert.equal(win.chat().agentPrompt, "same words")
      assert.deepEqual(ids(win.chat().pendingChatAttachments), ids([own]))
      assert.deepEqual(ids(win.last("shared")?.attachments), ids([own]))
    }
    return { lost, attempts, observed, check,
      async finish() {
        const pending = followUpPorts.queueHandOverChainRef.current.get("ws:shared")
        assert.ok(pending)
        reply.resolve(true)
        await pending
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(lost.readAgentChatLostFollowUps("ws", "shared"), [])
        check()
      },
    }
  }
  const left = participant("left"), right = participant("right")
  const original = file("original")
  const kept = left.lost.keepAgentChatLostFollowUp({ conversationKey: "ws:shared", words: "same words",
    send: { sentMessage: "same words", reason: "run_live", retryOf: null, fastModeSubmission: null,
      capturedAt: "2026-12-23T12:00:00.000Z", attachments: [original] } })
  assert.ok(kept?.send.draftId)
  right.lost.restoreAgentChatLostFollowUps("ws:shared", [structuredClone(kept)])
  assert.equal(left.lost.sendAgentChatLostFollowUpAgain(kept.id), true)
  assert.equal(right.lost.sendAgentChatLostFollowUpAgain(kept.id), true)
  const keys = new Set<string>()
  for (const side of [left, right]) {
    assert.deepEqual(side.observed, [true])
    assert.equal(side.attempts.length, 1)
    const { row, repeated } = side.attempts[0]
    assert.equal(repeated, true)
    assert.equal(row.id, kept.send.draftId)
    assert.equal(row.conversationId, "shared")
    assert.equal(row.body, "same words")
    assert.deepEqual(ids(row.attachments), ids([original]))
    keys.add(buildQueueIntentIdempotencyKey("enqueue", "ws", row.conversationId, row.id))
    side.check()
  }
  assert.equal(keys.size, 1)
  await right.finish()
  left.check()
  await left.finish()
  right.check()
})
