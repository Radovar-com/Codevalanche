import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { StudioAction, StudioChatRunLocalEntry, StudioChatState } from "../../app/studio/_state/studioReducer.ts"
import type { StudioChatRunPromptDraft } from "../../app/studio/_components/containers/studioComposerRunDraftStorage.ts"
import type { StudioConversationChatAuthorityTicket } from "../../app/studio/_components/containers/useStudioConversationChatStates.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { createAgentChatLocalEntriesHandlers } = await import("../../app/studio/_components/containers/agentChatLocalEntriesOwner.ts")

function startReplacement(t: TestContext, options: {
  saveStatus?: number
  replacement?: Partial<Pick<StudioChatRunLocalEntry, "id" | "body" | "status">>
  regenerate?: boolean
} = {}) {
  const { saveStatus = 201, replacement, regenerate = true } = options
  const oldEntry = { id: "old-answer", role: "assistant", body: "Previous answer", runId: "run-old" } as StudioChatRunLocalEntry
  const newEntry = { ...oldEntry, id: "new-answer", runId: "run-new", body: "Regenerated answer", createdAt: "2026-11-30T00:55:00.000Z", ...replacement }
  const runContext = { workspaceId: "workspace-a", conversationId: "conversation-a", conversationKey: "a", selectedPath: null, projectContext: null }
  const actions: StudioAction[] = []
  const errors: string[] = []
  const savePaths: string[] = []
  const deletePaths: string[] = []
  const storage = new Map<string, string>()
  const browser = globalThis as typeof globalThis & { window?: unknown }
  const previousWindow = browser.window
  browser.window = Object.assign(new EventTarget(), { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } }) as unknown as typeof window
  t.after(() => { browser.window = previousWindow })

  const started = Promise.withResolvers<{ url: string; body: unknown }>()
  const reply = Promise.withResolvers<Response>()
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      savePaths.push(url)
      if (saveStatus !== 201) return Response.json({ ok: false }, { status: saveStatus })
      const { messages } = JSON.parse(String(init.body)) as { messages: object[] }
      return Response.json({ ok: true, messages: messages.map(message => ({ ...message, conversationId: "conversation-a" })) }, { status: 201 })
    }
    assert.equal(init?.method, "DELETE")
    deletePaths.push(url)
    const signal = init?.signal
    signal?.addEventListener("abort", () => reply.reject(signal.reason), { once: true })
    started.resolve({ url, body: JSON.parse(String(init?.body)) })
    return reply.promise
  })

  // The native run still owns its conversation while Studio displays another project.
  const ports = {
    input: { selectedWorkspace: { id: "workspace-b" } },
    setStudioFeedbackToast: () => {},
    createRunPresentationScope: () => ({ setError() {}, setToast(toast: { message: string }) { errors.push(toast.message) } }),
    isAgentRunContextCurrent: () => true,
    getConversationChatState: () => ({ localEntries: [oldEntry, newEntry] }) as StudioChatState,
    dispatchChatActionForConversation: (key: string, action: StudioAction) => {
      assert.equal(key, "a")
      actions.push(action)
    },
  }
  const handlers = createAgentChatLocalEntriesHandlers(ports)
  const settled = handlers.persistLocalChatEntriesAndReplaceRegeneratedTurn(
    (regenerate ? { replaceRunId: "run-old" } : {}) as StudioChatRunPromptDraft,
    runContext,
    [newEntry],
    { modelAuthorityIdentity: "qa" } as StudioConversationChatAuthorityTicket,
  )
  return { started: started.promise, reply, settled, actions, errors, savePaths, deletePaths, storage }
}

test("regeneration removes the old answer in its owning project only after confirmation", async (t) => {
  const fixture = startReplacement(t)
  assert.deepEqual(await fixture.started, {
    url: "/api/codevalanche/workspaces/workspace-a/conversations/conversation-a/messages",
    body: { runId: "run-old" },
  })
  assert.deepEqual(fixture.savePaths, ["/api/codevalanche/workspaces/workspace-a/conversations/conversation-a/messages"])
  assert.deepEqual(fixture.actions, [])
  fixture.reply.resolve(Response.json({ ok: true, removedCount: 1 }))
  assert.equal(await fixture.settled, true)
  assert.deepEqual(fixture.actions, [{ type: "chat/removeLocalEntries", entryIds: ["old-answer"] }])
  assert.deepEqual(fixture.errors, [])
})

test("a silent deletion leaves the original answer visible and reports the unconfirmed replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const fixture = startReplacement(t)
  await fixture.started
  assert.deepEqual(fixture.actions, [])
  t.mock.timers.tick(300_000)
  assert.equal(await fixture.settled, true)
  assert.deepEqual(fixture.actions, [])
  assert.deepEqual(fixture.errors, ["Regenerated answer saved, but the old turn could not be removed from the server yet."])
})

for (const saveStatus of [400, 413]) {
  test(`a permanently refused regenerated answer (${saveStatus}) keeps the original answer`, async (t) => {
    const fixture = startReplacement(t, { saveStatus })
    fixture.reply.resolve(Response.json({ ok: true, removedCount: 1 }))
    const settled = await fixture.settled
    assert.deepEqual(fixture.deletePaths, [])
    assert.equal(settled, false)
    assert.deepEqual(fixture.savePaths, ["/api/codevalanche/workspaces/workspace-a/conversations/conversation-a/messages"])
    assert.deepEqual(fixture.actions, [])
    assert.equal(fixture.storage.has("codevalanche-studio:local-entries:workspace-a:conversation-a"), false)
  })
}

test("an unanswered regeneration leaves the replacement in the outbox and keeps the old answer", async (t) => {
  const fixture = startReplacement(t, { saveStatus: 503 })
  assert.equal(await fixture.settled, false)
  assert.deepEqual(fixture.deletePaths, [])
  assert.deepEqual(fixture.actions, [])
  const outbox = fixture.storage.get("codevalanche-studio:local-entries:workspace-a:conversation-a")
  assert.deepEqual(JSON.parse(outbox ?? "[]").map((entry: StudioChatRunLocalEntry) => entry.id), ["new-answer"])
})

test("a runtime-owned replacement can remove the old answer without reposting the new one", async (t) => {
  const fixture = startReplacement(t, { replacement: { id: "desktop-run-assistant:run-new" } })
  await fixture.started
  assert.deepEqual(fixture.savePaths, [])
  fixture.reply.resolve(Response.json({ ok: true, removedCount: 1 }))
  assert.equal(await fixture.settled, true)
  assert.deepEqual(fixture.actions, [{ type: "chat/removeLocalEntries", entryIds: ["old-answer"] }])
})

test("an empty placeholder settles without becoming a replacement answer", async (t) => {
  const fixture = startReplacement(t, { replacement: { body: " ", status: "thinking" } })
  fixture.reply.resolve(Response.json({ ok: true, removedCount: 1 }))
  assert.equal(await fixture.settled, false)
  assert.deepEqual(fixture.savePaths, [])
  assert.deepEqual(fixture.deletePaths, [])
  assert.deepEqual(fixture.actions, [])
})

test("ordinary outbox settlement still drops a refused row without retry", async (t) => {
  const fixture = startReplacement(t, { saveStatus: 400, regenerate: false })
  assert.equal(await fixture.settled, true)
  assert.equal(fixture.savePaths.length, 1)
  assert.deepEqual(fixture.deletePaths, [])
  assert.equal(fixture.storage.has("codevalanche-studio:local-entries:workspace-a:conversation-a"), false)
})
