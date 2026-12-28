import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import {
  lookupCodevalancheAgentSendReceipt as lookup, parseCodevalancheAgentReceivedSendReceipt as parse,
  getCodevalancheAgentRunHistory as history,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { parseCodevalancheAgentRunHistoryResponse as parseHistory } from "../../lib/agent/codevalancheAgentProtocolParsers.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS } from "../../lib/agent/codevalancheAgentSendReceiptDeadline.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const scope = { admissionKey: "key", workspaceId: "workspace", workspaceRoot: "root", conversationId: "conversation", incidentId: "i" }
const accepted = { ...scope, received: true, status: "accepted", ok: true, runId: "r", claimSeq: null, terminalSeq: null }
const answer = (value, ok = true) => ({ ok, json: async () => value })

test("receipt lookup guards the scope and Unicode limits before dispatch", async () => {
  const signal = new AbortController().signal
  let calls = 0
  const fetchImpl = async () => { calls++; return answer(accepted) }
  for (const fields of [{ admissionKey: "a+" }, { workspaceId: "" }, { conversationId: "c?".repeat(10) },
    { workspaceRoot: "" }, { workspaceRoot: "\udfff" }, { workspaceRoot: " " }, { workspaceRoot: "😀".repeat(1025) }]) {
    assert.equal(await lookup({ ...scope, ...fields }, fetchImpl, signal), null)
  }
  assert.equal(await lookup(scope, fetchImpl, AbortSignal.abort()), null)
  assert.equal(calls, 0)
  const { incidentId, ...body } = { ...scope, workspaceRoot: "😀".repeat(1024) }
  const route = agentMessageRoutes["admissions.receipt"]
  assert.deepEqual(await lookup({ ...body, incidentId }, async (url, init) => {
    assert.equal(url, route.path)
    assert.equal(init.method, route.method)
    assert.equal(init.cache, "no-store")
    assert.equal(init.signal, signal)
    assert.deepEqual(JSON.parse(init.body), body)
    return answer({ ...accepted, ...body })
  }, signal), { runId: "r", phase: "unclaimed" })
})

test("legacy stream receipts still work and damaged evidence cannot establish a phase", async () => {
  const { workspaceRoot, ok, status, claimSeq, terminalSeq, ...old } = accepted
  const signal = new AbortController().signal
  assert.equal(parse({ ...accepted, workspaceRoot: "e:\\Repo" }, { ...scope, workspaceRoot: "E:/repo/" }).phase, "unclaimed")
  // A folder opened through a link: the engine names the registered folder it leads to.
  const registered = { ...accepted, workspaceRoot: "/projects/registered" }
  const linked = { ...scope, workspaceRoot: "/home/link" }
  assert.deepEqual(parse(registered, linked), { runId: "r", phase: "unclaimed" })
  assert.deepEqual(await lookup(linked, async () => answer(registered), signal), { runId: "r", phase: "unclaimed" })
  assert.equal(parse({ ...registered, workspaceId: "x" }, linked), null)
  assert.deepEqual(parse(old, scope), { runId: "r", phase: "unknown" })
  assert.equal((await lookup(scope, async () => answer({ ...old, ok, status, claimSeq, terminalSeq }), signal)).phase, "unclaimed")
  assert.equal(parse({ ...accepted, claimSeq: 2 }, scope).phase, "claimed")
  assert.equal(parse({ ...accepted, claimSeq: 2, terminalSeq: 3 }, scope).phase, "terminal")
  for (const key of ["scheduledSeq", "claimSeq", "deliveredSeq", "terminalSeq", "stopRequestedSeq", "stopConfirmedSeq"]) {
    for (const invalid of [-1, 0, "4", 2.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(parse({ ...accepted, claimSeq: 2, terminalSeq: 3, [key]: invalid }, scope).phase, "unknown")
    }
  }
  for (const fields of [{ workspaceRoot: 2 }, { workspaceRoot: " " }, { workspaceId: "x" }, { incidentId: "x" },
    { conversationId: "x" }, { admissionKey: "x" }, { ok: false }, { status: "pending" }, { received: false },
    { error: "conflict" }, { runId: " " }]) assert.equal(parse({ ...accepted, ...fields }, scope), null)
  for (const value of [old, { ...accepted, status: "not_found" }, [], "x", null]) {
    assert.equal(await lookup(scope, async () => answer(value), signal), null)
  }
  assert.equal(await lookup(scope, async () => answer(accepted, false), signal), null)
  // Not an absent receipt: the Studio lookup catches it and leaves the send unconfirmed.
  await assert.rejects(lookup(scope, async () => new Response("{"), signal), SyntaxError)
  const controller = new AbortController()
  assert.equal(await lookup(scope, async () => ({ ok: true, json: async () => { controller.abort(); return accepted } }), controller.signal), null)
})

test("history respects both scalar limits and preserves the encoded query", async () => {
  const fetchImpl = async () => assert.fail("out-of-range query dispatched")
  for (const fields of [{ workspaceRoot: "😀".repeat(4097) }, { capabilityId: "😀".repeat(513) }, { workspaceRoot: "\ud800" }, { capabilityId: 1 }]) {
    assert.deepEqual(await history({ ...fields, fetchImpl }), { ok: false, runs: [], error: "run_history_query_invalid" })
  }
  const root = "😀".repeat(4096)
  const id = "a&=+".repeat(128)
  const route = agentMessageRoutes["runs.list"]
  const result = await history({ workspaceRoot: " " + root, capabilityId: id + " ", fetchImpl: async (url, options) => {
    assert.equal(url, route.path + "?workspaceRoot=" + encodeURIComponent(root) + "&capabilityId=" + encodeURIComponent(id))
    assert.deepEqual(options, { method: route.method, cache: "no-store" })
    return answer({ ok: true, runs: [] })
  } })
  assert.deepEqual(result, { ok: true, runs: [], error: undefined })
})

test("history refuses a partial list or contradictory success and bounds counts on older rows", async () => {
  const row = { runId: "r" }
  const invalid = { ok: false, runs: [], error: "invalid_agent_run_history_response" }
  for (const body of [null, [], { ok: true }, { ok: true, runs: 1 }, { runs: [] },
    { ok: true, runs: [{ ...row, status: "new-status" }] }]) assert.deepEqual(await parseHistory(answer(body)), invalid)
  assert.deepEqual(await parseHistory(new Response("{")), invalid)
  assert.deepEqual(await parseHistory(answer({ ok: true, runs: [row] }, false)), invalid)
  assert.deepEqual(await parseHistory(answer({ ok: false, error: "denied", runs: [row] }, false)),
    { ok: false, runs: [], error: "denied" })
  const { ok, runs: [legacy, item] } = await history(async () => answer({ ok: true, runs: [row, {
    runId: "r2", status: "running", nativeRunStatus: "invalid", diffDecisionResult: "invalid",
    eventCount: 2.1, changedPathCount: -1, lastSeq: Number.MAX_SAFE_INTEGER + 1, proofClaimCounts: { verified: 2, unknown: -1 },
  }] }))
  assert.equal(ok, true)
  assert.equal(legacy.status, "idle")
  assert.deepEqual(await parseHistory(answer({ ok: true, runs: [row, {}] })), { ...invalid, runs: [legacy] })
  assert.equal(item.status, "running")
  assert.equal(item.nativeRunStatus, undefined)
  assert.equal(item.diffDecisionResult, null)
  assert.deepEqual([item.eventCount, item.changedPathCount, item.lastSeq, item.proofClaimCounts.verified, item.proofClaimCounts.unknown], [0, 0, 0, 2, 0])
})

test("history needs a complete response before it can replace the page", async () => {
  const reply = (status, body) => parseHistory({ ...answer(body, status >= 200 && status < 300), status })
  const invalid = { ok: false, runs: [], error: "invalid_agent_run_history_response" }
  const page = { ok: true, runs: [] }
  assert.equal((await reply(200, page)).ok, true)
  assert.deepEqual(await reply(206, page), invalid)
  assert.deepEqual(await reply(200, { ...page, issues: [] }), invalid)
  const mixed = await reply(200, { ...page, runs: [
    { runId: "before" }, { runId: "bad", conversationId: 7 }, { runId: "after", status: null },
  ] })
  assert.equal(mixed.ok, false)
  assert.deepEqual(mixed.runs.map(row => row.runId), ["before", "after"])
})

test("history distinguishes native refusals from invalid responses", async () => {
  const reply = (status, body) => parseHistory({ ...answer(body, false), status })
  const invalid = { ok: false, runs: [], error: "invalid_agent_run_history_response" }
  const issue = { code: "invalid_type", path: [], message: "test" }
  const query = { ok: false, error: "run_history_query_invalid", issues: Array(20).fill(issue) }
  assert.deepEqual(await reply(400, query), { ...invalid, error: query.error })
  for (const fields of [{ issues: null }, { issues: [...query.issues, issue] }, { runs: [] }, { error: "other" }]) {
    assert.deepEqual(await reply(400, { ...query, ...fields }), invalid)
  }
  const failure = { ok: false, error: "failed", runs: [] }
  assert.deepEqual(await reply(500, failure), failure)
  for (const fields of [{ ok: true }, { runs: null }, { runs: [{ runId: "r" }] }]) {
    assert.deepEqual(await reply(500, { ...failure, ...fields }), invalid)
  }
})

test("history projection fails if the native responder changes its page or refusal", async () => {
  const { protocolReads, renderProtocolReads } = await import("../../scripts/contracts/render-protocol-reads.mjs")
  const dir = "desktop/native/rust/codevalanche-agent-runtime/src/http/runs/"
  const mutate = (name, before, after) => {
    const file = dir + name
    const text = read(file)
    const changed = text.replace(before, after)
    assert.notEqual(changed, text, before)
    return path => path === file ? changed : read(path)
  }
  for (const [file, before, after] of [
    ["listing.rs", "history_contract::page(&rows, shadows.as_deref())", "history_contract::page(&[], shadows.as_deref())"],
    ["listing.rs", 'rows.push(row["item"].clone())', 'rows.push(row.clone())'],
    ["listing.rs", "unwrap_or_else(history_contract::failure)", "unwrap_or_else(other)"],
    ["listing.rs", 'history_contract::invalid_query(&parsed["body"])', 'history_contract::invalid_query(&parsed["data"])'],
    ["listing.rs", '"error":error.message,"runs":[]', '"error":error.message,"runs":null'],
    ["history.rs", '"runId": first["runId"]', '"runId": first["id"]'],
    ["history.rs", '"conversationId": non_empty', '"conversation": non_empty'],
    ["edge.rs", 'body["issues"] = json!(issues)', 'body["issues"] = json!([])'],
    ["edge.rs", ".take(MAX_ISSUES)", ".take(999)"],
  ]) {
    const input = mutate(file, before, after)
    assert.throws(() => protocolReads(input), /Unsupported native history response/u, before)
  }
  const source = "contracts/agent-replies/runs.list.json"
  const original = JSON.parse(read(source))
  const start = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations["runs.start"]
  const fromNative = change => {
    const declaration = structuredClone(original)
    change(declaration.policy.response)
    let reads = 0
    const ops = protocolReads(path => {
      if (path !== source) return read(path)
      reads++
      return JSON.stringify(declaration)
    })
    assert.equal(reads, 1)
    assert.equal(JSON.stringify(ops["runs.list"]), JSON.stringify(declaration))
    return ops
  }
  const render = ops => renderProtocolReads(ops, start, read)
  const expected = read("lib/agent/codevalancheProtocolReads.ts")
  assert.equal(render(fromNative(() => {})), expected)
  for (const change of [
    ({ success }) => {
      success.properties.items = success.properties.runs
      delete success.properties.runs
    },
    ({ success }) => { success.status = 206 },
  ]) {
    const changed = fromNative(change)
    assert.throws(() => render(changed), { message: "Unsupported protocol read declaration" })
  }
  assert.equal(original.policy.response.invalidQuery.properties.issues.maxItems, 20)
  const changed = fromNative(({ invalidQuery }) => { invalidQuery.properties.issues.maxItems = 21 })
  assert.equal(changed["runs.list"].policy.response.invalidQuery.properties.issues.maxItems, 21)
  assert.notEqual(render(changed), expected)
})

test("history and receipt deadlines retain the local read and stop budgets", async () => {
  const { historyPolicy, receiptPolicy } = await import("../../lib/agent/codevalancheProtocolReads.ts")
  assert.equal(historyPolicy.deadlines.clientAttempt.value, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
  assert.equal(receiptPolicy.deadlines.clientAttempt.value, CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS)
  assert.equal(CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS, 10000)
  assert.equal(receiptPolicy.deadlines.pendingStop.value, 2500)
})

test("both protocol read projections detect changes in their declarations", async t => {
  const { protocolReads, renderProtocolReads } = await import("../../scripts/contracts/render-protocol-reads.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const ops = protocolReads(read)
  assert.equal(JSON.stringify(ops["runs.list"]), JSON.stringify(JSON.parse(read("contracts/agent-replies/runs.list.json"))))
  const client = read("lib/agent/codevalancheProtocolReads.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations
  for (const operation of Object.keys(ops)) {
    const projection = op => {
      const { policy, ...publicWire } = op
      return { client: renderProtocolReads({ ...ops, [operation]: op }, wire["runs.start"], read), wire: publicWire }
    }
    const expected = { client, wire: wire[operation] }
    assert.deepEqual(projection(ops[operation]), expected)
    const cases = planMutations(operation, ops[operation])
    const refused = []
    for (const item of cases) {
      let candidate
      const changed = mutateDeclaration(ops[operation], item)
      try { candidate = projection(changed) } catch (error) {
        // A changed minimum also breaks the native Send frame's shared receipt.
        const sharedMinimum = /^admissions\.receipt:limit\/response\/properties\/\w+Seq\/minimum$/u.test(item.id)
        assert.equal(error.message, sharedMinimum ? "Unsupported native send admission" : "Unsupported protocol read declaration", item.id)
        refused.push(item.id)
        continue
      }
      assert.notDeepEqual(candidate, expected, item.id)
    }
    assert.deepEqual(projection(protocolReads(read)[operation]), expected)
    t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
  }
})

test("partial history keeps valid rows on both sides and cannot evict an existing run", async () => {
  const { fetchCodevalancheAgentStudioRunHistory } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")
  const readRows = runs => fetchCodevalancheAgentStudioRunHistory({ fetchImpl: async () => answer({ ok: true, runs }) })
  const before = { runId: "before", lastSeq: 3, conversationId: "same" }
  const after = { runId: "after", lastSeq: 2, conversationId: "same" }
  const partial = await readRows([before, null, { runId: "known", status: "unrecognized" }, after])
  assert.equal(partial.ok, false)
  assert.equal(partial.error, "invalid_agent_run_history_response")
  assert.deepEqual(partial.runs.map(r => r.runId), ["before", "after"])
  const { mergeRunHistoryRead } = await import("../../lib/agent/codevalancheAgentStudioHistoryMerge.ts")
  const previous = await readRows([{ ...before, lastSeq: 5 }, { ...after, runId: "known" }])
  const merge = ok => mergeRunHistoryRead(previous.runs, partial.runs, new Set(), "same", ok)
  const ids = rows => rows.map(row => row.runId).sort()
  assert.deepEqual(ids(merge(false)), ["after", "before", "known"])
  assert.equal(merge(false).find(r => r.runId === "before").lastSeq, 5)
  assert.deepEqual(ids(merge(true)), ["after", "before"])
  const published = new Set(["known"])
  assert.deepEqual(ids(mergeRunHistoryRead(previous.runs, partial.runs, published, "same", true)), ["after", "before", "known"])
})

test("damaged history identities cannot be interpreted as unscoped legacy rows", async () => {
  for (const field of ["workspaceId", "conversationId", "workspaceRoot", "workspaceRootRef"]) {
    const reply = await parseHistory(answer({ ok: true, runs: [
      { runId: "other", [field]: 41 }, { runId: "absent" }, { runId: "legacy", [field]: null },
    ] }))
    assert.equal(reply.ok, false, field)
    assert.deepEqual(reply.runs.map(r => r.runId), ["absent", "legacy"])
  }
})

test("a partial read cannot retract files already confirmed by the engine", async () => {
  const { mergeRunHistoryRead } = await import("../../lib/agent/codevalancheAgentStudioHistoryMerge.ts")
  const confirmedAttachments = [{ id: "file", batchId: "batch" }]
  const current = { runId: "r", conversationId: "c", lastSeq: 3 }
  const previous = await parseHistory(answer({ ok: true, runs: [{ ...current, confirmedAttachments }] }))
  for (const seq of [2, 3, 4]) {
    const read = await parseHistory(answer({ ok: true, runs: [{ ...current, lastSeq: seq }, {}] }))
    const [merged] = mergeRunHistoryRead(previous.runs, read.runs, new Set(), "c", read.ok)
    assert.deepEqual(merged.confirmedAttachments, confirmedAttachments)
    assert.equal(merged.lastSeq, Math.max(3, seq))
  }
  const complete = await parseHistory(answer({ ok: true, runs: [current] }))
  const [fresh] = mergeRunHistoryRead(previous.runs, complete.runs, new Set(), "c", complete.ok)
  assert.equal(fresh.confirmedAttachments, undefined)
})

const scopedRun = (conversationId, lastSeq, confirmed = false) => ({
  workspaceId: "w", runId: "shared", conversationId, lastSeq,
  ...(confirmed ? { confirmedAttachments: [{ id: "file-" + conversationId, batchId: "batch" }] } : {}),
})
const historyPage = runs => parseHistory(answer({ ok: true, runs }))

for (const [from, to, seq] of [["a", "b", 4], ["b", "a", 3], ["a", "b", 2]]) {
  test("a partial history keeps files in " + from + " when " + to + " reuses the run id at " + seq, async () => {
    const { mergeRunHistoryRead } = await import("../../lib/agent/codevalancheAgentStudioHistoryMerge.ts")
    const previous = await historyPage([scopedRun(from, 3, true)])
    const page = await historyPage([scopedRun(to, seq), {}])
    assert.equal(page.ok, false)
    const result = mergeRunHistoryRead(previous.runs, page.runs, new Set(), to, page.ok)
    const incoming = result.find(row => row.conversationId === to)
    assert.equal(incoming?.confirmedAttachments, undefined)
    assert.equal(incoming?.lastSeq, seq)
    assert.deepEqual(result.find(row => row.conversationId === from), previous.runs[0])
    assert.equal(result.length, 2)
  })
}

test("a complete history evicts only omitted rows in the selected conversation", async () => {
  const { mergeRunHistoryRead } = await import("../../lib/agent/codevalancheAgentStudioHistoryMerge.ts")
  const page = await historyPage([scopedRun("a", 3, true), scopedRun("b", 2)])
  assert.equal(page.ok, true)
  const current = mergeRunHistoryRead([], page.runs, new Set(), "a", page.ok)
  assert.equal(current.length, 2)
  assert.deepEqual(mergeRunHistoryRead(current, [], new Set(), "b", true), [page.runs[0]])
  assert.deepEqual(mergeRunHistoryRead(current, [page.runs[1]], new Set(), "b", true), current)
})

test("legacy history inherits a unique scope but cannot choose between two known owners", async () => {
  const { mergeRunHistoryRead } = await import("../../lib/agent/codevalancheAgentStudioHistoryMerge.ts")
  const { runs } = await historyPage([scopedRun("a", 3, true), scopedRun("b", 2)])
  const legacy = await historyPage([scopedRun(null, 4)])
  const [updated] = mergeRunHistoryRead([runs[0]], legacy.runs, new Set(), "b", false)
  assert.equal(updated.conversationId, "a")
  assert.equal(updated.lastSeq, 4)
  assert.deepEqual(updated.confirmedAttachments, runs[0].confirmedAttachments)
  for (const complete of [true, false]) {
    const result = mergeRunHistoryRead(runs, legacy.runs, new Set(), "b", complete)
    assert.deepEqual(result.find(row => row.conversationId === "a"), runs[0])
    assert.deepEqual(result.find(row => row.conversationId === "b"), runs[1])
  }
})

test("publishing a run preserves other conversations even when their sequence is higher", async () => {
  const { mergePublishedRunHistoryItem } = await import("../../lib/agent/codevalancheAgentStudioHistoryMerge.ts")
  const { runs } = await historyPage([scopedRun("a", 3, true), scopedRun("b", 2), scopedRun("a", 4)])
  const published = mergePublishedRunHistoryItem([runs[0]], runs[1])
  assert.equal(published.length, 2)
  assert.deepEqual(published.find(row => row.conversationId === "b"), runs[1])
  const updated = mergePublishedRunHistoryItem(published, runs[2])
  assert.equal(updated.length, 2)
  assert.deepEqual(updated.find(row => row.conversationId === "a").confirmedAttachments, runs[0].confirmedAttachments)
  assert.equal(mergePublishedRunHistoryItem(updated, runs[0]), null)
})
