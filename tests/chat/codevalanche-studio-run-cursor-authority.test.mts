import assert from "node:assert/strict"
import test from "node:test"

import { readAgentChatWatchedRun } from "../../app/studio/_components/containers/agentChatWatchedRunWiring.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentRunStartedPayload } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import type { CodevalancheAgentProtocolFetch } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { buildCodevalancheAgentRunControlProjection } from "../../lib/agent/codevalancheAgentRunControlProjection.ts"
import { buildCodevalancheAgentRunEventsPage } from "../../lib/agent/codevalancheAgentRunEventsPage.ts"
import { recordedRunState } from "../_helpers/recordedRunStates.mts"
import { restoreCodevalancheAgentStudioRunSince } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { appendCodevalancheAgentStudioRunLedgerEvents, createCodevalancheAgentStudioRunEventLedger } from "../../lib/agent/codevalancheAgentStudioRunLedger.ts"

const runId = "run_cursor_authority"
const workspace = { id: "fixture-workspace", rootRef: "local:C:/synthetic/workspace", conversationId: "fixture-conversation" }
const start: CodevalancheAgentEvent = {
  v: 1, runId, seq: 1, kind: "run.started", payloadV: 1, ts: "2026-11-29T09:00:00.000Z",
  payload: { actor: { id: "fixture", kind: "local_user" }, permissionSnapshot: [], workspace },
}
const finish: CodevalancheAgentEvent = { ...start, seq: 2, kind: "run.finished", ts: "2026-11-29T09:00:01.000Z", payload: {} }
const running = { ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "running" as const, startedAt: start.ts }
const finished = { ...running, status: "finished" as const, finishedAt: finish.ts }

function pageAt(request: URL, events: CodevalancheAgentEvent[], answer: Record<string, unknown>): Response {
  const afterSeq = Number(request.searchParams.get("afterSeq"))
  const pageSize = Number(request.searchParams.get("pageSize"))
  assert.equal(request.searchParams.get("pageVersion"), "1")
  const page = buildCodevalancheAgentRunEventsPage({ runId, events, afterSeq, pageSize })
  assert.ok(page.ok)
  return Response.json({ requestId: "cursor-page", ok: true, runId, page: page.page, ...answer })
}

async function readOvertakenPage(input: { control?: boolean; maxPagesPerRead?: number } = {}) {
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  appendCodevalancheAgentStudioRunLedgerEvents(ledger, [start])
  const requested = Promise.withResolvers<URL>()
  const staleResponse = Promise.withResolvers<Response>()
  const requests: URL[] = []
  const delivered: number[] = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async url => {
    const request = new URL(url, "http://fixture")
    requests.push(request)
    if (input.control && requests.length === 1) return pageAt(request, [start], { state: running })
    if (requests.length === (input.control ? 2 : 1)) {
      requested.resolve(request)
      return staleResponse.promise
    }
    return pageAt(request, [start, finish], { state: finished })
  }
  const read = () => restoreCodevalancheAgentStudioRunSince({
    ledger, fetchImpl, controlAtHead: true, pageEvents: { maxPagesPerRead: input.maxPagesPerRead },
    onNewEvents: events => delivered.push(...events.map(event => event.seq)),
  })
  if (input.control) assert.equal((await read()).projection.status, "running")
  const pending = read()
  const staleRequest = await requested.promise
  assert.equal(staleRequest.searchParams.get("projection"), input.control ? "control" : null)
  assert.equal(staleRequest.searchParams.get("afterSeq"), "1")

  // The live attachment reaches the terminal event while the cursor read's
  // earlier snapshot is in transit.
  const live = appendCodevalancheAgentStudioRunLedgerEvents(ledger, [finish])
  assert.deepEqual(live.appended.map(event => event.seq), [2])
  staleResponse.resolve(pageAt(staleRequest, [start], input.control
    ? { control: buildCodevalancheAgentRunControlProjection(running, { eventCount: 1, lastSeq: 1 }) }
    : { state: running }))

  return { result: await pending, cursors: requests.map(request => request.searchParams.get("afterSeq")), delivered }
}

test("a watched run reads the new head when live finish overtakes a running snapshot", async () => {
  const { result, cursors, delivered } = await readOvertakenPage()
  assert.equal(result.ok, true)
  assert.equal(result.projection.status, "finished")
  assert.deepEqual(cursors, ["1", "2"])
  assert.deepEqual(delivered, [])
  assert.deepEqual(result.readCursor, { receivedSeq: 2, appliedSeq: 2 })
})

test("a cached running control cannot stand in for a newer head on reconnect", async () => {
  const { result, cursors } = await readOvertakenPage({ control: true })
  assert.equal(result.ok, true)
  assert.equal(result.projection.status, "finished")
  assert.deepEqual(cursors, ["1", "1", "2"])
})

test("a watched run with no page budget left reports behind without publishing stale state", async () => {
  const { result, cursors } = await readOvertakenPage({ maxPagesPerRead: 1 })
  assert.equal(result.ok, false)
  assert.equal(result.error, "desktop_agent_run_read_behind")
  assert.deepEqual(result.readCursor, { receivedSeq: 2, appliedSeq: 2 })
  assert.deepEqual(cursors, ["1"])
})

test("a page overtaken before the cursor reader resumes does not publish its state", async () => {
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  const result = await restoreCodevalancheAgentStudioRunSince({
    ledger, pageEvents: { maxPagesPerRead: 1 },
    fetchImpl: async url => pageAt(new URL(url, "http://fixture"), [start], { state: running }),
    onNewEvents: () => {
      // The live event lands after the pager's final check and before its
      // awaiting caller has resumed to apply the state's projection.
      queueMicrotask(() => queueMicrotask(() => appendCodevalancheAgentStudioRunLedgerEvents(ledger, [finish])))
    },
  })
  assert.deepEqual(ledger.events.map(event => event.seq), [1, 2])
  assert.equal(result.ok, false)
  assert.equal(result.error, "desktop_agent_run_read_behind")
  assert.deepEqual(result.readCursor, { receivedSeq: 2, appliedSeq: 2 })
})

test("the legacy cursor answer still attaches at the head without a second request", async () => {
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  appendCodevalancheAgentStudioRunLedgerEvents(ledger, [start])
  const requests: string[] = []
  const result = await restoreCodevalancheAgentStudioRunSince({
    ledger, pageEvents: {}, controlAtHead: true,
    fetchImpl: async url => {
      requests.push(new URL(url, "http://fixture").searchParams.get("afterSeq") ?? "")
      return Response.json({ requestId: "legacy-cursor", ok: true, runId, state: finished, events: [finish] })
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.projection.status, "finished")
  assert.deepEqual(requests, ["1"])
  assert.deepEqual(ledger.events.map(event => event.seq), [1, 2])
})

test("a delayed legacy watched-run snapshot cannot replace a live finish", async t => {
  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  appendCodevalancheAgentStudioRunLedgerEvents(ledger, [start])
  const staleResponse = Promise.withResolvers<Response>()
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const request = new URL(url, "http://fixture")
    assert.equal(request.searchParams.get("pageVersion"), "1")
    requests.push(request.searchParams.get("afterSeq") ?? "")
    if (requests.length === 1) return staleResponse.promise
    return Response.json({ requestId: "new", ok: true, runId, state: finished, events: [] })
  })
  const delivered: number[] = []
  const read = () => readAgentChatWatchedRun({ ledger, onNewEvents: events => delivered.push(...events.map(event => event.seq)) })
  const pending = read()
  assert.deepEqual(requests, ["1"])
  delivered.push(...appendCodevalancheAgentStudioRunLedgerEvents(ledger, [finish]).appended.map(event => event.seq))
  staleResponse.resolve(Response.json({ requestId: "old", ok: true, runId, state: running, events: [] }))

  const stale = await pending
  assert.equal(stale.restoreState, "reconnecting", "do not publish a running snapshot older than the applied finish")
  assert.deepEqual(stale.readCursor, { receivedSeq: 2, appliedSeq: 2 })
  assert.equal((await read()).projection.status, "finished")
  assert.deepEqual(requests, ["1", "2"])
  assert.deepEqual(delivered, [2])
})

test("the watched native cursor keeps an applied diff through running control and terminal pages", async t => {
  const binding: NonNullable<CodevalancheAgentRunStartedPayload["nativeRunBinding"]> = {
    generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "fixture-operation",
    journalLogId: "fixture-log", runId, tenantId: "fixture-tenant", userId: "fixture",
    workspaceId: workspace.id, conversationId: workspace.conversationId,
    origin: "studio", admissionRequestId: "fixture-send", requestSha256: "a".repeat(64),
  }
  const tool = { toolCallId: "tool_edit", capabilityId: "external_agent.run", providerId: "external-agent" }
  const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent =>
    ({ ...start, seq, kind, payload })
  const liveEvents = [
    event(1, "run.started", { actor: { id: "fixture", kind: "local_user" }, permissionSnapshot: [], workspace,
      nativeRunBinding: binding, runtimeContractVersion: 1 }),
    event(2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: "Update the sample." } }),
    event(3, "tool.started", tool),
    event(4, "tool.resolved", { ...tool, output: { assistantMessage: "Updated the sample.", worktreePath: "C:/synthetic/workspace",
      exitCode: 0, diffArtifact: { artifactId: "fixture-diff", format: "unified_diff",
        content: "diff --git a/sample.txt b/sample.txt\n--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-before\n+after\n" } } }),
    event(5, "external_diff.decided", { approvalId: "external_diff_tool_edit", toolCallId: tool.toolCallId, artifactId: "fixture-diff",
      decision: "approve", result: "applied", applied: true, disposedSandbox: false, changedPaths: ["sample.txt"], worktreePath: "C:/synthetic/workspace" }),
  ]
  const terminalEvents = [...liveEvents, { ...finish, seq: 6 }]
  const liveState = recordedRunState(liveEvents)
  const terminalState = recordedRunState(terminalEvents)
  assert.equal(liveState.status, "running")
  assert.equal(terminalState.status, "finished")

  const ledger = createCodevalancheAgentStudioRunEventLedger(runId)
  const requests: Array<[string, string | null]> = []
  const delivered: number[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const request = new URL(url, "http://fixture")
    assert.equal(init?.method ?? "GET", "GET")
    assert.equal(request.pathname, `/api/codevalanche-desktop/agent/runs/${runId}/events`)
    requests.push([request.searchParams.get("afterSeq") ?? "", request.searchParams.get("projection")])
    if (requests.length === 1) return pageAt(request, liveEvents, { state: liveState })
    if (requests.length === 2) return pageAt(request, liveEvents, {
      control: buildCodevalancheAgentRunControlProjection(liveState, { eventCount: 5, lastSeq: 5 }),
    })
    // Native serves full state with a new head even when the query asks for control.
    assert.equal(requests.length, 3)
    return pageAt(request, terminalEvents, { state: terminalState })
  })
  const read = () => readAgentChatWatchedRun({ ledger, onNewEvents: events => delivered.push(...events.map(event => event.seq)) })
  for (const [nativeStatus, head] of [["running", 5], ["running", 5], ["finished", 6]] as const) {
    const result = await read()
    assert.equal(result.restoreState, "attached")
    assert.equal(result.nativeRunStatus, nativeStatus)
    assert.equal(result.projection.nativeRunStatus, nativeStatus)
    assert.equal(result.projection.status, nativeStatus === "running" ? "running" : "external_diff_decided")
    const decision = result.projection.externalDiffDecision
    assert.ok(decision)
    assert.equal(decision.artifactId, "fixture-diff")
    assert.equal(decision.result, "applied")
    assert.deepEqual(decision.changedPaths, ["sample.txt"])
    assert.deepEqual(result.readCursor, { receivedSeq: head, appliedSeq: head })
    assert.equal(delivered.length, head)
  }
  assert.deepEqual(requests, [["0", null], ["5", "control"], ["5", "control"]])
  assert.deepEqual(delivered, [1, 2, 3, 4, 5, 6])
})
