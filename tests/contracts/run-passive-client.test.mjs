import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { STUDIO_REQUEST_TIMEOUT_MS } from "../../lib/client-runtime/studioRequest.ts"
import { recoveryPolicy } from "../../lib/agent/codevalancheRunRecoveryRead.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const load = () => import("../../lib/agent/codevalanchePassiveReads.ts")
const state = { runId: "r", status: "finished", workspace: { id: "ws", conversationId: "c" } }
const body = { ok: true, runId: "r", state }
const row = { runId: "r", origin: "conversation", status: "running", liveness: "live", summary: "Running",
  cancelRequested: false, lastTs: "", lastSeq: 1, activeChildCount: 0, childCount: 0, needsAttention: null }

test("state evidence is for one exact run on successful transport only", async () => {
  const { runState } = await load()
  assert.equal(runState(true, body, "r"), state)
  assert.equal(runState(false, body, "r"), null)
  for (const bad of [null, [], {}, { ...body, ok: 1 }, { ...body, error: "failed" },
    { ...body, runId: "s" }, { ...body, state: [] }, { ...body, state: { runId: "s" } },
    { ...body, state: {} }, { ok: true, state }, { ...body, state: { ...state, workspace: { id: [] } } }]) {
    assert.equal(runState(true, bad, "r"), null)
  }
  for (const id of ["", "a\0", "\ud800", "x".repeat(513)]) {
    assert.equal(runState(true, { ok: true, runId: id, state: { runId: id } }, id), null)
  }
})

test("legacy status notices allow missing identities but never contradictory identities or workspace", async () => {
  const { noticeStatus } = await load()
  const scope = { runId: "r", workspaceId: "ws", conversationId: "c" }
  const old = { ok: true, state: { status: "failed" } }
  assert.equal(noticeStatus(true, old, scope), "failed")
  assert.equal(noticeStatus(true, body, scope), "finished")
  assert.equal(noticeStatus(false, old, scope), undefined)
  for (const bad of [{ ...body, runId: null }, { ...body, runId: "s" }, { ...old, ok: false },
    { ...old, state: { runId: "s", status: "failed" } }, { ...old, state: { status: "finished", workspace: { id: "other" } } },
    { ...old, state: { status: "finished", workspace: { conversationId: "other" } } }]) {
    assert.equal(noticeStatus(true, bad, scope), undefined)
  }
})

test("running list never confirms completeness with corrupt rows or duplicate ids", async () => {
  const { runningAnswer } = await load()
  const hint = { tenantId: "a", userId: "b", revision: null }
  const answer = { ok: true, runs: [row], serverNowMs: 42, coordinatorSummaryHint: hint }
  assert.deepEqual(runningAnswer(answer), answer)
  assert.equal(runningAnswer({ ok: true, runs: [] }).ok, true)
  assert.equal(runningAnswer({ ok: false, runs: [], error: "busy" }).error, "busy")
  for (const invalid of [null, [], {}, { ok: true }, { runs: [] }, { ok: false, runs: [] },
    { ...answer, runs: {} }, { ...answer, error: true }, { ...answer, serverNowMs: Infinity },
    { ...answer, coordinatorSummaryHint: { ...hint, revision: 1 } }, { ...answer, runs: [row, row] }]) {
    assert.equal(runningAnswer(invalid).ok, false)
  }
  for (const bad of [null, "r", {}, { runId: "s" }, ...Object.entries({
    liveness: "x", origin: "x", status: "", runId: "", summary: [], cancelRequested: 1, workspaceId: {},
    activeChildCount: -1, lastSeq: -1, needsAttention: true, conversationId: 7, attentionRevision: "x",
  }).map(([key, value]) => ({ ...row, runId: "s", [key]: value }))]) {
    assert.equal(runningAnswer({ ok: true, runs: [row, bad] }).ok, false)
  }
})

test("running polls keep neighboring legacy rows but reject invalid activity, provider, counts or status", async () => {
  const { runningAnswer } = await load()
  const current = { ...row, runId: "current", runProviderDriverId: "codex", runModelId: "model",
    currentActivity: { kind: "read", target: "src" }, planStepsDone: 3, planStepsTotal: 4 }
  const neighbor = { ...row, runId: "end", currentActivity: null }
  const poll = change => runningAnswer({ ok: true, runs: [row, { ...current, ...change }, neighbor] })
  assert.equal(poll({}).ok, true)
  for (const change of [
    { status: "unrecognized" }, { activeChildCount: 1 }, { planStepsDone: 5 },
    { runProviderDriverId: 7 }, { runModelId: [] }, { currentActivity: "read" },
    { currentActivity: { kind: "future" } }, { currentActivity: { kind: "tool", toolName: {} } },
  ]) {
    const result = poll(change)
    assert.equal(result.ok, false, JSON.stringify(change))
    assert.deepEqual(result.partial, [row, neighbor])
  }
})

test("partial polls expose only unambiguous rows while keeping the failure signal", async () => {
  const { runningAnswer } = await load()
  const second = { ...row, runId: "s" }
  const broken = runningAnswer({ ok: true, runs: [second, null, row, { ...row, lastSeq: 4 }] })
  assert.equal(broken.ok, false)
  assert.deepEqual(broken.partial, [second])
  assert.equal(runningAnswer({ ok: false, runs: [second] }).partial, undefined)
  assert.equal(runningAnswer({ ok: true, runs: [second], serverNowMs: "bad" }).partial, undefined)
})

test("listed native approvals after a decided diff keep their attention identity in Studio", async () => {
  const { runningAnswer } = await load()
  const pending = Object.freeze({ ...row, status: "waiting_approval", needsAttention: "approval",
    attentionId: "approval_a", attentionRevision: 7, attentionCount: 2 })
  const expected = { ...pending, status: "running" }
  const neighbor = { ...row, runId: "next" }
  const result = runningAnswer({ ok: true, runs: [pending, neighbor] })
  assert.equal(result.ok, true)
  assert.deepEqual(result.runs, [expected, neighbor])
  const partial = runningAnswer({ ok: true, runs: [pending, { ...neighbor, status: "unknown" }] })
  assert.equal(partial.ok, false)
  assert.deepEqual(partial.partial, [expected])
  const duplicate = runningAnswer({ ok: true, runs: [pending, row] })
  assert.equal(duplicate.ok, false)
  assert.deepEqual(duplicate.partial, [])
  assert.equal(runningAnswer({ ok: true, runs: [{ ...pending, attentionRevision: -1 }] }).ok, false)
})

test("legacy waiting_user only projects as a question with explicit question attention", async () => {
  const { runningAnswer } = await load()
  const question = { ...row, status: "waiting_user", needsAttention: "question", attentionId: "rq" }
  assert.deepEqual(runningAnswer({ ok: true, runs: [question] }).runs, [{ ...question, status: "waiting_user_input" }])
  for (const needsAttention of [null, "approval", "other"]) {
    assert.equal(runningAnswer({ ok: true, runs: [{ ...question, needsAttention }] }).ok, false)
  }
})

async function observeLive(frame) {
  const { observeCodevalancheAgentRunningWorkStream } = await import("../../lib/agent/codevalancheAgentProtocolStreamClient.ts")
  const published = []
  const result = await observeCodevalancheAgentRunningWorkStream({
    signal: new AbortController().signal,
    fetchImpl: async (url, init) => {
      assert.equal(url, "/api/codevalanche-desktop/agent/live/stream")
      assert.equal(init?.method, "GET")
      return new Response("event: " + frame.kind + "\ndata: " + JSON.stringify(frame) + "\n\n",
        { headers: { "content-type": "text/event-stream" } })
    },
    onFrame(value) { published.push(value); return "accepted" },
  })
  return { published, result: result.kind }
}

const compactRow = { runId: "run_a", status: "running", liveness: "live", origin: "conversation" }
const snapshot = { kind: "snapshot", epoch: "boot", seq: 4, rows: [compactRow], serverNowMs: 500 }
const delta = { kind: "delta", epoch: "boot", seq: 5, changed: [], deleted: ["run_a"] }

test("live native rows project approvals like polls without losing compact snapshots or explicit hint resets", async () => {
  for (const frame of [snapshot, delta, { ...delta, runOrder: [], coordinatorSummaryHint: null }]) {
    assert.deepEqual(await observeLive(frame), { published: [frame], result: "closed" })
  }
  const approval = { ...row, status: "waiting_approval", needsAttention: "approval", attentionId: "ap", attentionRevision: 7 }
  const projected = { ...approval, status: "running" }
  const { detailedRunningFrame } = await load()
  assert.equal(detailedRunningFrame(snapshot), false)
  assert.equal(detailedRunningFrame({ ...delta, changed: [projected, compactRow] }), false)
  assert.equal(detailedRunningFrame({ ...delta, changed: [projected] }), true)
  for (const [frame, key] of [[snapshot, "rows"], [delta, "changed"]]) {
    assert.deepEqual(await observeLive({ ...frame, [key]: [approval] }),
      { published: [{ ...frame, [key]: [projected] }], result: "closed" })
  }
})

test("live frames never publish an invalid row, duplicate identity, malformed hint or clock", async () => {
  for (const change of [{ runId: "\ud800" }, { runId: "a\0" }, { status: "unknown" }, { summary: [] },
    { lastSeq: -1 }, { needsAttention: "unrecognized" }, { activeChildCount: 1 }, { currentActivity: { kind: "future" } }]) {
    for (const [frame, key] of [[snapshot, "rows"], [delta, "changed"]]) {
      assert.deepEqual(await observeLive({ ...frame, [key]: [{ ...row, ...change }] }),
        { published: [], result: "lagged" }, JSON.stringify(change))
    }
  }
  for (const frame of [{ ...snapshot, rows: [row, row] }, { ...delta, changed: [row, row] },
    { ...snapshot, coordinatorSummaryHint: [] }, { ...delta, coordinatorSummaryHint: { revision: 1 } },
    { ...snapshot, serverNowMs: 2.5 }, { ...delta, serverNowMs: null }]) {
    assert.deepEqual(await observeLive(frame), { published: [], result: "lagged" })
  }
})

test("live deltas cannot both change and remove a run or contradict a supplied full order", async () => {
  for (const change of [{ changed: [compactRow] }, { deleted: [""] }, { deleted: ["a", "a"] },
    { runOrder: ["run_a"] }, { runOrder: ["x", "x"] }, { runOrder: ["x"], changed: [row] }]) {
    assert.deepEqual(await observeLive({ ...delta, ...change }), { published: [], result: "lagged" })
  }
  const frame = { ...delta, changed: [row], runOrder: ["x", row.runId] }
  assert.deepEqual(await observeLive(frame), { published: [frame], result: "closed" })
})

test("passive read deadlines and id budget match existing owners", async () => {
  const { statePolicy, runningPolicy } = await load()
  assert.equal(statePolicy.limits.runId.value, recoveryPolicy.limits.runId.value)
  assert.equal(statePolicy.deadlines.inspection.value, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
  assert.equal(statePolicy.deadlines.review.value, 60000)
  assert.equal(statePolicy.deadlines.notice.value, STUDIO_REQUEST_TIMEOUT_MS)
  assert.equal(runningPolicy.deadlines.clientAttempt.value, STUDIO_REQUEST_TIMEOUT_MS)
  assert.equal(runningPolicy.unchanged, 304)
})

test("passive operation projections detect changes in their declarations", async t => {
  const { passiveOperations, renderPassiveReads } = await import("../../scripts/contracts/render-run-passive.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const fromNative = () => {
    const source = "contracts/agent-replies/runs.read.json"
    const text = read(source)
    let reads = 0
    const ops = passiveOperations(file => {
      if (file !== source) return read(file)
      reads++
      return text
    })
    assert.equal(reads, 1)
    assert.equal(JSON.stringify(ops["runs.read"]), JSON.stringify(JSON.parse(text)))
    assert.deepEqual(ops["runs.running"], JSON.parse(read("contracts/agent-replies/runs.running.json")))
    return ops
  }
  const ops = fromNative()
  const client = read("lib/agent/codevalanchePassiveReads.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations
  for (const operation of Object.keys(ops)) {
    const projection = op => {
      const { policy, ...publicWire } = op
      return { client: renderPassiveReads({ ...ops, [operation]: op }), wire: publicWire }
    }
    const expected = { client, wire: wire[operation] }
    assert.deepEqual(projection(ops[operation]), expected)
    const cases = planMutations(operation, ops[operation])
    const refused = []
    for (const item of cases) {
      let candidate
      const changed = mutateDeclaration(ops[operation], item)
      try { candidate = projection(changed) } catch (error) {
        assert.match(error.message, /^Unsupported passive operation declaration$/u, item.id)
        refused.push(item.id)
        continue
      }
      assert.notDeepEqual(candidate, expected, item.id)
    }
    assert.deepEqual(projection(fromNative()[operation]), expected)
    t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
  }
})

test("typed running counts require a complete reply and preserve the historical clock only shape", async () => {
  const { runningAnswer, runningPolicy } = await load()
  const legacy = { ok: true, runs: [row], serverNowMs: 42 }
  const body = { ...legacy, counts: { live: 1, stale: 0 }, staleAfterMs: 60_000, scanned: { runs: 2, replayed: 1 } }
  assert.deepEqual(runningAnswer(body), runningAnswer(legacy))
  for (const key of ["serverNowMs", "counts", "staleAfterMs", "scanned"]) {
    const bad = { ...body }
    delete bad[key]
    assert.equal(runningAnswer(bad).error, runningPolicy.errors[0], key)
  }
  assert.equal(runningAnswer({ ok: false, error: "busy", runs: [] }, 500).error, "busy")
  assert.equal(runningAnswer({ ok: false, error: "busy" }, 503).error, "busy")
  assert.equal(runningAnswer({ ok: false, error: "busy", runs: [row] }, 500).error, runningPolicy.errors[0])
  const { passiveOperations, renderPassiveReads } = await import("../../scripts/contracts/render-run-passive.mjs")
  const ops = passiveOperations(read)
  const choices = ops["runs.running"].policy.response.envelope.oneOf
  for (const [label, change] of [
    ["clock", ([ok]) => { ok.properties.serverNowMs.type = "string" }],
    ["total", ([ok]) => { ok.properties.counts.properties.live.minimum = -1 }],
    ["nested", ([ok]) => { ok.properties.scanned.required.pop() }],
    ["failure", ([, bad]) => { bad.properties.ok.const = true }],
    ["opaque", ([ok]) => { ok.properties.runs.items = { type: "object" } }],
  ]) {
    const copy = structuredClone(ops)
    const changed = copy["runs.running"].policy.response.envelope.oneOf
    change(changed)
    assert.notDeepEqual(choices, changed)
    assert.throws(() => renderPassiveReads(copy), /Unsupported passive operation declaration/u, label)
  }
})
