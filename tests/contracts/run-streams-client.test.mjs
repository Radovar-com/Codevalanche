import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import {
  observeCodevalancheAgentRunStream as observe,
  runCodevalancheAgentNextActionsStreamed as execute,
  CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT,
  CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT,
} from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { agentMessageRoutes, agentMessageSse } from "../../lib/generated/contracts/agent-message/index.ts"

import { observeAgentChatWatchedRun } from "../../app/studio/_components/containers/agentChatWatchedRunWiring.ts"
import {
  drawAgentChatWatchedRunEvents, startAgentChatWatchedRunLive,
} from "../../app/studio/_components/containers/agentChatWatchedRunLive.ts"
import { createCodevalancheAgentStudioRunEventLedger } from "../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import { applyAgentChatDesktopProtocolStreamEvent } from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { createAgentChatHarnessTelemetry } from "../../lib/agent/codevalancheChatLiveState.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const row = { v: 1, runId: "r", seq: 1, kind: "run.started" }
const end = { runId: "r", reason: "settled", lastObservedSeq: 1 }
const final = { requestId: "id", ok: true, runId: "r" }
const frame = (name, value) => "event: " + name + "\ndata: " + JSON.stringify(value) + "\n\n"
const watch = agentMessageSse["runs.observe"]
const drive = agentMessageSse["runs.execute.stream"]
const fetchFrames = (...frames) => async () => new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } })

test("an invalid observation cursor cannot become a request from a different sequence", async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; return new Response() }
  for (const afterSeq of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "0"]) {
    assert.deepEqual(await observe("r", { afterSeq, fetchImpl, onEvent() {} }), { kind: "unavailable", status: null })
  }
  assert.deepEqual(await observe("r", { afterSeq: 0, signal: AbortSignal.abort(), fetchImpl, onEvent() {} }), { kind: "aborted" })
  assert.equal(calls, 0)
})

test("only a matching native end or the browser's reason-only frame can end this observation", async () => {
  const receive = value => observe("r", { afterSeq: 1, onEvent: () => assert.fail(),
    fetchImpl: fetchFrames(frame(watch.observe_end, value)) })
  assert.deepEqual(await receive(end), { kind: "settled" })
  assert.deepEqual(await receive({ ...end, reason: "renew" }), { kind: "renew" })
  assert.deepEqual(await receive({ reason: "settled" }), { kind: "settled" })
  for (const value of [null, [], { reason: "unrecognized" }, { ...end, runId: "other" },
    { reason: "settled", runId: "r" }, { reason: "settled", lastObservedSeq: 1 },
    { ...end, lastObservedSeq: 0 }, { ...end, lastObservedSeq: 1.5 }, { ...end, lastObservedSeq: "1" }]) {
    assert.deepEqual(await receive(value), { kind: "lagged" })
  }
})

test("damaged observation events require catch-up instead of premature settlement", async () => {
  const seen = []
  for (const patch of [{ runId: "other" }, { kind: " " }, { seq: 0 }, { seq: Number.MAX_SAFE_INTEGER + 1 }]) {
    const fetchImpl = fetchFrames(frame(watch.agent_event, { ...row, ...patch }), frame(watch.observe_end, end))
    const result = await observe("r", { afterSeq: 0, onEvent: item => seen.push(item), fetchImpl })
    assert.deepEqual(result, { kind: "lagged" })
  }
  assert.deepEqual(seen, [])
})

test("an unreadable event or end cannot be hidden by a later settlement", async () => {
  for (const name of [watch.agent_event, watch.observe_end]) {
    const broken = ": note\nevent: " + name + "\ndata: {\n\n"
    const fetchImpl = fetchFrames(broken, frame(watch.observe_end, end))
    const result = await observe("r", { afterSeq: 0, onEvent: () => assert.fail(), fetchImpl })
    assert.deepEqual(result, { kind: "lagged" })
  }
})

test("an observation cannot finish behind an event already delivered in the same chunk", async () => {
  for (const reason of ["settled", "renew"]) {
    const seen = []
    const fetchImpl = fetchFrames(frame(watch.agent_event, { ...row, seq: 2 }), frame(watch.agent_event, row),
      frame(watch.observe_end, { ...end, reason }))
    const result = await observe("r", { afterSeq: 0, onEvent: event => seen.push(event.seq), fetchImpl })
    assert.deepEqual(seen, [2, 1])
    assert.deepEqual(result, { kind: "lagged" })
  }
})

test("execution cannot publish a foreign event or accept a foreign final answer", async () => {
  const delivered = [], cursors = [], diagnostics = []
  const frames = [
    frame(drive.agent_event, { ...row, runId: "other", seq: 70 }),
    frame(drive.agent_event, { ...row, seq: 0.1 }),
    frame(drive.agent_event, row),
    frame(drive.final_response, { ...final, runId: "other" }),
    frame(drive.final_response, { ...final, state: { runId: "other" } }),
    frame(drive.final_response, final),
  ]
  const result = await execute("r", {
    onEvent: value => delivered.push(value), onEventCursor: seq => cursors.push(seq),
    onDiagnostic: value => diagnostics.push(value.code), fetchImpl: fetchFrames(...frames),
  })
  assert.deepEqual(result, final)
  assert.deepEqual(delivered, [row])
  assert.deepEqual(cursors, [1])
  assert.deepEqual(diagnostics, Array(4).fill("malformed_sse_event"))
})

test("the observer renews, the driven run has no request timeout and the frame limits stay bounded", async () => {
  const { observePolicy, executionStreamPolicy } = await import("../../lib/agent/codevalancheRunStreams.ts")
  assert.equal(observePolicy.deadlines.engine.value, 600000)
  assert.equal(observePolicy.deadlines.idle.value, 40000)
  assert.equal(CODEVALANCHE_AGENT_PROTOCOL_HELD_EVENT_LIMIT, executionStreamPolicy.limits.heldEvents.value)
  assert.equal(CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT, executionStreamPolicy.limits.frame.value)
  const requests = []
  const fetchImpl = async (path, init) => {
    requests.push([path, init.method, init.timeoutMs, init.body])
    return fetchFrames(init.method === "GET" ? frame(watch.observe_end, end) : frame(drive.final_response, final))()
  }
  await observe("r", { afterSeq: 0, fetchImpl, onEvent() {} })
  await execute("r", { fetchImpl, onEvent() {} })
  assert.deepEqual(requests, [
    [agentMessageRoutes["runs.observe"].path("r") + "?afterSeq=0", "GET", observePolicy.deadlines.clientAttempt.value, undefined],
    [agentMessageRoutes["runs.execute.stream"].path("r"), "POST", executionStreamPolicy.deadlines.clientAttempt.value, "{}"],
  ])
})

test("both run stream projections detect changes in their declarations", async t => {
  const { runStreams, renderRunStreams } = await import("../../scripts/contracts/render-run-streams.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const ops = runStreams(read)
  // Only JSON refusals before opening the stream have a new native writer.
  // The SSE projection and the command stream still have their own checks below.
  const source = "contracts/agent-replies/runs.observe.json"
  const native = JSON.parse(read(source))
  assert.deepEqual(ops["runs.observe"], native)
  assert.deepEqual(native.policy.response.statuses, [400, 403, 404, 500])
  assert.deepEqual(native.policy.errors, [
    "after_seq_invalid", "run_id_invalid", "codevalanche_agent_run_workspace_not_authorized", "run_not_found",
  ])
  assert.deepEqual(native.policy.response.refused, {
    type: "object", properties: { ok: { const: false }, error: { type: "string" } },
    required: ["ok", "error"], additionalProperties: false,
  })
  for (const [label, change] of [
    ["required field", p => { p.response.refused.required[1] = "reason" }],
    ["duplicate status", p => { p.response.statuses[1] = p.response.statuses[0] }],
    ["success status", p => { p.response.statuses[0] = 200 }],
    ["duplicate error", p => { p.errors[1] = p.errors[0] }],
    ["missing error", p => { p.errors[3] = "" }],
  ]) {
    const changed = structuredClone(native)
    change(changed.policy)
    assert.notDeepEqual(changed, native, label)
    assert.throws(() => renderRunStreams(runStreams(file =>
      file === source ? JSON.stringify(changed) : read(file))),
    { message: /^(?:Unsupported run stream declaration|Invalid native reply projection runs\.observe)$/u }, label)
  }
  const client = read("lib/agent/codevalancheRunStreams.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations
  for (const operation of Object.keys(ops)) {
    const projection = op => {
      const { policy, ...publicWire } = op
      return { client: renderRunStreams({ ...ops, [operation]: op }), wire: publicWire }
    }
    const expected = { client, wire: wire[operation] }
    assert.deepEqual(projection(ops[operation]), expected)
    const cases = planMutations(operation, ops[operation])
    const refused = []
    for (const item of cases) {
      let candidate
      const changed = mutateDeclaration(ops[operation], item)
      try { candidate = projection(changed) } catch (error) {
        assert.match(error.message, /^Unsupported run stream declaration$/u, item.id)
        refused.push(item.id)
        continue
      }
      assert.notDeepEqual(candidate, expected, item.id)
    }
    assert.deepEqual(projection(runStreams(read)[operation]), expected)
    t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
  }
})

// Drive the same observation, ledger and drawing functions used by useAgentChatRunObservation.
// Replace only transport, scheduling and the view's state ports. Nothing starts the observed run.
async function watchInStudio(t, replies, stopOnDraw = false) {
  const calls = [], drawn = [], actions = [], entries = new Map(), ledger = createCodevalancheAgentStudioRunEventLedger("r")
  let reads = 0, waits = 0
  const mock = t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push([path, init.method])
    return replies.shift() ?? new Response(null, { status: 503 })
  })
  try {
    const live = startAgentChatWatchedRunLive({
      ledger, observe: observeAgentChatWatchedRun("r", change => actions.push(change.activityId)),
      catchUp: async () => { reads++ }, sleep: async () => { if (++waits > 3) throw Error("unexpected retry") },
      maxConsecutiveFailures: 1, onProjectionEvent() {},
      onEvents: events => drawAgentChatWatchedRunEvents({
        ledger, events, runId: "r", fallbackModelId: "fixture", resetRunTelemetry() {},
        hasEntry: id => entries.has(id), putEntry: entry => entries.set(entry.id, entry),
        handleEvent: (id, event) => {
          drawn.push([entries.get(id)?.runId, event.seq])
          if (stopOnDraw) live.stop()
        },
      }),
    })
    return { outcome: await live.done, calls, drawn, reads, waits, actions, cursor: ledger.events.length }
  } finally { mock.mock.restore() }
}

const action = { runId: "r", activityId: "task" }
const beat = { runId: "r", headSeq: 1, ts: "2026-01-02T00:00:00Z", startedAt: null, elapsedMs: null }
const response = (...rows) => new Response(rows.join(""), { headers: { "content-type": "text/event-stream" } })

test("Studio watches one run through renewal and keeps the accepted rows on refusal or retirement", async t => {
  const result = await watchInStudio(t, [
    response(frame(watch.agent_event, row), frame(watch.projects_action, action),
      frame(watch.projects_action, { ...action, runId: "other" }), frame(watch.observe_end, { ...end, reason: "renew" })),
    response(frame(watch.agent_event, row), frame(watch.agent_event, { ...row, seq: 2 }),
      frame(watch.observe_end, { reason: "settled" })),
  ])
  const { path, method } = agentMessageRoutes["runs.observe"]
  assert.deepEqual(result, { calls: [[path("r") + "?afterSeq=0", method], [path("r") + "?afterSeq=1", method]],
    outcome: "settled", drawn: [["r", 1], ["r", 2]], reads: 3, waits: 0, cursor: 2, actions: ["task"] })
  for (const reply of [new Response(frame(watch.observe_end, end), { status: 409 }), response(frame(watch.error, { message: "offline" }))]) {
    const refusal = await watchInStudio(t, [response(frame(watch.agent_event, row), frame(watch.observe_end, { ...end, reason: "renew" })), reply])
    assert.equal(refusal.outcome, "unavailable")
    assert.deepEqual(refusal.drawn, [["r", 1]])
  }
  const stopped = await watchInStudio(t, [response(frame(watch.agent_event, row), frame(watch.agent_event, { ...row, seq: 2 }))], true)
  assert.equal(stopped.outcome, "stopped")
  assert.equal(stopped.cursor, 1)
})

test("Studio cannot settle ahead of its observed cursor or through an unreadable error frame", async t => {
  for (const bad of [frame(watch.observe_end, { ...end, lastObservedSeq: 2 }),
    frame(watch.observe_end, { ...end, runId: "other" }),
    frame(watch.agent_event, { ...row, seq: 2, ts: 12 }), frame(watch.agent_event, { ...row, seq: 2, payloadV: -1 })]) {
    const result = await watchInStudio(t, [response(frame(watch.agent_event, row), bad, frame(watch.observe_end, end)),
      response(frame(watch.agent_event, { ...row, seq: 2 }), frame(watch.observe_end, { ...end, lastObservedSeq: 2 }))])
    assert.equal(result.outcome, "settled")
    assert.equal(result.waits, 1)
    assert.equal(result.calls.length, 2)
    assert.deepEqual(result.drawn, [["r", 1], ["r", 2]])
  }
  const failed = await watchInStudio(t, [response("event: " + watch.error + "\ndata: {\n\n", frame(watch.observe_end, { reason: "settled" }))])
  assert.equal(failed.outcome, "unavailable")
  assert.deepEqual(failed.drawn, [])
})

// Execution is exported by the protocol client. Exercise its presentation callback directly,
// without replacing Studio's passive observation or making a second request to drive a run.
test("execution hands valid progress to the Studio event handler and keeps error frames terminal", async () => {
  const chunk = JSON.stringify({ schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex",
    eventType: "item/started", raw: { type: "item/started", item: { id: "c", type: "commandExecution", command: "example", status: "inProgress" } },
    presentation: { kind: "generic" }, links: [] })
  const event = { ...row, kind: "tool.stdout", ts: beat.ts, payloadV: 1, payload: { capabilityId: "external_agent.run", chunk } }
  for (const [terminal, ok] of [[frame(drive.final_response, final), true],
    [frame(drive.error, { message: "refused" }), false], ["event: " + drive.error + "\ndata: {\n\n", false]]) {
    const telemetry = createAgentChatHarnessTelemetry(), visible = [], heads = []
    const result = await execute("r", {
      fetchImpl: fetchFrames(frame(drive.heartbeat, beat),
        frame(drive.agent_event, event), terminal, frame(drive.final_response, final)),
      onHeartbeat: value => heads.push(value.headSeq),
      onEvent: received => applyAgentChatDesktopProtocolStreamEvent({
        event: received, telemetry, conversationKey: "chat", assistantEntryId: "reply",
        getConversationChatState: () => ({ runningElapsedMs: 1, runningStatusLabel: "" }),
        dispatchChatActionForConversation: (key, action) => {
          if (action.type === "chat/setRunningProgress") visible.push([key, action.label])
        },
      }),
    })
    assert.deepEqual(visible, [["chat", "Running example"]])
    assert.deepEqual(heads, [1])
    assert.equal(result.ok, ok)
  }
})

test("execution cannot deliver another frame or final success after the caller leaves", async () => {
  for (const before of [true, false]) {
    const controller = new AbortController(), seen = []
    if (before) controller.abort()
    let calls = 0
    const reply = response(frame(drive.agent_event, row), frame(drive.agent_event, { ...row, seq: 2 }), frame(drive.final_response, final))
    await assert.rejects(execute("r", {
      signal: controller.signal, fetchImpl: async () => { calls++; return reply },
      onEvent: event => { seen.push(event.seq); controller.abort() },
    }), error => error === controller.signal.reason)
    assert.equal(calls, before ? 0 : 1)
    assert.deepEqual(seen, before ? [] : [1])
    assert.equal(reply.body.locked, false)
  }
})

test("neither generated stream crosses a missing target or a conflicting HTTP status", async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; return new Response() }
  const onEvent = () => assert.fail()
  for (const id of ["", " ", "\ud800"]) {
    assert.equal((await observe(id, { afterSeq: 0, onEvent, fetchImpl })).kind, "unavailable")
    assert.equal((await execute(id, { onEvent, fetchImpl })).ok, false)
  }
  assert.equal(calls, 0)
  for (const operation of [observe, execute]) {
    let cancelled = 0
    const body = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(frame(watch.observe_end, { reason: "settled" }) + frame(drive.final_response, final))) },
      cancel() { cancelled++ },
    })
    const answer = await operation("r", { afterSeq: 0, onEvent, fetchImpl: async () => ({ ok: true, status: 503, body }) })
    if (operation === observe) assert.deepEqual(answer, { kind: "unavailable", status: 503 })
    else assert.equal(answer.ok, false)
    assert.equal(cancelled, 1)
  }
})


test("the two stream callbacks use the native activity limit and reject contradictory heartbeat cursors", async () => {
  const { executionStreamPolicy } = await import("../../lib/agent/codevalancheRunStreams.ts")
  const limit = executionStreamPolicy.limits.activityId
  assert.equal(limit?.unit, "utf16CodeUnits")
  const atLimit = "a".repeat(limit.value - 2) + "📄"
  for (const [operation, names, terminal] of [[observe, watch, frame(watch.observe_end, { reason: "settled" })],
    [execute, drive, frame(drive.final_response, final)]]) {
    const ids = [], heads = []
    const fetchImpl = fetchFrames(
      frame(names.projects_action, { ...action, activityId: atLimit }),
      frame(names.projects_action, { ...action, activityId: atLimit + "a" }),
      frame(names.projects_action, { ...action, runId: "other" }),
      frame(names.heartbeat, { ...beat, runId: "other" }), frame(names.heartbeat, { ...beat, headSeq: -1 }),
      frame(names.heartbeat, { ...beat, headSeq: 0.1 }), frame(names.heartbeat, beat), terminal)
    const result = await operation("r", { afterSeq: 0, onEvent: () => assert.fail(),
      fetchImpl, onProjectsAction: change => ids.push(change.activityId), onHeartbeat: value => heads.push(value.headSeq) })
    assert.deepEqual(ids, [atLimit])
    assert.deepEqual(heads, [1])
    if (operation === observe) assert.deepEqual(result, { kind: "settled" })
    else assert.deepEqual(result, final)
  }
})
