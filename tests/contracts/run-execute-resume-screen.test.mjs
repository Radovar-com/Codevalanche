import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { eventReadPolicy } from "../../lib/agent/codevalancheEventReads.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { createCodevalancheAgentStudioRunEventLedger } from "../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import { restoreCodevalancheAgentStudioRun, isCodevalancheAgentStudioRestoreDefinitive } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { readCodevalancheAgentStudioLifecycleStatus } from "../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { isAgentChatRunHydrationTerminalStatus } from "../../app/studio/_components/containers/agentChatInterruptedRunHydration.ts"

const file = "../../app/studio/_components/containers/useAgentChatRunObservation.ts"
const source = readFileSync(new URL(file, import.meta.url), "utf8")
function slice(from, to) {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + 1)
  assert.ok(start >= 0 && start === source.lastIndexOf(from) && end > start, from)
  return source.slice(start, end)
}
// The actual opener and its continuation for an explicitly requested run.
// Keep React, storage, notifications and transcript rendering outside this test.
const opening = stripTypeScriptTypes(
  "function open() {\n" + slice("const beginOpeningRead =", "const reportObservedActivity =") +
  slice("const storedRunId = requestedRunId ||", "return () => {") + "\n}\nopen()",
)

const runId = "paused"
const workspace = { id: "ws", conversationId: "chat", rootRef: "local:E:/Project" }
const event = { v: 1, seq: 1, runId, ts: "2026-01-03T11:00:00Z", kind: "run.started", payloadV: 1, payload: { workspace } }
const details = { provider: "test", modelId: "fixture", authRoute: "test" }
function snapshot(status) {
  const toolCalls = status === "running" ? [{
    toolCallId: "paused-call", capabilityId: "external_agent.run", providerId: "external-agent", status: "resolved", input: {},
    output: { codevalancheSubscriptionQuota: { format: "codevalanche-agent-subscription-quota/v1", details } },
  }] : []
  return { ...createEmptyCodevalancheChatKernelState(), runId, workspace, status, toolCalls }
}
const paused = snapshot("running")
const done = snapshot("finished")
const success = { requestId: "exec", ok: true, runId, state: done }
const history = state => ({ requestId: "events", ok: true, runId, events: [event], state })
const events = agentMessageRoutes["runs.events"]
const execute = agentMessageRoutes["runs.execute"]

async function reopen(send, final = history(done), initial = history(paused)) {
  const previous = Object.freeze({ runId, status: "running", summary: "held" })
  const scope = "ws/chat"
  const calls = [], writes = [], clears = [], settled = []
  let current = previous
  const openingRunRef = { current: null }
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  const attempts = new Set()
  let restored, thrown
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body, cache: init.cache, signal: init.signal })
    if (calls.length === 1) return Response.json(initial)
    if (calls.length === 2) return send(() => openingRunRef.current.controller.abort())
    if (calls.length === 3) return Response.json(final)
    throw Error("Unexpected repeated resume")
  }
  const gate = Promise.withResolvers()
  const ports = {
    openingRunRef, isCodevalancheAgentStudioRestoreDefinitive, isAgentChatRunHydrationTerminalStatus,
    readCodevalancheAgentStudioLifecycleStatus, activeConversationKey: scope, activeConversationKeyRef: { current: scope },
    observationScopeKey: scope, openRestoreKey: scope, input: { selectedWorkspace: { id: workspace.id }, conversationId: workspace.conversationId },
    requestedRunId: runId, workspaceRoot: "E:/Project", modelAuthorityEpoch: 1, modelAuthorityTicket: {}, modelAuthorityIdentity: "test",
    isModelAuthorityTicketCurrent: () => true, activeStudioRunRegistry: { isActive: () => false },
    resolveLedger: () => ledger, completedWatchedRunRef: { current: null }, interruptedRunHydrationAttemptsRef: { current: attempts },
    setOpeningRunKey: () => {}, setDesktopRunOpenRestoreSettledKey: gate.resolve,
    readDesktopAgentProjection: () => current, setDesktopAgentProjection: projection => { current = projection; writes.push(projection) },
    clearStoredDesktopAgentRunId: (...args) => clears.push(args), settleAgentChatWatchedRunAssistantEntry: () => false,
    requestSettledRunRefresh: id => settled.push(id), refreshDesktopAgentRunHistory: () => {},
    chat: {}, drawAgentChatWatchedRunEvents: () => {},
    restoreCodevalancheAgentStudioRun: async options => {
      try {
        restored = await restoreCodevalancheAgentStudioRun({ ...options, fetchImpl })
        return restored
      } catch (error) {
        thrown = error
        throw error
      }
    },
  }
  Function(...Object.keys(ports), '"use strict";\n' + opening)(...Object.values(ports))
  assert.equal(await gate.promise, scope)
  assert.equal(openingRunRef.current, null)
  assert.deepEqual(clears, [])
  const first = calls[0]
  assert.equal(first.method, events.method)
  const { pageSize } = eventReadPolicy.limits
  assert.equal(first.url, events.path(runId) + "?afterSeq=0&pageVersion=" + eventReadPolicy.values.pageVersion + "&pageSize=" + pageSize.value)
  assert.ok(first.signal instanceof AbortSignal)
  if (calls.length >= 2) {
    assert.equal(calls[1].url, execute.path(runId))
    assert.equal(calls[1].method, execute.method)
    assert.equal(calls[1].body, "{}")
  }
  if (calls.length >= 3) {
    assert.equal(calls[2].url, events.path(runId))
    assert.equal(calls[2].method, events.method)
  }
  return { count: calls.length, restored, thrown, previous, current, writes, settled, attempts }
}

function kept(view, count = 2) {
  assert.equal(view.count, count)
  assert.equal(view.thrown, undefined)
  assert.equal(view.restored.ok, false)
  assert.equal(view.previous, view.current)
  assert.deepEqual(view.writes, [])
  assert.deepEqual(view.settled, [])
  assert.equal(view.attempts.size, 0)
}

test("runs.execute on reopening a paused conversation publishes a verified completion once", async () => {
  const view = await reopen(() => Response.json(success))
  assert.equal(view.count, 3)
  assert.equal(view.restored.ok, true)
  assert.deepEqual(view.settled, [runId])
  assert.deepEqual(view.writes, [view.restored.projection])
  assert.equal(view.writes[0].runId, runId)
  assert.equal(readCodevalancheAgentStudioLifecycleStatus(view.writes[0]), "finished")
})

for (const status of [202, 206, 503]) {
  test("runs.execute cannot complete the paused conversation with HTTP " + status, async () => {
    kept(await reopen(() => Response.json(success, { status })))
  })
}

test("runs.execute keeps the prior view on invalid JSON, contradictory facts and foreign run IDs", async () => {
  kept(await reopen(() => new Response("{")))
  for (const fields of [
    { ok: false, error: "refused" }, { error: "refused" }, { runId: "other" },
    { state: { ...done, runId: "other" } }, { state: [] },
  ]) kept(await reopen(() => Response.json({ ...success, ...fields })))
})

const owners = [{ ...workspace, id: "other" }, { ...workspace, conversationId: "other" }]
const resume = () => Response.json(success)

test("runs.execute never starts on a foreign paused conversation", async () => {
  for (const owner of owners) kept(await reopen(resume, history(done), history({ ...paused, workspace: owner })), 1)
})

test("runs.execute refuses a different workspace or conversation in the command response", async () => {
  for (const owner of owners) kept(await reopen(() => Response.json({ ...success, state: { ...done, workspace: owner } })))
})

test("runs.execute does not publish state read from another conversation after resume", async () => {
  for (const owner of owners) kept(await reopen(resume, history({ ...done, workspace: owner })), 3)
})

test("runs.execute refuses a final journal with a different owner", async () => {
  for (const owner of owners) {
    const changed = { ...event, payload: { workspace: owner } }
    kept(await reopen(resume, { ...history(done), events: [changed] }), 3)
  }
})

test("runs.execute preserves the open view on timeout or a superseded request", async () => {
  const timeout = Object.assign(Error("test deadline"), { code: "native_request_timeout" })
  const stopped = await reopen(() => { throw timeout })
  assert.equal(stopped.count, 2)
  assert.equal(stopped.previous, stopped.current)
  assert.deepEqual(stopped.writes, [])
  assert.deepEqual(stopped.settled, [])
  if (stopped.thrown) assert.equal(stopped.thrown, timeout)
  else assert.equal(stopped.restored.ok, false)
  const late = await reopen(abort => { abort(); return Response.json(success) })
  kept(late)
  assert.equal(late.restored.restoreState, "superseded")
})

test("runs.execute presents the paused run itself when its resume is already busy", async () => {
  const error = "workspace_subscription_quota_checkpoint_busy"
  const view = await reopen(() => Response.json({ ok: false, error }, { status: 500 }))
  assert.equal(view.count, 2)
  assert.equal(view.restored.ok, false)
  assert.equal(view.restored.quotaPauseRefusal, error)
  assert.deepEqual(view.settled, [])
  assert.deepEqual(view.writes, [view.restored.projection])
  assert.equal(view.writes[0].runId, runId)
  assert.equal(view.attempts.size, 1)
})

const checkpoint = { checkpointId: "csq_" + "1".repeat(40), ...details, status: "paused_quota", resetAt: null,
  rateLimitType: "five_hour", resumePolicy: "redispatch_same_request", physicalAttemptCount: 1 }
const limited = { ok: false, error: "subscription_quota_exhausted", requestId: "exec", runId, state: paused, quotaCheckpoint: checkpoint }

test("runs.execute presents the engine's renewed quota pause on HTTP 200 without settling", async () => {
  const view = await reopen(() => Response.json(limited), history(paused))
  assert.equal(view.count, 3)
  assert.equal(view.restored.ok, false)
  assert.deepEqual(view.restored.quotaCheckpoint, checkpoint)
  assert.deepEqual(view.settled, [])
  assert.deepEqual(view.writes, [view.restored.projection])
  assert.equal(view.writes[0].runId, runId)
})

for (const status of [202, 206, 503]) {
  test("runs.execute ignores quota checkpoints from HTTP " + status, async () => {
    kept(await reopen(() => Response.json(limited, { status }), history(paused)))
  })
}

test("runs.execute binds the new quota checkpoint and the final read to the same conversation", async () => {
  const other = { ...paused, workspace: { ...workspace, conversationId: "other" } }
  kept(await reopen(() => Response.json({ ...limited, state: other }), history(paused)))
  kept(await reopen(() => Response.json(limited), history(other)), 3)
})

test("runs.execute keeps all nine fields of older quota projections, including nullable limits", async () => {
  for (const fields of [
    { resetAt: null, rateLimitType: null },
    { resetAt: "2026-07-15T10:00:00.000Z" },
    { resetAt: "2024-02-29T10:00:00.123456789+02:00", resumePolicy: "continue_exact_inflight" },
    { status: "ambiguous", resumePolicy: "user_review_required", physicalAttemptCount: 2 },
  ]) {
    const quotaCheckpoint = { ...checkpoint, ...fields }
    const view = await reopen(() => Response.json({ ...limited, quotaCheckpoint }), history(paused))
    assert.equal(view.count, 3)
    assert.equal(view.restored.ok, false)
    assert.deepEqual(view.restored.quotaCheckpoint, quotaCheckpoint)
    assert.deepEqual(view.writes, [view.restored.projection])
    assert.deepEqual(view.settled, [])
  }
})

test("runs.execute cannot replace the held view with a partial or damaged quota projection", async () => {
  const receive = quotaCheckpoint => reopen(() => Response.json({ ...limited, quotaCheckpoint }), history(paused))
  for (const field of Object.keys(checkpoint)) {
    const damaged = { ...checkpoint }
    delete damaged[field]
    kept(await receive(damaged))
  }
  for (const fields of [
    { checkpointId: "csq_" + "A".repeat(40) }, { checkpointId: "csq_" + "a".repeat(39) },
    { checkpointId: "csq_" + "f".repeat(40) + "\n" }, { status: "unknown" }, { status: ["paused_quota"] },
    { provider: "" }, { modelId: 7 }, { authRoute: false }, { rateLimitType: {} },
    { resetAt: "2026-02-29T13:00:00Z" }, { resetAt: "2026-03-10T18:00:00" }, { resetAt: 123 },
    { resumePolicy: "discard" }, { physicalAttemptCount: 0 }, { physicalAttemptCount: 1.5 },
    { physicalAttemptCount: Number.MAX_SAFE_INTEGER + 1 },
  ]) kept(await receive({ ...checkpoint, ...fields }))
  kept(await reopen(() => Response.json({ ...limited, error: "" }), history(paused)))
})

test("runs.execute projects the quota envelope, latest attempt and lifecycle from native owners", async () => {
  const { runCommands } = await import("../../scripts/contracts/render-run-commands.mjs")
  const base = "desktop/native/rust/codevalanche-agent-runtime/src/"
  const read = name => readFileSync(new URL("../../" + name, import.meta.url), "utf8")
  const op = runCommands(read)["runs.execute"]
  const schema = op.policy.response?.quotaCheckpoint
  assert.ok(schema, "Expected quota projection from runs.execute")
  assert.deepEqual([...schema.required].sort(), Object.keys(checkpoint).sort())
  for (const [file, before, after] of [
    ["runtime/quota", '"status":state["lifecycle"]["state"]', '"status":state["state"]'],
    ["runtime/quota", 'latest["rateLimitType"]', 'latest["resetAt"]'],
    ["runtime/quota", 'attempts.map_or(0,Vec::len)', '0'],
    ["runtime/quota", "a.last()).unwrap_or(&Value::Null)", "a.first()).unwrap_or(&Value::Null)"],
    ["runtime/quota", "id.len() != 44", "id.len() != 42"],
    ["runtime/quota", '"continue_exact_inflight",', '"other",'],
    ["runtime/quota", '"resumed" | "completed"', '"resumed" | "other"'],
    ["runtime/quota_flow", "run.quota_pause = Some(projection);", "run.quota_pause = None;"],
    ["runtime/execution", "quota_pause: r.quota_pause.clone()", "quota_pause: None"],
    ["http/runs/completion", '"quotaCheckpoint":checkpoint', '"quota":checkpoint'],
    ["http/runs/completion", "encoded(200, envelope, Some(&state), &[], false)", "encoded(206, envelope, Some(&state), &[], false)"],
  ]) {
    const path = base + file + ".rs"
    const original = read(path)
    const changed = original.replace(before, after)
    assert.notEqual(changed, original, before)
    assert.throws(() => runCommands(name => name === path ? changed : read(name)), /Unsupported native quota projection/u, before)
  }
})
