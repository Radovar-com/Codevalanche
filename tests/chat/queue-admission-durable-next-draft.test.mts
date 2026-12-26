import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { composerFixture, readyFile } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import type { StudioChatPendingAttachment, StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"

const dir = "app/studio/_components/containers/"
const ids = (files: { localId: string; id: string | null }[] = []) => files.map(file => [file.localId, file.id])

for (const timing of ["after", "during", "same-render", "refused"] as const) {
  test(`queue admission and the durable draft of the next message (${timing})`, async t => {
    const f = composerFixture()
    const host = createHookHost()
    const prior = Object.getOwnPropertyDescriptor(globalThis, "window")
    const memory = new Map<string, string>()
    const localStorage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key),
    }
    Object.defineProperty(globalThis, "window", { configurable: true, value: Object.assign(new EventTarget(), { localStorage }) })
    t.after(() => {
      host.dispose()
      if (prior) Object.defineProperty(globalThis, "window", prior)
      else Reflect.deleteProperty(globalThis, "window")
    })
    // Capture the serialized request, before any store could combine files.
    const writes: Array<{ url: string; method: string; conversationId: string; composerDraft: {
      body: string; attachments?: StudioChatPendingAttachment[]; references: string[]
    } }> = []
    const durable = loadWholeModule(dir + "studioDurableUiStateClient.ts", {
      "../../../../lib/client-runtime/codevalancheRouteRequest.ts": {
        codevalancheRouteFetchWithin: () => async (url: string, init: { body: string; method: string }) => {
          const { conversationId, composerDraft } = JSON.parse(init.body)
          writes.push({ url, method: init.method, conversationId, composerDraft })
          const present = composerDraft.body || composerDraft.attachments?.length || composerDraft.references.length
          return Response.json({ ok: true, composerDrafts: present ? { [conversationId]: composerDraft } : {} })
        },
      },
    })
    t.after(() => durable.resetStudioComposerDraftWritesForTests())
    const drafts = loadWholeModule(dir + "useStudioComposerDraft.ts", {
      react: host.react, "./studioDurableUiStateClient.ts": durable,
    })
    const b = readyFile("B", { batchId: "batch" })
    const c = readyFile("C", { batchId: "batch", fileName: b.fileName })
    Object.assign(f.chat, { agentPrompt: "ASTEPT-2", pendingChatAttachments: [b] })
    const draft = host.render(() => drafts.useStudioComposerDraft({
      storageSubject: { tenantId: "t", userId: "u" }, workspaceId: "ws", conversationId: "conv",
      selectedWorkspace: { id: "ws", updatedAt: "2026-12-23T10:00:00.000Z" }, workspaceRevisionRef: { current: "rev" },
      getDraftInputs: () => ({ body: f.chat.agentPrompt, attachments: f.chat.pendingChatAttachments,
        attachmentBatchId: "batch", modelId: "codex:synthetic", mode: "write", reasoningEffort: "medium" }),
    }))
    draft.patchActiveComposerDraft({ body: "ASTEPT-2", attachments: [b] })
    const answer = Promise.withResolvers<boolean>()
    const rows: StudioChatPromptDraft[] = []
    f.input.queueAuthority.enqueue = async (row: StudioChatPromptDraft) => {
      rows.push(row)
      return answer.promise
    }
    // A render has its own immutable chat snapshot. The hook refs survive it.
    const render = () => f.render({ ...f.input, chat: { ...f.chat }, conversationId: "conv", selectedWorkspaceId: "ws",
      patchActiveComposerDraft: draft.patchActiveComposerDraft })
    const first = render()
    if (timing === "refused") {
      const queued = first.handleQueueAgentPrompt(null)
      answer.resolve(false)
      assert.equal(await queued, false)
      assert.equal(await durable.confirmStudioComposerDraftsBeforeQuit(), true)
      assert.deepEqual(ids(writes.at(-1)?.composerDraft.attachments), ids([b]))
      assert.deepEqual(ids(f.chat.pendingChatAttachments), ids([b]))
      return
    }
    const { followUpActions } = createAgentChatSubmitFixture({ followUp: {
      getConversationChatState: () => f.chat, agentChatRunActivity: { isRunning: true },
      dispatchChatActionForConversation: (_key, action) => f.input.dispatch(action),
      patchActiveComposerDraft: draft.patchActiveComposerDraft,
      handleQueueAgentPrompt: first.handleQueueAgentPrompt,
    } })
    const send = followUpActions.queueFollowUpPrompt("run_live", "ASTEPT-2", null, undefined)
    assert.equal(f.chat.agentPrompt, "")
    assert.equal(rows.length, 1)
    assert.deepEqual(ids(rows[0].attachments), ids([b]))
    if (timing !== "same-render") render()
    function composeNext() {
      render().handleChangeAgentPrompt("CIORNA-3")
      f.chat.pendingChatAttachments = [...f.chat.pendingChatAttachments, c]
      draft.updateActiveComposerDraftAttachments((files: StudioChatPendingAttachment[]) => [...files, c])
      f.chat.composerReferences = ["@next"]
      draft.patchActiveComposerDraft({ references: ["@next"] })
      render()
    }
    if (timing === "during") composeNext()
    answer.resolve(true)
    assert.equal(await send, "accepted")
    if (timing !== "during") {
      assert.deepEqual(ids(f.chat.pendingChatAttachments), [])
      composeNext()
    }
    assert.equal(await durable.confirmStudioComposerDraftsBeforeQuit(), true)
    const saved = writes.at(-1)
    assert.ok(saved)
    assert.equal(saved.method, "PATCH")
    assert.equal(saved.url, "/api/codevalanche/workspaces/ws/studio-ui-state")
    assert.equal(saved.conversationId, "conv")
    assert.equal(saved.composerDraft.body, "CIORNA-3")
    assert.deepEqual(saved.composerDraft.references, ["@next"])
    assert.deepEqual(ids(f.chat.pendingChatAttachments), ids([c]))
    assert.deepEqual(ids(rows[0].attachments), ids([b]))
    assert.deepEqual(ids(saved.composerDraft.attachments), ids([c]))
    assert.deepEqual(ids(draft.composerDraftRef.current.attachments), ids([c]))
  })
}
