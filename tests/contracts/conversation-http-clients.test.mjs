import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { conversationEnvelope } from "../../lib/generated/contracts/workspace-routes/conversation-http.ts"
import { confirmedConversationMessages } from "../../lib/client-runtime/codevalancheConversationReceipts.ts"
import { readConversationSliceResponse } from "../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { readActivityContext } from "../../app/studio/_components/codevalancheStudioActivityReplies.ts"

registerRepositoryImportResolution()
const { readCreatedConversation } = await import("../../lib/generated/contracts/workspace-routes/chat-replies.ts")
const { readProjectChatRemoval, readProjectChatRename, readProjectChats, readForkedProjectChat } =
  await import("../../lib/generated/contracts/workspace-routes/project-reads.ts")
const address = { workspaceId: "w", conversationId: "c" }
const conversation = { workspaceId: "w", id: "c", title: "Work" }
const reply = (body, status = 200) => Response.json(body, { status })

test("compiled conversation slices keep older pages and reject a partial HTTP status", () => {
  const body = { ok: true, slice: { selectedConversationId: "c", selectedConversationArchived: false,
    agentLoopHistory: [], startProvenance: null, conversationReport: { workspaceId: "w",
      entries: [{ id: "m", createdAt: "now", kind: "user", body: "old" }] } } }
  const read = (value, status) => readConversationSliceResponse(true, value, address, false, status)
  assert.ok(read(body, 200))
  assert.ok(read({ ...body, revision: "r", page: { total: 1, returned: 1 } }, 200))
  assert.equal(read(body, 206), null)
  assert.equal(read({ ...body, page: null }, 200), null)
  assert.equal(read({ ...body, revision: 1 }, 200), null)
})

test("compiled conversation list receipts reject damaged pagination and retain good rows", async () => {
  const read = value => readProjectChats(reply(value), "w", "read")
  const legacy = { conversations: [conversation] }
  assert.equal((await read(legacy)).ok, true)
  const page = { ok: true, conversations: [conversation, null], nextCursor: null, totalCount: 2, paged: true }
  assert.deepEqual((await read(page)).conversations.map(c => c.id), ["c"])
  for (const change of [{ nextCursor: 3 }, { totalCount: -1 }, { paged: "yes" }, { code: "busy" }]) {
    assert.equal((await read({ ...page, ...change })).ok, false)
  }
})

test("compiled create and fork readers retain the historical 200 but reject 202", async () => {
  const create = (body, status) => readCreatedConversation(true, body, { workspaceId: "w" }, status).conversation
  const fork = (body, status) => readForkedProjectChat(reply(body, status), "w", "source")
  for (const [body, status] of [[{ conversation }, 200], [{ ok: true, conversation }, 201]]) {
    assert.equal(create(body, status).id, "c")
    assert.equal((await fork(body, status)).conversation.id, "c")
  }
  for (const [body, status] of [[{ ok: true, conversation }, 202], [{ ok: false, conversation }, 201],
    [{ ok: true, conversation: { ...conversation, workspaceId: "other" } }, 201]]) {
    assert.equal(create(body, status), undefined)
    assert.equal((await fork(body, status)).ok, false)
  }
})

test("compiled update and erase distinguish missing historical fields from invalid data", async () => {
  const rename = value => readProjectChatRename(reply(value), "w", "c", "Work")
  const erase = value => readProjectChatRemoval(reply(value), address)
  assert.equal((await rename({ ok: true })).ok, true)
  assert.equal((await rename({ ok: true, conversation })).ok, true)
  assert.equal((await rename({ ok: true, conversation: { ...conversation, id: "other" } })).ok, false)
  assert.equal((await erase({ ok: true })).ok, true)
  assert.equal((await erase({ ok: true, erased: false })).ok, false)
  assert.equal((await erase({ ok: true, errorInfo: {} })).ok, false)
})

test("compiled conversation search fields govern the actual workspace page walk", async t => {
  const { fetchWorkspaceConversationBodySearch } = await import("../../app/studio/_components/codevalancheStudioConversationData.ts")
  const hit = { conversationId: "c", messageId: "m", role: "user", snippet: "abc", createdAt: "t", snippetMatchStart: 0, snippetMatchLength: 3 }
  let answer
  t.mock.method(globalThis, "fetch", async () => answer())
  const search = () => fetchWorkspaceConversationBodySearch("w", "abc")
  answer = () => reply({ ok: true, results: [hit] })
  assert.deepEqual(await search(), [hit])
  const page = { ok: true, results: [hit], totalMatches: 1, nextCursor: null }
  answer = () => reply(page)
  assert.deepEqual(await search(), [hit])
  for (const [body, status] of [[page, 206], [{ ...page, totalMatches: 0.5 }, 200], [{ ...page, nextCursor: 1 }, 200]]) {
    answer = () => reply(body, status)
    await assert.rejects(search)
  }
})

test("compiled activity reads and writes keep revision ownership and conflict details", () => {
  const date = "2026-01-02T03:04:05.123Z"
  const context = { ...address, accountId: "a", revision: 2, projectInstructions: "", notes: "saved",
    recap: { status: "empty", text: "", sourceMessageId: null, updatedAt: date }, pinnedMessages: [], markers: [], updatedAt: date }
  const body = { ok: true, context }
  const previous = { ...context, revision: 1 }
  assert.equal(readActivityContext(body, address, undefined, 200).context.revision, 2)
  assert.equal(readActivityContext(body, address, previous, 200).context.revision, 2)
  assert.equal(readActivityContext(body, address, previous, 202).context, undefined)
  assert.equal(readActivityContext(body, address, context, 200).context, undefined)
  const conflict = { ok: false, error: "changed", currentRevision: 3 }
  assert(conversationEnvelope("context_conflict", 409, conflict))
  assert.equal(readActivityContext(conflict, address, previous, 409).currentRevision, 3)
})

test("compiled append distinguishes an empty replay from a foreign or incomplete acknowledgement", async () => {
  const row = { id: "m", conversationId: "c" }
  const confirm = response => confirmedConversationMessages(response, "w", "c", [row])
  assert(await confirm(reply({ ok: true, messages: [row] }, 201)))
  assert(await confirm(reply({ ok: true, messages: [] })))
  for (const response of [
    reply({ ok: true, messages: [] }, 201), reply({ ok: true, messages: [row] }),
    reply({ ok: true, messages: [row, row] }, 201), reply({ ok: true, messages: [{ ...row, id: "other" }] }, 201),
    reply({ ok: true, messages: [{ ...row, conversationId: "other" }] }, 201),
    reply({ ok: true, messages: [], error: "busy" }), new Response("{"),
  ]) assert.equal(await confirm(response), false)
})

test("historical rows survive a foreign sibling without crossing the selected thread", () => {
  const first = { id: "m", createdAt: "t", kind: "user", body: "old\ud800" }
  const last = { id: "n", createdAt: "u", kind: "agent", body: "reply", origin: { taskId: "source" } }
  const wrong = { ...first, id: "foreign", conversationId: "other" }
  const report = { workspaceId: "w", entries: [first, wrong, last] }
  const run = { id: "old-run", status: "finished" }
  const slice = { selectedConversationId: "c", selectedConversationArchived: false,
    agentLoopHistory: [run, { ...run, id: "foreign-run", workspaceId: "other" }], conversationReport: report }
  const read = value => readConversationSliceResponse(true, { ok: true, slice: value }, address, true, 200)
  const result = read(slice)
  assert.equal(result.damaged, true)
  assert.equal(result.slice.conversationReport.entriesTruncated, true)
  assert.deepEqual(result.slice.conversationReport.entries, [first, last])
  assert.deepEqual(result.slice.agentLoopHistory, [run])
  assert.equal(read({ ...slice, selectedConversationId: "other" }), null)
  assert.equal(read({ ...slice, conversationReport: { ...report, workspaceId: "other" } }), null)
  assert.equal(read({ ...slice, conversationReport: { ...report, entries: [wrong] } }), null)
})

test("legacy append replays and removals cannot confirm another workspace or conversation", async () => {
  const appended = { ok: true, messages: [] }
  const removed = { ok: true, removedCount: 0 }
  for (const extra of [{ workspaceId: "other" }, { conversationId: "other" }]) {
    assert.equal(await confirmedConversationMessages(reply({ ...appended, ...extra }), "w", "c", [{ id: "m" }]), false)
    assert.equal(await confirmedConversationMessages(reply({ ...removed, ...extra }), "w", "c"), false)
  }
  assert.equal(await confirmedConversationMessages(reply(appended), "w", "c", [{ id: "m" }]), true)
  assert.equal(await confirmedConversationMessages(reply(removed), "w", "c"), true)
})

test("compiled remove_runs accepts zero and rejects ambiguous success on the Studio delete path", async t => {
  const { deleteStudioChatTurn } = await import("../../app/studio/_components/containers/studioChatLocalEntriesStorage.ts")
  let answer
  const calls = []
  t.mock.method(globalThis, "fetch", async (_path, init) => { calls.push(init.method); return answer() })
  const remove = () => deleteStudioChatTurn("w", "c", "run")
  answer = () => reply({ ok: true, removedCount: 0 })
  assert.equal(await remove(), true)
  for (const body of [{ ok: true, removedCount: -1 }, { ok: true }, { ok: false, removedCount: 1 }]) {
    answer = () => reply(body)
    assert.equal(await remove(), false)
  }
  answer = () => new Response('{"ok":false,"ok":true,"removedCount":1}')
  assert.equal(await remove(), false)
  assert.deepEqual(calls, Array(5).fill("DELETE"))
})
