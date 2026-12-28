// A damaged stored value or engine row must not take the good ones with it.
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const studio = "../../app/studio/_components"

test("a refused branch step says a sentence, whatever shape the refusal has", async () => {
  const { conversationPrCreateBranchFailure: failure } = await import(`${studio}/codevalancheStudioConversationPullRequestBarModel.ts`)
  assert.equal(failure({ ok: false, result: { ok: false, message: { code: 128 } }, error: "Branch exists." }), "Branch exists.")
  assert.equal(failure({ ok: false, error: { code: "busy" } }), "")
  assert.equal(failure({ ok: true, result: { ok: false, message: "Push refused." } }), "Push refused.")
  assert.equal(failure({ ok: true }), null)
})

test("an emptied or unreadable editor draft does not block the handoff; a real one in any window does", async () => {
  const { hasAgentHandoffDirtyEditors } = await import(`${studio}/agentHandoffDirtyEditors.ts`)
  const held = (...texts: string[]) => hasAgentHandoffDirtyEditors("ws", {
    length: texts.length, key: (at: number) => `codevalanche:editor-draft:v1:ws:src/${at}.ts`, getItem: (key: string) => texts[Number(/(\d+)\.ts$/u.exec(key)![1])]!,
  })
  const draft = (content: string, more = {}) => JSON.stringify({ version: 1, content, baseline: "old", savedAt: "2026-12-27T10:00:00.000Z", ...more })
  assert.equal(held(""), false)
  assert.equal(held('{"version":1,"content":"cut sho'), false)
  assert.equal(held("", draft("new")), true)
  assert.equal(held(draft("old", { others: [JSON.parse(draft("typed in the other window"))] })), true)
  assert.equal(hasAgentHandoffDirtyEditors("ws", { length: 1, key: () => { throw new Error("denied") }, getItem: () => null }), true)
})

test("a damaged attachment leaves the draft's words and its good files", async () => {
  const { normalizeStoredComposerDraft } = await import(`${studio}/containers/studioComposerDraftStorage.ts`)
  const file = { id: "a", localId: "l", batchId: "b", fileName: "ok.png", mimeType: "image/png", sizeBytes: 3, kind: "image" }
  const draft = normalizeStoredComposerDraft({
    id: "d", body: "words I typed", attachments: [{ ...file, mimeType: 7 }, { ...file, fileName: {} }, file],
  }, "rev", "ws")
  assert.equal(draft?.body, "words I typed")
  assert.deepEqual(draft?.attachments.map((entry: { fileName: string }) => entry.fileName), ["ok.png"])
})

test("a token report without a total does not take the subagent's transcript down", async () => {
  const { createCodevalancheAgentSubagentTranscriptFold } = await import("../../lib/agent/codevalancheAgentSubagentTranscripts.ts")
  const { encodeCodevalancheCodexSubagentThreadEvent: encode } = await import("../../lib/agent/codevalancheAgentCodexSubagentThreadEvents.ts")
  const fold = createCodevalancheAgentSubagentTranscriptFold({})
  const accept = (seq: number, line: Record<string, unknown>) => fold.accept({ v: 1, runId: "run", seq, ts: "2026-12-27T10:00:00.000Z", kind: "evidence.added", payloadV: 1,
    payload: { toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: encode({ threadId: "child", ...line }) } } as never)
  accept(1, { method: "thread/started", thread: { agentNickname: "Ada" } })
  accept(2, { method: "thread/tokenUsage/updated", tokenUsage: {} })
  accept(3, { method: "item/completed", turnId: 5, item: "cut" })
  accept(4, { method: "thread/tokenUsage/updated", tokenUsage: { total: { totalTokens: 42 } } })
  assert.match(JSON.stringify(fold.summaries()), /Ada.*42|42.*Ada/u)
})

test("an approval's tool arguments are read when the recorded call has extra spaces", async () => {
  const { codevalancheStudioOwnerActionWhat: what } = await import(`${studio}/codevalancheStudioOwnerApprovalsModel.ts`)
  assert.deepEqual(what({ kind: "harness_command", repository: "C:/shop", command: 'mcp__db__put  {"id":12345678901234567891}', target: null,
    call: { server: "db", tool: "put", arguments: { id: 1 } } })?.call?.arguments, ["id: 12345678901234567891"])
})

test("a damaged search hit leaves the other messages found", async (t) => {
  const { fetchWorkspaceConversationBodySearch, mergeConversationSearchResults } = await import(`${studio}/codevalancheStudioConversationData.ts`)
  const hit = { conversationId: "c", messageId: "m", role: "user", snippet: "abc", createdAt: "t", snippetMatchStart: 0, snippetMatchLength: 3 }
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, results: [{ ...hit, snippet: null }, null, hit], totalMatches: 3, nextCursor: null }))
  const hits = await fetchWorkspaceConversationBodySearch("w", "abc")
  const results = mergeConversationSearchResults({ titleResults: [], bodyHitsByWorkspace: [{ workspace: { id: "w" }, conversations: [{ id: "c", updatedAt: "" }], hits }] } as never)
  assert.deepEqual(results.map((row: { matchedEntryId: string | null }) => row.matchedEntryId), ["message:m"])
})

test("a saved conversation the list could not show asks for the list again", async (t) => {
  const { mutateConversation } = await import(`${studio}/codevalancheStudioConversationData.ts`)
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  const target = new EventTarget()
  Object.defineProperty(globalThis, "window", { configurable: true, value: target })
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window") })
  const seen: Array<{ conversation?: { title: string }; remoteWorkspaceId?: string }> = []
  target.addEventListener("codevalanche-conversations-changed", event => { seen.push((event as CustomEvent).detail) })
  const row = { id: "c", workspaceId: "w", title: "Shop", updatedAt: "2026-12-27T10:00:00.000Z" }
  const answers = [{ ...row, title: 7 }, { ...row, updatedAt: {} }, row]
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, conversation: answers.shift() }))
  for (let edit = 0; edit < 3; edit++) await mutateConversation({ workspaceId: "w", conversationId: "c", body: { pinned: true } })
  assert.deepEqual(seen.map(detail => [detail.conversation?.title, detail.remoteWorkspaceId]), [[undefined, "w"], [undefined, "w"], ["Shop", undefined]])
})
