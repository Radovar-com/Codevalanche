import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { withAgentChatLiveNativePermission } from "../../app/studio/_components/containers/agentChatLiveNativePermission.ts"

const ask = { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } } as const
const full = { contractId: "codex", value: ":danger-full-access", native: { permissions: ":danger-full-access" } } as const

// n11695 (Maintainer, 16 Nov 2026): a pick while the agent works goes to the running run, which
// applies it the way its CLI does and says so; the composer keeps it for the next message too.
test("Codex and Claude picker changes reach the running turn and are kept for the next turn", async () => {
  const previous = globalThis.fetch
  const requests: Array<{ url: string; body: unknown }> = [], notes: unknown[] = [], selections: unknown[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { requests.push({ url: String(url), body: JSON.parse(String(init?.body)) }); return Response.json({ ok: true, applied: "live", runId: "running" }) }) as typeof fetch
  try {
    const claudeFull = { contractId: "claude-code", value: "bypassPermissions", native: { permissionMode: "bypassPermissions" } } as const
    for (const permission of [full, claudeFull] as const) {
      withAgentChatLiveNativePermission(value => selections.push(value), () => "running", note => notes.push(note))(permission)
    }
    for (let i = 0; i < 6; i++) await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(selections.length, 2, "the composer keeps both picks for the next message")
    assert.deepEqual(requests, [
      { url: "/api/codevalanche-desktop/agent/runs/running/permission-mode", body: { permission: full } },
      { url: "/api/codevalanche-desktop/agent/runs/running/permission-mode", body: { permission: claudeFull } },
    ], "each pick reaches the running turn, in order")
    assert.deepEqual(notes, [{ setting: "permission", applied: "live" }, { setting: "permission", applied: "live" }])
  } finally { globalThis.fetch = previous }
})

test("a retained submit callback reads current intent and reconciles it after provisional creation", async t => {
  let current = structuredClone(ask) as typeof ask | typeof full
  const source = { workspaceId: "ws", conversationId: "draft-new", conversationKey: "ws:draft-new", selectedPath: null, projectContext: null }
  const destination = { ...source, conversationId: "created", conversationKey: "ws:created" }
  let dispatched: unknown
  const creationStarted = Promise.withResolvers<unknown>()
  const creation = Promise.withResolvers<void>()
  const finalized: Array<{ conversationId: string; provisional: boolean; confirmedMode?: string }> = []
  t.after(() => creation.resolve())
  const fixture = createAgentChatSubmitFixture({
    context: source,
    entry: { nativePermission: ask, readNativePermissionForSubmit: () => structuredClone(current),
      chat: { ...createAgentChatSubmitFixture().entryPorts.chat, agentPrompt: "send with current mode", composerReferences: [] } },
    ports: {
      materializeDraftConversationForSubmit: async draft => {
        creationStarted.resolve(draft.nativePermission)
        await creation.promise
        return { draft: { ...draft, conversationId: destination.conversationId }, runContext: destination, confirmedPermissionMode: draft.nativePermission?.value }
      },
      finalizeNativePermissionForSubmit: async (conversationId, provisional, confirmedMode) => {
        finalized.push({ conversationId, provisional, confirmedMode })
        return structuredClone(current)
      },
      runCodevalancheDesktopAgentProtocolDraft: async (draft, runContext) => {
        dispatched = { permission: draft.nativePermission, conversationId: runContext.conversationId }
      },
    },
  })
  const saved = fixture.entryActions.handleRunAgentLoop
  current = structuredClone(full)
  const pending = saved({ preventDefault() {} } as never, null)
  assert.deepEqual(await Promise.race([creationStarted.promise, pending.then(() => null)]), full)
  assert.deepEqual(finalized, [])
  assert.equal(dispatched, undefined)
  // The picker remains usable while the first conversation is provisional.
  // Its latest choice wins until native admission begins.
  current = structuredClone(ask)
  creation.resolve()
  await pending
  assert.deepEqual(finalized, [{ conversationId: destination.conversationId, provisional: true, confirmedMode: full.value }])
  assert.deepEqual(dispatched, { permission: ask, conversationId: destination.conversationId },
    "native admission binds the latest intent after creation")
})

test("a retained immediate submit dispatches Full selected after the callback was rendered", async () => {
  let current: typeof ask | typeof full = ask
  let dispatched: unknown
  const fixture = createAgentChatSubmitFixture({ entry: {
    nativePermission: ask, readNativePermissionForSubmit: () => structuredClone(current),
    chat: { ...createAgentChatSubmitFixture().entryPorts.chat, agentPrompt: "immediate send", composerReferences: [] },
  }, ports: { runCodevalancheDesktopAgentProtocolDraft: async draft => { dispatched = draft.nativePermission } } })
  const saved = fixture.entryActions.handleRunAgentLoop
  current = full
  await saved({ preventDefault() {} } as never, null)
  assert.deepEqual(dispatched, full)
})

test("a provisional mode that cannot be persisted never reaches native admission", async () => {
  let started = 0, restored = 0
  const fixture = createAgentChatSubmitFixture({ ports: {
    finalizeNativePermissionForSubmit: async () => { throw new Error("fixture persistence unavailable") },
    runCodevalancheDesktopAgentProtocolDraft: async () => { started++ },
    restoreSubmittedDraftToComposer: () => { restored++ },
  } })
  assert.equal(await fixture.actions.submitDraftAfterPermission({ draft: fixture.draft, submittedModelId: fixture.draft.modelId,
    submittedModel: null, isPermissionPolicyCurrent: () => true }), false)
  assert.equal(started, 0)
  assert.equal(restored, 1)
})

test("a queued follow-up carries its send-time permission before another handover can delay it", async () => {
  let current: typeof ask | typeof full = full
  let queued: unknown
  const fixture = createAgentChatSubmitFixture({ entry: {
    nativePermission: ask, readNativePermissionForSubmit: () => structuredClone(current),
    chat: { ...createAgentChatSubmitFixture().entryPorts.chat, agentPrompt: "next turn", composerReferences: [], isRunningAgent: true },
    agentChatRunActivity: { isRunning: true },
    queueFollowUpPrompt: async (...args) => { queued = args[6]; current = ask; return "accepted" },
  } })
  await fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null)
  assert.deepEqual(queued, full)
})
