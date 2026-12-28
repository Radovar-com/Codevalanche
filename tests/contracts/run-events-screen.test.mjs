import assert from "node:assert/strict"
import test from "node:test"
import { readAgentChatWatchedRun } from "../../app/studio/_components/containers/agentChatWatchedRunWiring.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { buildCodevalancheAgentRunEventsPage } from "../../lib/agent/codevalancheAgentRunEventsPage.ts"
import { createCodevalancheAgentStudioRunEventLedger, appendCodevalancheAgentStudioRunLedgerEvents } from "../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { eventReadPolicy } from "../../lib/agent/codevalancheEventReads.ts"

const runId = "watch_read"
const workspace = { id: "ws", rootRef: "local:fixture", conversationId: "chat" }
const start = { v: 1, runId, seq: 1, kind: "run.started", payloadV: 1, ts: "2026-01-02T03:04:05.000Z",
  payload: { actor: { id: "reader", kind: "local_user" }, permissionSnapshot: [], workspace } }
const finish = { ...start, seq: 2, kind: "run.finished", ts: "2026-01-02T03:04:06.000Z", payload: {} }
const state = { ...createEmptyCodevalancheChatKernelState(), runId, workspace, status: "finished", startedAt: start.ts, finishedAt: finish.ts }
const route = agentMessageRoutes["runs.events"]

async function watch(t, answer) {
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  appendCodevalancheAgentStudioRunLedgerEvents(ledger, [start])
  const calls = [], delivered = [], controller = new AbortController()
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const url = new URL(path, "http://fixture")
    calls.push([init.method, url.pathname, url.searchParams.get("pageVersion"), url.searchParams.get("afterSeq")])
    const pageSize = Number(url.searchParams.get("pageSize"))
    const built = buildCodevalancheAgentRunEventsPage({ runId, afterSeq: 1, events: [start, finish], pageSize })
    assert.ok(built.ok)
    return answer({ ok: true, runId, state, page: built.page }, controller)
  })
  const result = await readAgentChatWatchedRun({ ledger, signal: controller.signal, onNewEvents: rows => delivered.push(...rows) })
  assert.deepEqual(calls, [[route.method, route.path(runId), String(eventReadPolicy.values.pageVersion), "1"]])
  return { ledger, result, delivered }
}

for (const [label, answer] of [
  ["native page", body => Response.json({ ...body, requestId: "q", runtimeTruth: {}, nativeTerminalOutcome: "succeeded" })],
  ["head", body => Response.json(body)],
  ["legacy", () => Response.json({ ok: true, runId, state, events: [finish] })],
]) test("the watched run attaches once from the " + label, async t => {
  const { ledger, result, delivered } = await watch(t, answer)
  assert.equal(result.restoreState, "attached")
  assert.equal(result.projection.status, "finished")
  assert.deepEqual(delivered, [finish])
  assert.deepEqual(ledger.events, [start, finish])
})

for (const [label, answer] of [
  ["accepted only", body => Response.json(body, { status: 202 })],
  ["partial response", body => Response.json(body, { status: 206 })],
  ["transport refusal", body => Response.json(body, { status: 503 })],
  ["native refusal", body => Response.json({ ...body, ok: false, error: eventReadPolicy.errors[0] })],
  ["damaged native header", body => Response.json({ ...body, runtimeTruth: {} })],
  ["two event fragments", body => Response.json({ ...body, requestId: "q", runtimeTruth: {}, events: [finish] })],
  ["foreign envelope", body => Response.json({ ...body, runId: "other" })],
  ["foreign page", body => Response.json({ ...body, page: { ...body.page, runId: "other" } })],
  ["missing state identity", body => Response.json({ ...body, state: { status: "finished" } })],
  ["missing permission snapshot", body => Response.json({ ...body, state: { ...state, permissionSnapshot: undefined } })],
  ["malformed effective permissions", body => Response.json({ ...body, state: { ...state, effectivePermissions: null } })],
  ["malformed calls", body => Response.json({ ...body, state: { ...state, toolCalls: {} } })],
  ["missing state status", body => Response.json({ ...body, state: { runId } })],
  ["control on a new event", body => Response.json({ ...body, state: undefined, control: { runId, status: "running" } })],
  ["two heads", body => Response.json({ ...body, control: { runId, status: "running" } })],
  ["invalid JSON", () => new Response("{")],
  ["timeout", () => { throw new DOMException("deadline", "TimeoutError") }],
  ["late reply", (body, controller) => { controller.abort(); return Response.json(body) }],
]) test("the watched run keeps its valid prefix after " + label, async t => {
  const { ledger, result, delivered } = await watch(t, answer)
  assert.equal(result.ok, false)
  assert.deepEqual(delivered, [])
  assert.deepEqual(ledger.events, [start])
  assert.equal(result.restoreState, label === "late reply" ? "superseded" : "reconnecting")
})
