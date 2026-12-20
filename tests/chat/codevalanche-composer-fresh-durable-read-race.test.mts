// Regression: a stale durable GET must not restore a draft cleared by a fresh New task.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"

const memory = new Map<string, string>()
;(globalThis as unknown as { window: unknown }).window = {
  localStorage: { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, String(v)) }, removeItem: (k: string) => { memory.delete(k) } },
  dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {},
}
const { useStudioComposerDraft } = await import("../../app/studio/_components/containers/useStudioComposerDraft.ts")
const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
const storage = await import("../../app/studio/_components/containers/studioComposerDraftStorage.ts")
const continuity = await import("../../app/studio/_components/containers/studioComposerDraftContinuityActions.ts")
const { isEmptyStudioUiComposerDraft, StudioUiComposerDraftSchema } = await import("../../lib/codevalanche/studio/studioUiStateDocument.ts")
const { DRAFT_WORKSPACE_CONVERSATION_ID } = await import("../../lib/codevalanche/workspace/workspaceConversationTypes.ts")

const WS = "cws_1"
const SUBJECT = { tenantId: "t", userId: "u" }
const server = new Map<string, unknown>()
const written = new EventEmitter()
const originalFetch = globalThis.fetch
globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: string }) => {
  if (!String(url).includes(`/workspaces/${WS}/studio-ui-state`)) throw new Error(`unexpected ${url}`)
  if (init?.method === "PATCH") {
    const { conversationId, composerDraft } = JSON.parse(String(init.body)) as { conversationId: string; composerDraft: unknown }
    const parsed = composerDraft === null ? null : StudioUiComposerDraftSchema.parse(composerDraft)
    if (!parsed || isEmptyStudioUiComposerDraft(parsed)) server.delete(conversationId); else server.set(conversationId, parsed)
    written.emit(conversationId)
    return new Response("{}", { status: 200 })
  }
  return new Response(JSON.stringify({ ok: true, composerDrafts: Object.fromEntries(server) }), { status: 200 })
}) as typeof fetch
test.after(() => { globalThis.fetch = originalFetch })

function mountScope(conversationId: string) {
  let api: ReturnType<typeof useStudioComposerDraft> | null = null
  function Harness() {
    api = useStudioComposerDraft({ storageSubject: SUBJECT, workspaceId: WS, conversationId, selectedWorkspace: { id: WS, latestCommitSha: null, updatedAt: "2026-10-02T00:00:00.000Z" } as never,
      workspaceRevisionRef: { current: "" }, getDraftInputs: () => ({ body: "", attachments: [], attachmentBatchId: "b", modelId: "gpt-5", reasoningEffort: null, mode: "chat" }) })
    return null
  }
  renderToStaticMarkup(React.createElement(Harness))
  return api!
}

test("H-L2-11 (b) in the real flow: New task -> the draft-new route mounts and restores the stale unsent text before the debounced null lands", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  // 1. Unsent text in New task, already durable.
  mountScope(DRAFT_WORKSPACE_CONVERSATION_ID).patchActiveComposerDraft({ body: "old unsent question" })
  const initialWrite = once(written, DRAFT_WORKSPACE_CONVERSATION_ID)
  client.flushPendingStudioDurableWrites()
  await initialWrite
  assert.equal((server.get(DRAFT_WORKSPACE_CONVERSATION_ID) as { body?: string } | undefined)?.body, "old unsent question", "control: the unsent draft is durable")
  // 2. The user is elsewhere and presses New task (sidebar :902): Sol's clear (localStorage + debounced null) ...
  continuity.clearStudioComposerDraftState(SUBJECT, WS, DRAFT_WORKSPACE_CONVERSATION_ID)
  // ... the new-chat handler writes an empty draft-new to localStorage (AgentChatContainer.tsx:850-863) and the route mounts.
  storage.writeStoredComposerDraftState(SUBJECT, WS, DRAFT_WORKSPACE_CONVERSATION_ID, storage.buildStudioChatComposerDraft({
    body: "", attachments: [], attachmentBatchId: "b2", workspaceRevision: "rev_1", modelId: "gpt-5", reasoningEffort: null, mode: "chat" }))
  // 3. The durable restore's GET (useAgentChatDraftContinuity.ts:270-273) runs immediately on the route change.
  const read = await client.fetchStudioWorkspaceComposerDraft({ workspaceId: WS, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID })
  // 4. Composer untouched -> the restore applies it (patchActiveComposerDraft, :285-291), which mirrors it back (same debounce key).
  if (read && read.body.trim()) mountScope(DRAFT_WORKSPACE_CONVERSATION_ID).patchActiveComposerDraft({ body: read.body, references: read.references, executionContext: read.executionContext })
  const finalWrite = once(written, DRAFT_WORKSPACE_CONVERSATION_ID)
  t.mock.timers.tick(client.STUDIO_DURABLE_DRAFT_DEBOUNCE_MS)
  await finalWrite
  const finalEntry = server.get(DRAFT_WORKSPACE_CONVERSATION_ID) as { body?: string } | undefined
  console.log(`# OBSERVED read=${JSON.stringify(read?.body ?? null)} finalDurable=${JSON.stringify(finalEntry?.body ?? null)}`)
  assert.equal(read?.body ?? null, null, `the fresh New task read the stale durable draft ${JSON.stringify(read?.body)} (null PATCH still debounced) and shows it`)
  assert.equal(finalEntry, undefined, `after the debounce the durable entry is ${JSON.stringify(finalEntry)}`)
})
