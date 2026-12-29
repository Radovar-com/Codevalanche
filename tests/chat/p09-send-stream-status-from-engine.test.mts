import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { studioRunsPath, studioSendReceipt, studioSendResponse } from "../_helpers/codevalancheStudioSendFixture.mts"

registerRepositoryImportResolution()

/**
 * P09 · P2+P3 (execuția 36): during a Send the screen shows the engine's state
 * from the stream's `run_state` frames. The client never folds the journal
 * again to decide the status: here the engine knows a Stop the client's own
 * reducer cannot see, so a replay would say `running` while the engine says
 * `cancel_requested`. An engine without the frame keeps the last state it sent.
 */
const runId = "run_p09_send_status"
const workspaceRoot = "C:/synthetic/workspace"
const workspace = { id: "fixture-workspace", rootRef: `local:${workspaceRoot}`, conversationId: "fixture-conversation" }
const at = (seq: number) => new Date(Date.parse("2026-12-05T09:00:00.000Z") + seq * 1000).toISOString()
const approval = {
  toolCallId: `external_${runId}`, capabilityId: "external_agent.run", providerId: "external-agent",
  approvalId: "approval_p09", scope: "terminal.exec", grant: "ask", boundary: "provider",
  nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval", commandPreview: "dir", cwd: workspaceRoot },
}
const binding = {
  generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "fixture-operation",
  journalLogId: "fixture-log", runId, tenantId: "fixture-tenant", userId: "fixture-user",
  workspaceId: workspace.id, conversationId: workspace.conversationId,
  origin: "studio", admissionRequestId: "fixture-send", requestSha256: "a".repeat(64),
}
const journal = [
  { seq: 1, kind: "run.started", payload: { actor: { id: "fixture", kind: "local_user" }, permissionSnapshot: [], workspace } },
  { seq: 2, kind: "approval.requested", payload: approval },
  { seq: 3, kind: "approval.granted", payload: { ...approval, grant: "auto" } },
].map(entry => ({ v: 1, runId, payloadV: 1, ts: at(entry.seq), ...entry }))

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const runState = (stateSeq: number, status: string, extra: Record<string, unknown> = {}) => frame("run_state", {
  runId, stateSeq, partial: false, status, cancelRequested: false,
  pendingApprovalIds: [], pendingUserQuestion: null, recovery: null, ...extra,
})

async function send(frames: Readonly<Record<number, string[]>>, reads: Record<string, unknown> = {}, projections = 0, negotiated = false) {
  const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateHelpers.ts")
  const { startCodevalancheAgentStudioExternalRun } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")
  const running = { ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "running" as const, startedAt: at(1) }
  const stopping = { ...running, status: "cancel_requested" as const, cancelRequested: true }
  const requests: string[] = []
  const cursors: number[] = []
  const verdicts: unknown[] = []
  const shown: Array<[number, string] | [number, string, string]> = []
  let settleRead = () => {}
  const readDone = new Promise<void>(resolve => { settleRead = resolve })
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot, workspaceId: workspace.id, conversationId: workspace.conversationId,
    prompt: "List the folder.", admissionKey: "fixture-send",
    onEventCursor: seq => { cursors.push(seq) },
    onProjection: projection => {
      verdicts.push([projection.nativeSnapshotSeq, projection.nativeRunStatus, projection.cancellation.phase])
      const card = projection.pendingApproval?.approvalId
      shown.push(card ? [cursors.at(-1) ?? 0, projection.status, card] : [cursors.at(-1) ?? 0, projection.status])
      if (shown.length === projections) settleRead()
    },
    fetchImpl: async (url, init) => {
      requests.push(url)
      if (url !== studioRunsPath) {
        const answer = reads[url]
        assert.ok(answer, `unexpected read ${url}`)
        return Response.json(answer)
      }
      const body = [
        frame("send_receipt", { ...studioSendReceipt(init, runId, running), stateSeq: 1, ...(negotiated ? { decisionVersion: 1 } : {}) }),
        ...journal.flatMap(event => [frame("agent_event", negotiated && event.seq === 1 ? { ...event, payload: { ...event.payload, nativeRunBinding: binding } } : event), ...(frames[event.seq] ?? [])]),
      ]
      const encoder = new TextEncoder()
      const waitForRead = Object.keys(reads).length > 0
      return studioSendResponse(new ReadableStream({
        async pull(controller) {
          await new Promise<void>(resolve => setImmediate(resolve))
          const next = body.shift()
          if (next) return controller.enqueue(encoder.encode(next))
          // The final answer waits for the read's projection (or gives up, and the assertions say why).
          if (waitForRead) await Promise.race([readDone, new Promise(resolve => setTimeout(resolve, 2000))])
          await new Promise<void>(resolve => setImmediate(resolve))
          controller.enqueue(encoder.encode(frame("final_response", { requestId: "fixture-send", ok: true, runId, headSeq: 3, state: stopping })))
          controller.close()
        },
      }))
    },
  })
  assert.deepEqual(cursors, [1, 2, 3])
  assert.equal(result.projection?.status, "cancel_requested")
  return { shown, requests, verdicts }
}

test("the Send stream shows the engine's cancel_requested where the client's own reducer would say running", async () => {
  const { shown, requests } = await send({
    2: [runState(2, "waiting_approval", { pendingApprovalIds: [approval.approvalId] })],
    3: [runState(3, "cancel_requested", { cancelRequested: true })],
  })
  assert.deepEqual(requests, [studioRunsPath])
  assert.deepEqual(shown, [[0, "running"], [2, "running", approval.approvalId], [3, "cancel_requested"]])
})

test("an engine without run_state frames keeps its last state on screen; the client does not recompute it", async () => {
  const { shown } = await send({})
  assert.deepEqual(shown, [[0, "running"]])
})

test("a partial run_state frame takes the status from the frame and reads the rest from the run", async () => {
  const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateHelpers.ts")
  const read = `${studioRunsPath}/${runId}/events?afterSeq=3`
  const { shown, requests } = await send({
    2: [runState(2, "waiting_approval", { pendingApprovalIds: [approval.approvalId] })],
    3: [runState(3, "cancel_requested", { partial: true, cancelRequested: true, pendingApprovalIds: null })],
  }, {
    [read]: {
      requestId: "fixture-read", ok: true, runId, events: [],
      state: { ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "cancel_requested", cancelRequested: true },
    },
  }, 4)
  assert.deepEqual(requests, [studioRunsPath, read])
  // The frame's status shows at once with the last approval it knew; the read clears it at the same cursor.
  assert.deepEqual(shown, [
    [0, "running"], [2, "running", approval.approvalId], [3, "cancel_requested", approval.approvalId], [3, "cancel_requested"],
  ])
})

test("negotiating decisions still publishes each state immediately with its own sequence and Stop boundary", async () => {
  const { verdicts } = await send({
    2: [runState(2, "cancel_requested", { cancelRequested: true, state: {
      status: "cancel_requested", cancelRequested: true,
      stopBoundary: { phase: "waiting_safe_boundary", capabilityId: "terminal.exec" },
    } })],
    3: [runState(3, "cancel_requested", { cancelRequested: true, state: {
      status: "cancel_requested", cancelRequested: true, stopBoundary: { phase: "requested" },
    } }), frame("run_decisions", { runId, stateSeq: 3, decisions: null })],
  }, {}, 0, true)
  assert.deepEqual(verdicts.slice(1, 3), [
    [2, "cancel_requested", "waiting_safe_boundary"], [3, "cancel_requested", "requested"],
  ])
  assert.deepEqual(verdicts.at(-1), [3, "cancel_requested", "requested"])
})

test("the receipt publishes the admitted selector before asynchronous run registration can hold up follow-ups", async () => {
  const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateHelpers.ts")
  const { startCodevalancheAgentStudioExternalRun } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")
  const turnModel = { selectedModelId: "native-selector", modelChoice: {
    harnessId: "claude-code", driverId: "claude-code", connectionId: "account", modelId: "haiku",
  } }
  const running = { ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "running" as const, turnModel }
  const registered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const selectors: (string | undefined)[] = []
  const sending = startCodevalancheAgentStudioExternalRun({
    workspaceRoot, workspaceId: workspace.id, conversationId: workspace.conversationId,
    prompt: "Read.", admissionKey: "fixture-send",
    onRunStarted: async () => { registered.resolve(); await release.promise },
    onProjection: projection => selectors.push(projection.runModelBinding?.selectedModelId),
    fetchImpl: async (_url, init) => studioSendResponse([
      frame("send_receipt", { ...studioSendReceipt(init, runId, running), stateSeq: 1, decisionVersion: 1 }),
      frame("agent_event", { ...journal[0], payload: { ...journal[0].payload, nativeRunBinding: binding } }),
      frame("final_response", { requestId: "fixture-send", ok: true, runId, headSeq: 1, state: running }),
    ].join("")),
  })
  await Promise.race([registered.promise, sending])
  const duringRegistration = [...selectors]
  release.resolve()
  await sending
  assert.deepEqual(duringRegistration, ["native-selector"])
  assert.deepEqual(selectors, duringRegistration)
})
