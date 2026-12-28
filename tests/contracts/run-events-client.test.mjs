import assert from "node:assert/strict"
import test from "node:test"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { readFileSync } from "node:fs"
import {
  getCodevalancheAgentRunEvents as whole, getCodevalancheAgentRunEventsSince as since,
  getCodevalancheAgentRunEventsPage as page, getCodevalancheAgentRunEventDetail as detail,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { parseCodevalancheAgentProtocolResponse as parse } from "../../lib/agent/codevalancheAgentProtocolParsers.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { readCodevalancheAgentStudioRunPages } from "../../lib/agent/codevalancheAgentStudioRunPagedRead.ts"
import { createCodevalancheAgentStudioRunEventLedger } from "../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import { CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS } from "../../lib/agent/codevalancheAgentRunEventsPage.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const runId = "r"
const envelope = { requestId: "id", ok: true, runId }
const row = { v: 1, runId, seq: 1, kind: "run.started", ts: "now", payload: {} }
const answer = (value, ok = true) => ({ ok, json: async () => value })
const invalid = { requestId: "unknown", ok: false, error: "invalid_agent_protocol_response" }

test("invalid cursors and sizes cannot request a different range", async () => {
  let calls = 0
  const send = async () => { calls++; return answer(envelope) }
  for (const cursor of [-1, 0.1, NaN, Number.MAX_SAFE_INTEGER + 1, "1"]) {
    assert.equal((await since(runId, cursor, send)).error, "after_seq_invalid")
    assert.equal((await page(runId, cursor, send, { pageSize: 1 })).error, "after_seq_invalid")
  }
  for (const size of [0, -1, 1.5, 129, Number.POSITIVE_INFINITY, "1", undefined]) {
    assert.equal((await page(runId, 0, send, { pageSize: size })).error, "page_size_invalid")
  }
  assert.equal(calls, 0)
})

test("whole, cursor and page calls use the native bounds, route and control option", async () => {
  const { eventReadPolicy } = await import("../../lib/agent/codevalancheEventReads.ts")
  assert.equal(eventReadPolicy.limits.pageSize.value, CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS)
  assert.equal(eventReadPolicy.limits.pageBytes.value, 256 * 1024)
  assert.equal(eventReadPolicy.limits.cursor.value, Number.MAX_SAFE_INTEGER)
  assert.equal(eventReadPolicy.deadlines.clientAttempt.value, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
  const route = agentMessageRoutes["runs.events"]
  const signal = new AbortController().signal
  const calls = []
  const send = async (path, init) => {
    assert.deepEqual(init, { method: route.method, cache: "no-store", signal })
    calls.push(path)
    return answer({ ...envelope, events: [row] })
  }
  assert.equal((await whole(runId, send, { signal })).events[0], row)
  await since(runId, Number.MAX_SAFE_INTEGER, send, { projection: "control", signal })
  await page(runId, 0, send, { pageSize: 128, projection: "control", signal })
  assert.deepEqual(calls, ["", "?afterSeq=9007199254740991&projection=control", "?afterSeq=0&pageVersion=1&pageSize=128&projection=control"]
    .map(query => route.path(runId) + query))
})

test("untrusted JSON cannot masquerade as protocol success or hide a real refusal", async () => {
  for (const value of [null, [], {}, "ok", { ok: 1 }, { ...envelope, requestId: 1 }, { ...envelope, runId: {} },
    { ...envelope, nextRunId: [] }, { ...envelope, state: [] }, { ...envelope, control: false },
    { ...envelope, events: [row, null] }, { ...envelope, error: "contradiction" }, { ok: false, error: {} }]) {
    assert.deepEqual(await parse(answer(value)), invalid)
  }
  assert.deepEqual(await parse(answer(envelope, false)), invalid)
  assert.deepEqual(await parse(new Response("{")), invalid)
  assert.deepEqual(await parse(answer({ ok: false, error: "page_size_invalid" }, false)),
    { requestId: "unknown", ok: false, error: "page_size_invalid" })
  const legacy = { ok: true, runId, extension: { extra: true }, events: [row] }
  assert.deepEqual(await parse(answer(legacy)), { ...legacy, requestId: "unknown" })
})

test("a reply for another run or an invalid sequence cannot establish a read", async () => {
  for (const fields of [{ runId: "other" }, { state: { runId: "other" } }, { control: { runId: "other" } },
    { state: { runId, status: "unregistered" } }, { events: [{ ...row, runId: "other" }] },
    { events: [{ ...row, seq: 1.5 }] }, { events: [{ ...row, kind: "" }] }]) {
    const send = async () => answer({ ...envelope, ...fields })
    assert.deepEqual(await whole(runId, send), invalid)
    assert.deepEqual(await since(runId, 0, send), invalid)
    assert.deepEqual(await page(runId, 0, send, { pageSize: 1 }), invalid)
  }
  assert.deepEqual(await detail({ runId, seq: 1 }, 0, async () => answer({ ...envelope, runId: "other" })), invalid)
})

test("a mismatched envelope cannot advance the Studio ledger, and page checks still own continuity", async () => {
  const first = { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 1, complete: true, events: [row] }
  const input = { ...envelope, page: first, state: { ...createEmptyCodevalancheChatKernelState(), runId, status: "running" }, nativeTerminalOutcome: "succeeded" }
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  const seen = []
  const invoke = extra => readCodevalancheAgentStudioRunPages({
    ledger, fetchImpl: async () => answer({ ...input, ...extra }), isCurrent: () => true,
    onNewEvents: events => seen.push(...events),
  })
  const other = await invoke({ runId: "other" })
  assert.equal(other.kind, "failed")
  assert.equal(other.response.error, invalid.error)
  assert.deepEqual(other.cursor, { receivedSeq: 0, appliedSeq: 0 })
  const gap = await invoke({ page: { ...first, events: [{ ...row, seq: 2 }] } })
  assert.equal(gap.kind, "refused")
  assert.equal(gap.error, "page_not_contiguous")
  assert.deepEqual(seen, [])
  assert.deepEqual(ledger.events, [])
  const valid = await invoke({})
  assert.equal(valid.kind, "head")
  assert.equal(valid.response.nativeTerminalOutcome, "succeeded")
  assert.deepEqual(valid.cursor, { receivedSeq: 1, appliedSeq: 1 })
  assert.deepEqual(seen, [row])
})

test("event reads refuse malformed scalar identifiers before constructing a path", async () => {
  const unexpected = () => assert.fail("invalid id reached the transport")
  for (const id of ["", "a\0", "\u007f", "\ud800", "😀".repeat(513)]) {
    const expected = { requestId: "unknown", ok: false, error: "run_id_invalid" }
    assert.deepEqual(await whole(id, unexpected), expected)
    assert.deepEqual(await since(id, 0, unexpected), expected)
    assert.deepEqual(await page(id, 0, unexpected, { pageSize: 1 }), expected)
    assert.deepEqual(await detail({ runId: id, seq: 1 }, 0, unexpected), expected)
    assert.equal((await detail({ runId, seq: 1, journalLogId: id }, 0, unexpected)).error, "detail_journal_log_id_invalid")
  }
})

test("detail parameters cannot request a different sequence or byte range", async () => {
  const unexpected = () => assert.fail("invalid parameter reached the transport")
  for (const invalid of [-1, 0.1, NaN, Number.MAX_SAFE_INTEGER + 1, Infinity, "1"]) {
    assert.equal((await detail({ runId, seq: invalid }, 0, unexpected)).error, "detail_seq_invalid")
    assert.equal((await detail({ runId, seq: 1 }, invalid, unexpected)).error, "detail_offset_invalid")
  }
  assert.equal((await detail({ runId, seq: 0 }, 0, unexpected)).error, "detail_seq_invalid")
})

test("detail identity and position are bound before exposing the answer to any reader", async () => {
  const ref = { runId, seq: 1, journalLogId: "log" }
  const chunk = { v: 1, ref, offset: 0, nextOffset: 1, complete: true, totalBytes: 1,
    sha256: "a".repeat(64), encoding: "base64", chunk: "eA==" }
  const get = value => detail(ref, 0, async () => answer({ ...envelope, detail: value }))
  for (const [value, error] of [
    [undefined, "detail_invalid"],
    [{ ...chunk, v: 2 }, "detail_version_unsupported"],
    [{ ...chunk, offset: 1 }, "detail_offset_mismatch"],
    [{ ...chunk, ref: { ...ref, seq: 2 } }, "detail_identity_mismatch"],
    [{ ...chunk, ref: { ...ref, journalLogId: "other" } }, "detail_identity_mismatch"],
    [{ ...chunk, chunk: [] }, "detail_chunk_invalid"],
    [{ ...chunk, complete: false }, "detail_end_mismatch"],
  ]) {
    const result = await get(value)
    assert.equal(result.ok, false)
    assert.equal(result.error, error)
    assert.equal(result.detail, undefined)
  }
  assert.deepEqual((await get(chunk)).detail, chunk)
  assert.equal((await detail(ref, 0, async () => answer({ ok: false, error: "busy" }, false))).error, "busy")
})

test("event detail accepts the full Unicode scalar budget for both ids and enforces the named gap", async () => {
  const { readCodevalancheAgentRunEventDetailChunk } = await import("../../lib/agent/codevalancheAgentRunEventsPage.ts")
  const id = "😀".repeat(512)
  const ref = { runId: id, seq: Number.MAX_SAFE_INTEGER, journalLogId: id }
  const chunk = { v: 1, ref, offset: 0, nextOffset: 1, complete: true, totalBytes: 1,
    sha256: "a".repeat(64), encoding: "base64", chunk: "eA==" }
  const result = await detail(ref, 0, async path => {
    const url = new URL(path, "https://event.invalid")
    assert.ok(url.pathname.includes(encodeURIComponent(id)))
    assert.equal(url.searchParams.get("journalLogId"), id)
    assert.equal(url.searchParams.get("seq"), String(ref.seq))
    return answer({ ok: true, runId: id, detail: chunk })
  })
  const gap = { reason: "detail_required", ref, bytes: 1 }
  const parsed = readCodevalancheAgentRunEventDetailChunk(result.detail, { gap, offset: 0 })
  assert.equal(parsed.ok, true)
  assert.deepEqual([...parsed.bytes], [120])
  assert.equal(readCodevalancheAgentRunEventDetailChunk(chunk, { gap: { ...gap, bytes: 2 }, offset: 0 }).error,
    "detail_size_mismatch")
  assert.equal(readCodevalancheAgentRunEventDetailChunk(chunk, { gap, offset: 0, sha256: "b".repeat(64) }).error,
    "detail_digest_changed")
})

test("compiled event envelopes keep scoped failures, version refusals and legacy event text distinct", async () => {
  const request = (body, status = 200) => whole(runId, async () => Response.json(body, { status }))
  const events = [{ ...row, payload: { text: "\ud83d" } }]
  const current = { ...envelope, runtimeTruth: {}, events, nativeTerminalOutcome: "stopped" }
  assert.deepEqual(await request(current), current)
  assert.deepEqual(await whole(runId, async () => answer({ ok: true, events })), { requestId: "unknown", ok: true, events })
  const failed = { ...envelope, ok: false, error: "after_seq_beyond_head" }
  assert.deepEqual(await request(failed), failed)
  const refusal = { ok: false, error: "page_version_unsupported", supportedPageVersions: [1] }
  assert.deepEqual(await request(refusal, 400), { ...refusal, requestId: "unknown" })
  for (const versions of [[], [2], [1, 1], 1]) {
    assert.deepEqual(await request({ ...refusal, supportedPageVersions: versions }, 400), invalid)
  }
  assert.deepEqual(await request(refusal), invalid)
  for (const change of [
    { runId: undefined }, { requestId: undefined }, { runtimeTruth: [] }, { events: undefined },
    { page: {} }, { nativeTerminalOutcome: "interrupted" }, { codevalancheRun: 1 },
  ]) assert.deepEqual(await request({ ...current, ...change }), invalid)
  assert.deepEqual(await request({ ...failed, events }), invalid)
  assert.deepEqual(await request({ ...failed, runId: "other" }), invalid)
})

test("every native event read mutation changes a projection or fails generation", async t => {
  const { runEventsOperation, renderEventReads } = await import("../../scripts/contracts/render-run-events.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const operation = "runs.events"
  const original = runEventsOperation(read)
  // The native page/control fragments are separate from the public HTTP envelope.
  const source = "contracts/agent-replies/runs.events.json"
  const native = JSON.parse(read(source))
  assert.deepEqual(original, native)
  const { pageResult, control } = native.policy.response
  assert.deepEqual(pageResult.oneOf.map(branch => branch.properties.ok.const), [true, false])
  assert.deepEqual(pageResult.oneOf.map(branch => branch.required), [["ok", "page"], ["ok", "error"]])
  assert.equal(control.type, "object")
  const rows = pageResult.oneOf[0].properties.page.properties.events
  assert.equal(rows.maxItems, native.policy.limits.pageSize.value)
  assert.equal(rows.items.$type, "CodevalancheAgentEvent")
  for (const [label, change] of [
    ["HTTP status", p => { p.envelope.success.status = 206 }],
    ["failed identity", p => { p.envelope.failed.body.required.pop() }],
    ["version", p => { p.envelope.refused.body.properties.supportedPageVersions.items.const++ }],
    ["row shape", p => { p.envelope.success.body.properties.events.items.type = "number" }],
    ["failure flag", p => { p.pageResult.oneOf[1].properties.ok.const = true }],
    ["page version", (_, p) => { p.v.const += 1 }],
    ["row limit", (_, p) => { p.events.maxItems += 1 }],
    ["row type", (_, p) => { p.events.items.$type = "OtherEvent" }],
    ["control", p => { p.control.type = "array" }],
  ]) {
    const changed = structuredClone(native)
    const response = changed.policy.response
    change(response, response.pageResult.oneOf[0].properties.page.properties)
    assert.notDeepEqual(changed, native, label)
    assert.throws(() => renderEventReads(runEventsOperation(file =>
      file === source ? JSON.stringify(changed) : read(file))),
    { message: /^(?:Unsupported event read declaration|Invalid native reply projection runs\.events)$/u }, label)
  }
  const { runEventDetailOperation } = await import("../../scripts/contracts/render-event-detail.mjs")
  const inconsistent = structuredClone(native)
  inconsistent.policy.limits.pageBytes.value -= 1
  assert.throws(() => runEventDetailOperation(file =>
    file === source ? JSON.stringify(inconsistent) : read(file)),
  /Inconsistent event detail and page declarations/u)
  const client = read("lib/agent/codevalancheEventReads.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations[operation]
  const projection = op => {
    const { policy, ...publicWire } = op
    return { client: renderEventReads(op), wire: publicWire }
  }
  const expected = { client, wire }
  assert.deepEqual(projection(original), expected)
  const cases = planMutations(operation, original)
  const refused = []
  for (const item of cases) {
    let candidate
    const changed = mutateDeclaration(original, item)
    try { candidate = projection(changed) } catch (error) {
      assert.match(error.message, /^Unsupported event read declaration$/u, item.id)
      refused.push(item.id)
      continue
    }
    assert.notDeepEqual(candidate, expected, item.id)
  }
  assert.deepEqual(projection(runEventsOperation(read)), expected)
  t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
})
