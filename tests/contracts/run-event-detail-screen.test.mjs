import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { readAgentChatWatchedRun } from "../../app/studio/_components/containers/agentChatWatchedRunWiring.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { createCodevalancheAgentStudioRunEventLedger, appendCodevalancheAgentStudioRunLedgerEvents } from "../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import { getCodevalancheAgentRunEventDetail } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

const runId = "watch_2"
const workspace = { id: "ws", rootRef: "local:fixture", conversationId: "chat" }
const start = { v: 1, runId, seq: 1, kind: "run.started", payloadV: 1, ts: "2026-01-02T03:04:05.000Z",
  payload: { actor: { id: "reader", kind: "local_user" }, permissionSnapshot: [], workspace } }
const finish = { ...start, seq: 2, kind: "run.finished", ts: "2026-01-02T03:04:06.000Z", payload: { text: "capăt 🟢" } }
const state = { ...createEmptyCodevalancheChatKernelState(), runId, workspace, status: "finished", startedAt: start.ts, finishedAt: finish.ts }
const data = Buffer.from(JSON.stringify(finish))
const sha256 = createHash("sha256").update(data).digest("hex")
const cut = data.indexOf("🟢") + 1
const journalLogId = "journal &+?/ă"
const route = agentMessageRoutes["runs.events"].path(runId)

function chunk(ref, offset) {
  const complete = offset === cut
  const nextOffset = complete ? data.length : cut
  return { v: 1, ref, offset, nextOffset, totalBytes: data.length, complete, sha256,
    encoding: "base64", chunk: data.subarray(offset, nextOffset).toString("base64") }
}

// Only replace HTTP. Leave the real page, detail transport, digest, ledger and watcher attached.
// A small synthetic gap exercises the byte boundary without allocating a large run.
async function watch(t, answer, legacy = false) {
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  appendCodevalancheAgentStudioRunLedgerEvents(ledger, [start])
  const calls = [], delivered = [], controller = new AbortController()
  const ref = { runId, seq: 2, ...(legacy ? {} : { journalLogId }) }
  const gap = { reason: "detail_required", ref, bytes: data.length }
  const page = { v: 1, afterSeq: 1, nextAfterSeq: 2, headSeq: 2, complete: true, events: [], gap }
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const url = new URL(path, "http://fixture")
    const params = url.searchParams
    calls.push([init.method ?? "GET", url.pathname, params.get("pageVersion"), params.get("afterSeq"),
      params.get("seq"), params.get("offset"), params.getAll("journalLogId"), ledger.events.length, delivered.length])
    if (calls.length === 1) return Response.json({ ok: true, runId, state, page })
    const detail = chunk(ref, Number(params.get("offset")))
    const body = legacy ? { ok: true, detail } : { ok: true, requestId: "rq", runId, detail }
    return calls.length === 2 ? Response.json(body) : answer(body, controller)
  })
  const result = await readAgentChatWatchedRun({ ledger, signal: controller.signal, onNewEvents: rows => delivered.push(...rows) })
  assert.deepEqual(calls, [
    ["GET", route, "1", "1", null, null, [], 1, 0],
    ...[0, cut].map(offset => ["GET", route + "/detail", "1", null, "2", String(offset), legacy ? [] : [journalLogId], 1, 0]),
  ])
  return { result, delivered, ledger }
}

for (const legacy of [false, true]) test("the watched gap applies one event split inside a UTF-8 scalar " +
  (legacy ? "without a journal" : "with an escaped journal"), async t => {
  const { result, delivered, ledger } = await watch(t, body => Response.json(body), legacy)
  assert.equal(result.restoreState, "attached")
  assert.equal(result.projection.status, "finished")
  assert.deepEqual(delivered, [finish])
  assert.deepEqual(ledger.events, [start, finish])
})

const edit = change => body => Response.json({ ...body, detail: { ...body.detail, ...change(body.detail) } })
for (const [label, answer] of [
  ["accepted only", body => Response.json(body, { status: 202 })],
  ["partial status", body => Response.json(body, { status: 206 })],
  ["transport error", body => Response.json(body, { status: 503 })],
  ["native refusal", body => Response.json({ ...body, ok: false, error: "event_not_found" })],
  ["error code", body => Response.json({ ...body, code: "busy" })],
  ["error information", body => Response.json({ ...body, errorInfo: {} })],
  ["reason", body => Response.json({ ...body, reason: "missing" })],
  ["another page", body => Response.json({ ...body, page: {} })],
  ["another head", body => Response.json({ ...body, state })],
  ["another run", body => Response.json({ ...body, runId: "other" })],
  ["another ref", edit(d => ({ ref: { ...d.ref, runId: "other" } }))],
  ["wrong sequence", edit(d => ({ ref: { ...d.ref, seq: 3 } }))],
  ["wrong journal", edit(d => ({ ref: { ...d.ref, journalLogId: "other" } }))],
  ["wrong version", edit(() => ({ v: 2 }))],
  ["wrong offset", edit(() => ({ offset: cut - 1 }))],
  ["changed digest", edit(() => ({ sha256: "a".repeat(64) }))],
  ["wrong byte count", edit(() => ({ totalBytes: data.length + 1 }))],
  ["no progress", edit(() => ({ nextOffset: cut }))],
  ["incomplete chunk", edit(() => ({ complete: false }))],
  ["wrong encoding", edit(() => ({ encoding: "utf8" }))],
  ["invalid base64", edit(() => ({ chunk: "???" }))],
  ["truncated bytes", edit(() => ({ chunk: "YQ==" }))],
  ["corrupt bytes", edit(() => ({ chunk: Buffer.alloc(data.length - cut).toString("base64") }))],
  ["invalid JSON", () => new Response("{")],
  ["timeout", () => { throw new DOMException("deadline", "TimeoutError") }],
  ["late reply", (body, controller) => { controller.abort(); return Response.json(body) }],
]) test("the watched gap preserves the applied prefix after " + label, async t => {
  const { result, delivered, ledger } = await watch(t, answer)
  assert.equal(result.ok, false)
  assert.equal(result.restoreState, label === "late reply" ? "superseded" : "reconnecting")
  assert.deepEqual(delivered, [])
  assert.deepEqual(ledger.events, [start])
})

test("detail refusal keeps the native reason and cannot expose injected bytes", async () => {
  const ref = { runId, seq: 2, journalLogId }
  const result = await getCodevalancheAgentRunEventDetail(ref, 0, async () =>
    Response.json({ requestId: "rq", runId, ok: false, error: "detail_identity_mismatch", detail: chunk(ref, 0) }, { status: 409 }))
  assert.deepEqual(result, { requestId: "rq", runId, ok: false, error: "detail_identity_mismatch" })
})

test("a start detail cannot append a foreign native binding even with a matching digest", async t => {
  let reply
  t.mock.method(globalThis, "fetch", async path => {
    const url = new URL(path, "http://fixture")
    assert.equal(url.pathname, url.searchParams.has("offset") ? route + "/detail" : route)
    return Response.json(url.searchParams.has("offset") ? reply.detail : reply.page)
  })
  for (const binding of [undefined, { journalLogId }, { journalLogId, runId }, { journalLogId, runId: "other" }, { journalLogId: "other", runId }]) {
    const event = { ...start, payload: { ...start.payload, ...(binding ? { nativeRunBinding: binding } : {}) } }
    const bytes = Buffer.from(JSON.stringify(event))
    const ref = { runId, seq: 1, ...(binding ? { journalLogId } : {}) }
    const gap = { reason: "detail_required", ref, bytes: bytes.length }
    const page = { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 1, complete: true, events: [], gap }
    const detail = { v: 1, ref, offset: 0, nextOffset: bytes.length, totalBytes: bytes.length, complete: true,
      sha256: createHash("sha256").update(bytes).digest("hex"), encoding: "base64", chunk: bytes.toString("base64") }
    reply = {
      page: { ok: true, runId, state: { ...state, status: "running", finishedAt: null }, page },
      detail: { ok: true, detail },
    }
    const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
    const delivered = []
    const result = await readAgentChatWatchedRun({ ledger, onNewEvents: rows => delivered.push(...rows) })
    const foreign = binding?.runId === "other" || binding?.journalLogId === "other"
    assert.equal(result.restoreState, foreign ? "reconnecting" : "attached")
    if (foreign) assert.equal(result.error, "desktop_agent_run_page_refused:detail_event_mismatch")
    assert.deepEqual(delivered, foreign ? [] : [event])
    assert.deepEqual(ledger.events, delivered)
  }
})

test("an inline start with a foreign native run cannot reach the watched ledger", async t => {
  let binding
  t.mock.method(globalThis, "fetch", async () => Response.json({
    ok: true, runId, state: { ...state, status: "running", finishedAt: null },
    page: { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 1, complete: true,
      events: [{ ...start, payload: { ...start.payload, nativeRunBinding: binding } }] },
  }))
  for (binding of [undefined, { journalLogId }, { journalLogId, runId }, { journalLogId, runId: "other" }]) {
    const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
    const delivered = []
    const result = await readAgentChatWatchedRun({ ledger, onNewEvents: rows => delivered.push(...rows) })
    const foreign = binding?.runId === "other"
    assert.equal(result.restoreState, foreign ? "reconnecting" : "attached")
    assert.equal(delivered.length, foreign ? 0 : 1)
    assert.deepEqual(ledger.events, delivered)
  }
})
