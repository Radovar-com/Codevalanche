import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import {
  cancelCodevalancheAgentStudioRun,
  fetchCodevalancheAgentStudioRunHistory,
  restoreCodevalancheAgentStudioRun,
  restoreCodevalancheAgentStudioRunSince,
  startCodevalancheAgentStudioExternalRun,
} from "../lib/agent/codevalancheAgentStudioClient.ts"
import {
  createAgentChatAdmissionCancelLatch,
  stopAgentChatDesktopRun,
} from "../app/studio/_components/containers/agentChatRunReceipts.ts"
import {
  readStudioSend,
  studioRunsPath,
  studioSendFrame,
  studioSendReceipt,
  studioSendResponse,
} from "./_helpers/codevalancheStudioSendFixture.mts"
import { requestCodevalancheAgentRunCancel } from "../lib/agent/codevalancheAgentProtocolClient.ts"
import { cancelCodevalancheDesktopAgentRun } from "../app/studio/_components/containers/agentChatDesktopRunCancel.ts"
import { agentMessageRoutes } from "../lib/generated/contracts/agent-message/index.ts"
import { createAgentChatSubmitFixture } from "./_helpers/agentChatSubmitFixture.mts"
import { buildCodevalancheAgentStudioProjection, type CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { isAbortError } from "../lib/ai/abort.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../lib/client-runtime/codevalancheRouteRequest.ts"
import { createCodevalancheAgentStudioRunEventLedger } from "../lib/agent/codevalancheAgentStudioRunLedger.ts"
import type { CodevalancheNativePermission } from "../lib/ai/codevalancheNativePermission.ts"
import type { CodevalancheAgentProtocolFetch } from "../lib/agent/codevalancheAgentProtocolClient.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRunState,
} from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"

test("startCodevalancheAgentStudioExternalRun forwards only bounded attachment identity", async () => {
  const { calls, fetchImpl } = createSendFetch("run_1", finishedState("run_1"))

  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo",
    prompt: "Implement the attached brief.",
    selectedModelId: "codex:gpt-5.5",
    attachmentBatchId: "cab_7",
    attachmentIds: ["cwaa_a", "cwaa_b"],
    fetchImpl,
  })

  assert.equal(result.ok, true)
  assert.deepEqual(calls.map((call) => call.input), [studioRunsPath])
  const toolInput = readStudioSend(calls[0]?.init).send.toolInput
  assert.equal(toolInput.attachmentBatchId, "cab_7")
  assert.deepEqual(toolInput.attachmentIds, ["cwaa_a", "cwaa_b"])
  assert.equal("attachmentPaths" in toolInput, false)
  assert.equal("contentBase64" in toolInput, false)
})

test("startCodevalancheAgentStudioExternalRun omits attachment identity when the turn has none", async () => {
  const { calls, fetchImpl } = createSendFetch("run_1", finishedState("run_1"))

  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo",
    prompt: "No attachments on this turn.",
    selectedModelId: "codex:gpt-5.5",
    fetchImpl,
  })

  assert.equal(result.ok, true)
  assert.deepEqual(calls.map((call) => call.input), [studioRunsPath])
  const toolInput = readStudioSend(calls[0]?.init).send.toolInput
  assert.equal("attachmentBatchId" in toolInput, false)
  assert.equal("attachmentIds" in toolInput, false)
})

test("startCodevalancheAgentStudioExternalRun sends exactly one native Fast parameter only when supplied", async () => {
  const enabled = createSendFetch("run_fast", finishedState("run_fast"))
  const enabledResult = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo",
    prompt: "Run fast.",
    selectedModelId: "codex:gpt-x",
    nativeParameter: { name: "service_tier", value: "priority" },
    fetchImpl: enabled.fetchImpl,
  })
  assert.equal(enabledResult.ok, true)
  assert.deepEqual(enabled.calls.map((call) => call.input), [studioRunsPath])
  const enabledToolInput = readStudioSend(enabled.calls[0]?.init).send.toolInput
  assert.deepEqual(enabledToolInput.nativeParameter, { name: "service_tier", value: "priority" })
  assert.equal("nativeParameters" in enabledToolInput, false, "the singular parameter must not be duplicated")

  const disabled = createSendFetch("run_off", finishedState("run_off"))
  const disabledResult = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo",
    prompt: "Run normally.",
    selectedModelId: "codex:gpt-x",
    fetchImpl: disabled.fetchImpl,
  })
  assert.equal(disabledResult.ok, true)
  assert.deepEqual(disabled.calls.map((call) => call.input), [studioRunsPath])
  const disabledToolInput = readStudioSend(disabled.calls[0]?.init).send.toolInput
  assert.equal("nativeParameter" in disabledToolInput, false)
})

test("queued Studio start binds Fast in both the durable start request and native tool request", async () => {
  const fixture = createSendFetch("run_queue_fast", finishedState("run_queue_fast"))
  const nativeParameter = { name: "service_tier", value: "priority" } as const
  const goal = {
    id: "goal_fast", objective: "Verify queued Fast runs.", conversationId: "conversation-fast",
    statusAtStart: "active", evidencePolicyVersion: 1,
  } as const
  const executionContext = { additionalFolderPaths: ["C:/shared-notes"], environment: null }
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo",
    queuePayloadVersion: 2,
    goal,
    executionContext,
    prompt: "Queued fast run",
    displayPrompt: "Queued fast run",
    promptCreatedAt: "2026-09-01T00:00:00.000Z",
    conversationId: "conversation-fast",
    promptWorkspaceRevision: "revision-fast",
    selectedModelId: "codex:gpt-fast",
    modelChoice: {
      connectionId: "account-a",
      driverId: "codex",
      modelId: "gpt-fast",
      harnessId: "codex",
    },
    reasoningEffort: "low",
    mode: "write",
    nativeParameter,
    queueClaim: {
      rowId: "pqr_fast",
      claimantId: "tab-fast",
      claimId: "claim-fast",
      snapshotSha256: "a".repeat(64),
    },
    fetchImpl: fixture.fetchImpl,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(fixture.calls.map((call) => call.input), [studioRunsPath])
  const startBody = readStudioSend(fixture.calls[0]?.init)
  assert.deepEqual(startBody.goal, goal)
  assert.equal(startBody.acceptedPrompt, "Queued fast run")
  assert.equal(startBody.workspace.queueRequest?.workspaceRevision, "revision-fast")
  assert.deepEqual(startBody.workspace.queueRequest?.executionContext, executionContext)
  assert.equal(startBody.workspace.queueRequest?.nativePermission, null)
  assert.deepEqual(startBody.workspace?.queueRequest?.nativeParameter, nativeParameter)
  assert.deepEqual(startBody.workspace?.queueRequest?.modelChoice, {
    connectionId: "account-a",
    driverId: "codex",
    modelId: "gpt-fast",
    harnessId: "codex",
  })
  const toolInput = startBody.send.toolInput
  assert.deepEqual(toolInput.executionContext, executionContext)
  assert.equal(toolInput.nativePermission, null)
  assert.equal(toolInput.submittedAt, "2026-09-01T00:00:00.000Z")
  assert.deepEqual(toolInput.nativeParameter, nativeParameter)
})

test("startCodevalancheAgentStudioExternalRun fails closed when server native permission differs from the submitted contract", async () => {
  const runId = "run_1"
  const effectivePermission = { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } } as const
  const approval = event(runId, 2, "approval.requested", {
    approvalId: "approval_remote_execute_1",
    scope: "remote.execute",
    grant: "ask",
    boundary: "provider",
  })
  const { calls, fetchImpl } = createSendFetch(
    runId,
    { ...waitingRemoteState(runId), nativePermission: effectivePermission },
    [approval],
    { ...runningState(runId), nativePermission: effectivePermission },
  )

  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo",
    prompt: "build it",
    selectedModelId: "codex:gpt-5.6-sol",
    nativePermission: {
      contractId: "codex",
      value: ":workspace",
      native: { permissions: ":workspace" },
    },
    fetchImpl,
  })

  assert.equal(result.ok, true)
  assert.equal(result.projection.status, "waiting_remote_approval")
  assert.equal(result.projection.pendingRemoteApproval?.approvalId, "approval_remote_execute_1")
  assert.equal(calls.some((call) => call.input.endsWith("/approve")), false)
  assert.equal(calls.some((call) => call.input.endsWith("/external-diff")), false)
  assert.deepEqual(calls.map((call) => call.input), [studioRunsPath])
})

test("startCodevalancheAgentStudioExternalRun streams the initial Full execution phase", async () => {
  const streamedEvents: CodevalancheAgentEvent[] = []
  const contextUpdates: unknown[] = []
  const externalDeltaEvent = event("run_1", 3, "tool.stdout", {
    toolCallId: "external_1",
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    chunk: `${JSON.stringify({
      format: "codevalanche.assistant_delta.v1",
      source: "codex_sdk",
      itemId: "item_1",
      text: "Working visibly.",
      done: false,
    })}\n`,
  })
  const contextEvent = event("run_1", 4, "tool.stdout", {
    toolCallId: "external_1",
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    chunk: JSON.stringify({
      schema: "codevalanche.harness_semantic_event.v1",
      harnessId: "codex",
      eventType: "thread/tokenUsage/updated",
      raw: {
        type: "thread/tokenUsage/updated",
        threadId: "thread-live",
        turnId: "turn-live",
        tokenUsage: { last: { totalTokens: 42_750 }, modelContextWindowTokens: 200_000 },
      },
      presentation: { kind: "generic", component: "generic_event", label: "usage" },
      links: [],
    }),
  })
  const fullPermission = {
    contractId: "codex", value: ":danger-full-access", native: { permissions: ":danger-full-access" },
  } as const
  const toolRequested = event("run_1", 2, "tool.requested", {
    toolCallId: "external_1", capabilityId: "external_agent.run", providerId: "external-agent",
    toolInput: { prompt: "build it" },
  })
  const terminal = event("run_1", 5, "run.finished", {})
  const { calls, fetchImpl } = createSendFetch(
    "run_1",
    { ...resolvedExternalState("run_1"), status: "finished", nativePermission: fullPermission },
    [toolRequested, externalDeltaEvent, contextEvent, terminal],
    { ...runningState("run_1"), nativePermission: fullPermission },
  )
  const receiptOrder: string[] = []

  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo",
    prompt: "build it",
    selectedModelId: "codex:gpt-5.5",
    modelChoice: {
      connectionId: "a".repeat(32),
      driverId: "codex",
      modelId: "gpt-5.5",
      harnessId: "codex",
    },
    nativePermission: fullPermission,
    fetchImpl,
    onRunStarted: (runId) => { receiptOrder.push(runId) },
    onEvent: (event) => {
      receiptOrder.push(String(event.seq))
      streamedEvents.push(event)
    },
    onContextOccupancy: (occupancy) => contextUpdates.push(occupancy),
  })

  assert.equal(result.ok, true)
  assert.deepEqual(calls.map((call) => call.input), [studioRunsPath])
  assert.deepEqual(receiptOrder, ["run_1", "1", "2", "3", "4", "5"])
  assert.deepEqual(streamedEvents.filter((entry) => entry.kind === "tool.stdout"), [externalDeltaEvent, contextEvent])
  assert.deepEqual(contextUpdates, [{
    kind: "retained_context",
    precision: "exact",
    source: "provider_reported",
    selectedModelId: "codex:gpt-5.5",
    connectionId: "a".repeat(32),
    activeContextTokens: 42_750,
    effectiveWindowTokens: 200_000,
  }])
})

test("finite run restoration times out independently of the live send", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const signals: AbortSignal[] = []
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    assert.ok(init?.signal)
    signals.push(init.signal)
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })
    })
  })
  const owner = new AbortController()
  const runId = "run_1"
  const reads = [
    restoreCodevalancheAgentStudioRun({ runId, signal: owner.signal }),
    restoreCodevalancheAgentStudioRunSince({
      ledger: createCodevalancheAgentStudioRunEventLedger(runId),
      fetchImpl: fetch,
      signal: owner.signal,
    }),
  ]
  assert.equal(signals.length, 2)
  assert.ok(signals.every(signal => signal !== owner.signal && !signal.aborted))
  t.mock.timers.tick(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
  const outcomes = await Promise.all(reads)
  assert.ok(outcomes.every(outcome => outcome.restoreState === "reconnecting"))
  assert.ok(signals.every(signal => signal.aborted))
  assert.equal(owner.signal.aborted, false)
})

test("a silent Send stream reattaches to the admitted run without resending", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const runId = "run-admitted-silent"
  const owner = new AbortController()
  const admitted = Promise.withResolvers<void>()
  const calls: string[] = []
  let stream!: ReadableStreamDefaultController<Uint8Array>
  let signal!: AbortSignal
  const encode = new TextEncoder()
  const fetchImpl: CodevalancheAgentProtocolFetch = async (path, init) => {
    calls.push(path)
    assert.equal(path, studioRunsPath)
    assert.ok(init?.signal)
    signal = init.signal
    const receipt = studioSendReceipt(init, runId, runningState(runId))
    return studioSendResponse(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true })
        controller.enqueue(encode.encode(studioSendFrame("send_receipt", receipt)))
      },
    }))
  }
  const pending = startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/synthetic", prompt: "Wait for the next frame.", selectedModelId: "codex:gpt-test",
    signal: owner.signal, fetchImpl,
    onRunStarted(id) {
      assert.equal(id, runId)
      admitted.resolve()
    },
  })

  await admitted.promise
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(30_000)
  stream.enqueue(encode.encode(": keepalive\n\n"))
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(39_999)
  assert.equal(signal.aborted, false, "an active stream stays attached beyond its initial deadline")
  t.mock.timers.tick(1)
  assert.equal(signal.aborted, true)
  assert.equal(owner.signal.aborted, false)

  const outcome = await pending
  assert.equal(outcome.runId, runId)
  assert.equal(outcome.error, "stream_run_transport_lost")
  assert.equal(typeof outcome.restoreSend, "function")
  assert.deepEqual(calls, [studioRunsPath])
})

test("Stop targets the admitted Send, including when its receipt is lost", async (t) => {
  const runId = "run-admission"
  const conversationKey = "fixture-workspace:fixture-conversation"
  const scope = { workspaceId: "fixture-workspace", conversationId: "fixture-conversation", conversationKey }
  const attempt = Symbol("send")
  const latch = createAgentChatAdmissionCancelLatch()
  latch.markAttempt(conversationKey, attempt)
  const calls: string[] = []
  const observed: string[] = []
  const started = journalStart(runId)
  const stopRequested = event(runId, 2, "run.cancel.requested", { reason: "user" })
  const stopConfirmed = event(runId, 3, "run.cancelled", { reason: "safe_boundary_reached" })
  const state = cancelledState(runId)
  const encoder = new TextEncoder()
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  const write = (frame: string) => writer.write(encoder.encode(frame))
  const fetchImpl: CodevalancheAgentProtocolFetch = async (url, init) => {
    calls.push(`${init?.method ?? "GET"} ${url}`)
    if (url === studioRunsPath) {
      const receipt = studioSendReceipt(init, runId, runningState(runId))
      assert.equal(latch.requestAttempt(attempt, async (id) => {
        const outcome = await stopAgentChatDesktopRun({
          runId: id,
          response: requestCodevalancheAgentRunCancel({ runId: id, reason: "user", autoCancelIfSafe: true }, fetchImpl),
        })
        assert.deepEqual(outcome, { stopped: false, pending: true })
        return outcome.stopped
      }), undefined, "Stop is pressed while the admitted Send receipt is still in transit")
      void (async () => {
        await write(studioSendFrame("send_receipt", receipt))
        await write(studioSendFrame("agent_event", started))
        await write(studioSendFrame("agent_event", stopRequested))
        await write(studioSendFrame("agent_event", stopConfirmed))
        await write(studioSendFrame("final_response", { requestId: "finished", ok: true, runId, state, headSeq: 3 }))
        await writer.close()
      })().catch(() => undefined)
      return studioSendResponse(stream.readable)
    }
    if (url === `${studioRunsPath}/${runId}/cancel`) {
      assert.equal(JSON.parse(init?.body ?? "{}").reason, "user")
      return jsonResponse({ requestId: "cancel", ok: true, runId, state: { ...runningState(runId), status: "cancel_requested" } })
    }
    throw new Error(`unexpected request: ${url}`)
  }
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo",
    prompt: "Stop this turn.",
    selectedModelId: "codex:gpt-5.5",
    fetchImpl,
    async onRunStarted(id) {
      observed.push(`receipt:${id}`)
      await latch.consumeAttempt(attempt, id, scope)
    },
    onEvent: (entry) => observed.push(entry.kind),
  })

  assert.deepEqual(calls, [`POST ${studioRunsPath}`, `POST ${studioRunsPath}/${runId}/cancel`])
  assert.deepEqual(observed, [`receipt:${runId}`, "run.started", "run.cancel.requested", "run.cancelled"])
  assert.equal(result.runId, runId)
  assert.equal(result.projection.status, "cancelled")
  t.diagnostic("Stop with a delivered receipt passed: one Cancel, requested then confirmed")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await runStopWhileAdmissionPending(t, "lost")
  await runStopWhileAdmissionPending(t, "withdraw")
})

test("an explicit Stop survives a model refresh while its admitted Send receipt is in transit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { calls, runId, projections } = await runStopWhileAdmissionPending(t, "refresh")

  assert.deepEqual(calls, [`POST ${studioRunsPath}`, `POST ${studioRunsPath}/${runId}/cancel`],
    "the admitted run must be stopped despite the model refresh")
  const terminal = projections.at(-1)
  assert.ok(terminal)
  assert.equal(terminal.runId, runId)
  assert.equal(terminal.status, "cancelled")
})

test("detaching a view with an admitted Send receipt in transit does not command Stop", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { calls, projections } = await runStopWhileAdmissionPending(t, "detach")

  assert.deepEqual(calls, [`POST ${studioRunsPath}`], "no replay, receipt lookup or Cancel after view detachment")
  assert.deepEqual(projections, [], "the detached view must not publish the late receipt")
})

test("restoreCodevalancheAgentStudioRun rebuilds projection from events only", async () => {
  const decided = decidedExternalState("run_1")
  const { calls, fetchImpl } = createStudioFetch([
    {
      requestId: "events",
      ok: true,
      runId: "run_1",
      state: decided,
      events: [],
    },
  ])

  const result = await restoreCodevalancheAgentStudioRun({ runId: "run_1", fetchImpl })

  assert.equal(result.ok, true)
  assert.equal(result.runId, "run_1")
  assert.equal(result.projection.status, "running", "P09 P7: the engine still runs the run")
  assert.equal(result.projection.externalDiffDecision?.result, "applied")
  assert.deepEqual(calls.map((call) => call.input), [
    "/api/codevalanche-desktop/agent/runs/run_1/events",
  ])
})

test("fetchCodevalancheAgentStudioRunHistory returns recent run summaries", async () => {
  const { calls, fetchImpl } = createStudioFetch([
    {
      ok: true,
      runs: [
        {
          runId: "run_1",
          status: "finished",
          summary: "Agent run finished.",
          engineLabel: "creator-local:llama3 (manual)",
          proofCardStatus: "partial",
          proofVerified: false,
          proofClaimCounts: { verified: 2, unverified: 1, unknown: 0, failed: 0, waived: 0 },
          changedPathCount: 1,
          diffDecisionResult: null,
          eventCount: 4,
          lastSeq: 4,
          lastTs: "2026-06-03T18:00:04.000Z",
        },
      ],
    },
  ])

  const result = await fetchCodevalancheAgentStudioRunHistory({ workspaceRoot: "C:/repo", fetchImpl })

  assert.equal(result.ok, true)
  assert.equal(result.runs[0]?.runId, "run_1")
  assert.equal(result.runs[0]?.engineLabel, "creator-local:llama3 (manual)")
  assert.equal(result.runs[0]?.proofCardStatus, "partial")
  assert.deepEqual(result.runs[0]?.proofClaimCounts, { verified: 2, unverified: 1, unknown: 0, failed: 0, waived: 0 })
  assert.equal(result.runs[0]?.changedPathCount, 1)
  assert.equal(calls[0].input, "/api/codevalanche-desktop/agent/runs?workspaceRoot=C%3A%2Frepo")
})

test("refreshing run history times out as a local read and reports no fresh result", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const received: Array<AbortSignal | null | undefined> = []
  t.mock.method(globalThis, "fetch", (_input: string, init?: RequestInit) => {
    const signal = init?.signal
    received.push(signal)
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  })
  const pending = fetchCodevalancheAgentStudioRunHistory({ workspaceRoot: "C:/synthetic", fetchImpl: fetch })
  assert.equal(received.length, 1)
  assert.ok(received[0] instanceof AbortSignal)
  t.mock.timers.tick(34_999)
  assert.equal(received[0].aborted, false)
  t.mock.timers.tick(1)
  assert.deepEqual(await pending, { ok: false, runs: [], error: "native_request_timeout" })
})

test("cancelCodevalancheAgentStudioRun requests cancel and rebuilds projection from events", async () => {
  const cancelled = cancelledState("run_1")
  const { calls, fetchImpl } = createStudioFetch([
    {
      requestId: "cancel",
      ok: true,
      runId: "run_1",
      state: cancelled,
    },
    {
      requestId: "events",
      ok: true,
      runId: "run_1",
      state: cancelled,
      events: [
        event("run_1", 4, "run.cancel.requested", { reason: "user" }),
        event("run_1", 5, "run.cancelled", { reason: "safe_boundary_reached" }),
      ],
    },
  ])

  const result = await cancelCodevalancheAgentStudioRun({
    projection: {
      ...buildCodevalancheAgentStudioProjection({ state: requestedExternalState("run_1") }),
      status: "running_external_agent",
      runningExternalToolCallId: "external_1",
    },
    fetchImpl,
  })

  assert.equal(result.ok, true)
  assert.equal(result.projection.status, "cancelled")
  assert.equal(calls[0].input, "/api/codevalanche-desktop/agent/runs/run_1/cancel")
  assert.equal(calls[1].input, "/api/codevalanche-desktop/agent/runs/run_1/events")
  const body = JSON.parse(calls[0].init?.body || "{}")
  assert.equal(body.reason, "user")
  assert.equal(body.autoCancelIfSafe, true)
})

for (const receiptStatus of ["cancelled", "cancel_requested"] as const) {
  test(`desktop Stop keeps its ${receiptStatus} receipt when the follow-up events read times out`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const runId = "fixture-stop"
    const target = buildCodevalancheAgentStudioProjection({ state: runningState(runId) })
    const calls: { url: string; init: RequestInit }[] = []
    t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
      calls.push({ url, init })
      if (init.method === "POST") {
        const request = JSON.parse(String(init.body))
        return Promise.resolve(Response.json({
          requestId: request.id, ok: true, runId,
          state: { ...runningState(runId), status: receiptStatus, cancelRequested: receiptStatus === "cancel_requested" },
        }))
      }
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      })
    })
    let displayed = target
    let historyRefreshes = 0
    const errors: unknown[] = []
    const actions: string[] = []
    const outcome = cancelCodevalancheDesktopAgentRun({
      projection: target,
      conversationKey: "fixture-conversation",
      isAuthorityCurrent: () => displayed.runId === runId,
      readRunningElapsedMs: () => 10,
      cancelRun: projection => cancelCodevalancheAgentStudioRun({ projection, reason: "user" }),
      setDesktopAgentProjection: projection => { displayed = projection },
      refreshRunHistory: () => { historyRefreshes++ },
      setError: error => { if (error) errors.push(error) },
      dispatchChatActionForConversation: (key, action) => {
        assert.equal(key, "fixture-conversation")
        actions.push(action.type)
      },
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls.map(({ url, init }) => [url, init.method]), [
      [agentMessageRoutes["runs.cancel"].path(runId), "POST"],
      [agentMessageRoutes["runs.events"].path(runId), "GET"],
    ])
    t.mock.timers.tick(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS - 1)
    assert.equal(calls[1].init.signal?.aborted ?? false, false)
    assert.equal(displayed, target)
    t.mock.timers.tick(1)
    assert.equal(calls[1].init.signal?.reason?.code, "native_request_timeout")
    assert.deepEqual(await outcome, { status: receiptStatus === "cancelled" ? "confirmed" : "pending" })
    assert.equal(displayed.runId, runId)
    assert.equal(displayed.status, receiptStatus)
    assert.deepEqual(errors, [])
    assert.equal(historyRefreshes, 1)
    assert.equal(calls.length, 2, "there is no second Stop or events read")
    assert.deepEqual(actions, [
      "chat/setRunningProgress", "chat/resetRunningProgress",
      ...(receiptStatus === "cancelled" ? ["chat/setRunning"] : []),
    ])
  })
}

async function runStopWhileAdmissionPending(t: TestContext, scenario: "lost" | "withdraw" | "refresh" | "detach") {
  const { createAgentChatDesktopProtocolDraftActions } = await import("../app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts")
  const { AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS } = await import("../app/studio/_components/containers/agentChatDesktopRunFollow.ts")
  await import("../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts")
  const { CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE } = await import("../app/studio/_components/containers/studioRunContextGuard.ts")
  const fixture = createAgentChatSubmitFixture()
  const { ports, draft } = fixture
  const scope = ports.getActiveRunContext()
  const latch = ports.admissionCancelLatchRef.current
  const projections: CodevalancheAgentStudioProjection[] = []
  const actions = createAgentChatDesktopProtocolDraftActions({
    ...ports,
    getConversationChatState: () => fixture.entryPorts.chat,
    directRunServerRunIdsRef: { current: new Map() },
    captureComposerDraftHydrationState: () => ({ isContentCurrent: () => true }),
    clearDesktopAgentProjectionForNewRun() {},
    resolveRunnableActiveGoalForRun: () => null,
    notifyCodevalancheDesktopRunCompleted: async () => {},
    notifyCodevalancheDesktopRunFailed: async () => {},
    setDesktopAgentProjectionForConversation(_key, projection) {
      if (projection) projections.push(projection)
    },
    setLiveContextOccupancyForConversation() {},
    clearSubmittedComposerDraft() {},
    refreshDesktopAgentRunHistory() {},
    abortAgentRunIfContextStale: () => false,
    throwIfAgentRunContextStale() {},
    isAgentRunContextCurrent: () => true,
    isAbortError,
    handleStreamEvent: () => null,
    clearSubmittedLocalChatAttachments() {},
    removeTransientLocalChatEntries() {},
    modelAuthorityIdentity: ports.latestModelAuthorityIdentityRef.current,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    requestSettledRunRefresh() {},
    reportRunOutcome() {},
    markQueuedClaimStarted: async () => {},
    postGoalActionForConversation: async () => {},
    refreshActiveGoalEvidence: async () => {},
  })

  const runId = `run-${scenario}-receipt`
  const receiptPath = agentMessageRoutes["admissions.receipt"].path
  let receipt: ReturnType<typeof studioSendReceipt> | undefined
  let admittedCommand: unknown
  let stopLatched = false
  let canControl = true
  let cancelled = false
  let publishCancellation: (() => void) | undefined
  const calls: string[] = []
  const ticket = ports.captureCurrentModelAuthorityTicket()
  assert.ok(ticket)
  t.mock.method(globalThis, "fetch", async (url: string, init?: Parameters<CodevalancheAgentProtocolFetch>[1]) => {
    calls.push(`${init?.method ?? "GET"} ${url}`)
    if (url === studioRunsPath) {
      const command = readStudioSend(init)
      if (receipt) {
        assert.deepEqual(command, admittedCommand, "repeating Send may recover only the same durable command")
        return studioSendResponse(studioSendFrame("send_receipt", receipt))
      }
      admittedCommand = command
      receipt = studioSendReceipt(init, runId, runningState(runId))
      if (scenario === "detach") {
        assert.equal(ports.activeStudioRunRegistry.abort(scope.conversationKey, CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE), true)
        return studioSendResponse(studioSendFrame("send_receipt", receipt))
      }
      const attempt = latch.attemptFor(scope.conversationKey)
      assert.ok(attempt, "the real draft action registered this Send attempt")
      assert.equal(latch.requestAttempt(attempt, async (target) => {
        const stopped = await requestCodevalancheAgentRunCancel({ runId: target, reason: "user", autoCancelIfSafe: true })
        return stopped.ok && stopped.state?.status === "cancelled"
      }), undefined)
      stopLatched = true
      if (scenario === "refresh") {
        canControl = false
        ports.latestModelAuthoritySurfaceRef.current = {
          ...ports.latestModelAuthoritySurfaceRef.current,
          modelAuthorityEpoch: "refreshed-model-catalog",
        }
        assert.equal(ports.latestModelAuthorityIdentityRef.current, ticket.modelAuthorityIdentity)
        assert.equal(ports.isRunModelAuthorityCurrent(ticket, scope), false)
        const encoder = new TextEncoder()
        const firstFrame = studioSendFrame("send_receipt", receipt)
        return studioSendResponse(new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(encoder.encode(firstFrame))
            publishCancellation = () => {
              const state = cancelledState(runId)
              stream.enqueue(encoder.encode([
                studioSendFrame("agent_event", journalStart(runId)),
                studioSendFrame("agent_event", event(runId, 2, "run.cancel.requested", { reason: "user" })),
                studioSendFrame("agent_event", event(runId, 3, "run.cancelled", { reason: "safe_boundary_reached" })),
                studioSendFrame("final_response", { requestId: "finished", ok: true, runId, state, headSeq: 3 }),
              ].join("")))
              stream.close()
            }
          },
        }))
      }
      throw new TypeError("Connection lost after admission and before send_receipt")
    }
    if (url === receiptPath) {
      assert.ok(receipt)
      const scope = JSON.parse(init?.body ?? "{}")
      assert.equal(scope.admissionKey, receipt.receipt.admissionKey)
      assert.equal(scope.workspaceId, receipt.receipt.workspaceId)
      assert.equal(scope.conversationId, receipt.receipt.conversationId)
      if (scenario === "withdraw") {
        canControl = false
        ports.latestModelAuthorityIdentityRef.current = "replacement-fixture-authority"
      }
      return Response.json({ ok: true, status: "accepted", ...receipt.receipt, incidentId: receipt.incidentId })
    }
    if (url === `${studioRunsPath}/${runId}/cancel`) {
      assert.equal(JSON.parse(init?.body ?? "{}").reason, "user")
      cancelled = true
      publishCancellation?.()
      return Response.json({ requestId: "cancel", ok: true, runId, state: cancelledState(runId) })
    }
    if (url === "/api/codevalanche-desktop/settings") return Response.json({})
    if (url === `${studioRunsPath}/${runId}/events` || url.startsWith(`${studioRunsPath}/${runId}/events?afterSeq=`)) {
      const afterSeq = Number(new URL(url, "http://localhost").searchParams.get("afterSeq"))
      const events = [journalStart(runId)]
      if (cancelled) events.push(
        event(runId, 2, "run.cancel.requested", { reason: "user" }),
        event(runId, 3, "run.cancelled", { reason: "safe_boundary_reached" }),
      )
      return Response.json({
        requestId: "events", ok: true, runId, state: cancelled ? cancelledState(runId) : runningState(runId),
        events: events.filter((entry) => entry.seq > afterSeq),
      })
    }
    throw new Error(`unexpected request: ${url}`)
  })

  const operation = actions.runCodevalancheDesktopAgentProtocolDraft(draft, scope, {
    modelAuthorityTicket: ticket, isPermissionPolicyCurrent: () => canControl,
  })
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS)
  await operation
  assert.ok(receipt, "the command was admitted before delivery of the receipt")
  assert.equal(stopLatched, scenario !== "detach", "only an explicit Stop is registered for the attempt")
  assert.equal(cancelled, scenario === "lost" || scenario === "refresh",
    `Stop must reach the admitted run only while authorized. Observed ${calls.join(", ")}`)
  if (scenario === "lost" || scenario === "withdraw") {
    assert.deepEqual(calls.filter((call) => call.startsWith("POST ")), [
      `POST ${studioRunsPath}`, `POST ${receiptPath}`,
      ...(scenario === "withdraw" ? [] : [`POST ${studioRunsPath}/${runId}/cancel`]),
    ])
  }
  t.diagnostic(calls.join(", "))
  return { calls, runId, projections }
}

function journalStart(runId: string): CodevalancheAgentEvent {
  return event(runId, 1, "run.started", {
    actor: { id: "fixture", kind: "local_user" },
    workspace: { id: "fixture-workspace", rootRef: "local:C:/repo", conversationId: "fixture-conversation" },
    permissionSnapshot: [],
  })
}

function finishedState(runId: string): CodevalancheAgentRunState {
  return { ...runningState(runId), status: "finished" }
}

// Native wire state includes the effective permission alongside the journal state.
type StudioSendState = CodevalancheAgentRunState & { nativePermission?: CodevalancheNativePermission }

function createSendFetch(
  runId: string,
  finalState: StudioSendState,
  events = [event(runId, 2, "run.finished", {})],
  admittedState: StudioSendState = runningState(runId),
) {
  const calls: { input: string; init?: Parameters<CodevalancheAgentProtocolFetch>[1] }[] = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (input, init) => {
    calls.push({ input, init })
    assert.equal(input, studioRunsPath)
    const journal = [journalStart(runId), ...events]
    return studioSendResponse([
      studioSendFrame("send_receipt", studioSendReceipt(init, runId, admittedState)),
      ...journal.map((entry) => studioSendFrame("agent_event", entry)),
      studioSendFrame("final_response", { requestId: "finished", ok: true, runId, state: finalState, headSeq: journal.at(-1)!.seq }),
    ].join(""))
  }
  return { calls, fetchImpl }
}

function createStudioFetch(payloads: unknown[]) {
  const calls: Array<{ input: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }> = []
  const queue = [...payloads]
  const fetchImpl: CodevalancheAgentProtocolFetch = async (input, init) => {
    calls.push({ input, init })
    const payload = queue.shift()
    return {
      ok: true,
      json: async () => payload,
    }
  }
  return { calls, fetchImpl }
}

function externalRunToDiffPayloads(runId: string) {
  return [
    { requestId: "start", ok: true, runId, state: runningState(runId) },
    { requestId: "tool", ok: true, runId, state: requestedExternalState(runId) },
    { requestId: "run", ok: true, runId, state: waitingRemoteState(runId) },
    {
      requestId: "events",
      ok: true,
      runId,
      state: waitingRemoteState(runId),
      events: [
        event(runId, 7, "approval.requested", {
          approvalId: "approval_remote_execute_1",
          scope: "remote.execute",
          grant: "ask",
          boundary: "run",
        }),
      ],
    },
    { requestId: "approve", ok: true, runId, state: runningState(runId) },
    { requestId: "run-after-approve", ok: true, runId, state: resolvedExternalState(runId) },
    {
      requestId: "events-after-approve",
      ok: true,
      runId,
      state: resolvedExternalState(runId),
      events: [],
    },
  ]
}

function jsonResponse(payload: unknown) {
  return {
    ok: true,
    json: async () => payload,
  }
}

function projectionWithExternalDiff(runId: string) {
  return {
    runId,
    status: "external_diff_ready" as const,
    summary: "diff",
    pendingRemoteApproval: null,
    runningExternalToolCallId: null,
    failedReason: null,
    externalDiff: {
      approvalId: "external_diff_external_1",
      toolCallId: "external_1",
      artifactId: "diff_1",
      worktreePath: "C:/repo/.codex-run/external-agent/run_1",
      changedPaths: ["app/page.tsx"],
      unifiedDiff: "--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
      unifiedDiffPreview: "--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
      previewTruncated: false,
      addedLineCount: 1,
      deletedLineCount: 1,
      evidenceCount: 1,
    },
  }
}

function runningState(runId: string): CodevalancheAgentRunState {
  return {
    ...createEmptyCodevalancheChatKernelState(),
    runId,
    status: "running",
  }
}

function requestedExternalState(runId: string): CodevalancheAgentRunState {
  return {
    ...runningState(runId),
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "requested",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
      },
    ],
  }
}

function waitingRemoteState(runId: string): CodevalancheAgentRunState {
  return {
    ...requestedExternalState(runId),
    status: "waiting_approval",
    pendingApprovalIds: ["approval_remote_execute_1"],
  }
}

function requestedLocalModelState(runId: string): CodevalancheAgentRunState {
  return {
    ...runningState(runId),
    toolCalls: [
      {
        toolCallId: "model_1",
        capabilityId: "model.invoke",
        providerId: "local-model",
        status: "requested",
        cancelPolicy: "boundary_only",
        input: {
          providerId: "creator-local",
          modelId: "creator-local:gemma3:12b",
          messages: [{ role: "user", content: "hello local" }],
        },
        stdout: [],
        stderr: [],
      },
    ],
  }
}

function resolvedLocalModelState(runId: string): CodevalancheAgentRunState {
  return {
    ...runningState(runId),
    toolCalls: [
      {
        toolCallId: "model_1",
        capabilityId: "model.invoke",
        providerId: "local-model",
        status: "resolved",
        cancelPolicy: "boundary_only",
        input: {
          providerId: "creator-local",
          modelId: "creator-local:gemma3:12b",
          messages: [{ role: "user", content: "hello local" }],
        },
        stdout: [],
        stderr: [],
        output: {
          providerId: "creator-local",
          modelId: "creator-local:gemma3:12b",
          text: "local answer",
        },
      },
    ],
  }
}

function failedLocalModelState(runId: string, message: string): CodevalancheAgentRunState {
  return {
    ...runningState(runId),
    status: "failed",
    failedReason: "model_invoke_failed",
    toolCalls: [
      {
        toolCallId: "model_1",
        capabilityId: "model.invoke",
        providerId: "local-model",
        status: "failed",
        cancelPolicy: "boundary_only",
        input: {
          providerId: "creator-local",
          modelId: "creator-local:gemma3:12b",
          messages: [{ role: "user", content: "hello local" }],
        },
        stdout: [],
        stderr: [],
        error: {
          code: "model_invoke_failed",
          message,
        },
      },
    ],
  }
}

function resolvedExternalState(runId: string): CodevalancheAgentRunState {
  return {
    ...runningState(runId),
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 1,
          diffArtifact: {
            artifactId: "diff_1",
            format: "unified_diff",
            content: "--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
    ],
  }
}

function requestedTerminalState(runId: string): CodevalancheAgentRunState {
  const resolved = resolvedExternalState(runId)
  return {
    ...resolved,
    toolCalls: [
      ...resolved.toolCalls,
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "requested",
        cancelPolicy: "reversible",
        input: {
          command: "npm run test:codevalanche-desktop",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
          externalDiffVerification: {
            approvalId: "external_diff_external_1",
            artifactId: "diff_1",
            diffSha256: "a6fc30d0baaef109d38c2a1a6ff7486ad86f9238a2dd1607d6e48373264b97e8",
            worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          },
        },
        stdout: [],
        stderr: [],
      },
    ],
  }
}

function waitingTerminalState(runId: string): CodevalancheAgentRunState {
  return {
    ...requestedTerminalState(runId),
    status: "waiting_approval",
    pendingApprovalIds: ["approval_terminal_exec_1"],
  }
}

function requestedTerminalCommandState(runId: string): CodevalancheAgentRunState {
  return {
    ...runningState(runId),
    toolCalls: [
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "requested",
        cancelPolicy: "reversible",
        input: {
          command: "Write-Output CODEVALANCHE_RUN_COMMAND_UI_PROOF_004",
          shell: "powershell",
          reason: "User-triggered Codevalanche Studio /run command.",
        },
        stdout: [],
        stderr: [],
      },
    ],
  }
}

function waitingTerminalCommandState(runId: string): CodevalancheAgentRunState {
  return {
    ...requestedTerminalCommandState(runId),
    status: "waiting_approval",
    pendingApprovalIds: ["approval_terminal_exec_1"],
  }
}

function resolvedTerminalCommandState(runId: string): CodevalancheAgentRunState {
  return {
    ...runningState(runId),
    toolCalls: [
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "reversible",
        input: {
          command: "Write-Output CODEVALANCHE_RUN_COMMAND_LOCAL_APPROVAL_001",
          shell: "powershell",
          reason: "User-triggered Codevalanche Studio /run command.",
        },
        output: {
          command: "Write-Output CODEVALANCHE_RUN_COMMAND_LOCAL_APPROVAL_001",
          exitCode: 0,
          stdout: "CODEVALANCHE_RUN_COMMAND_LOCAL_APPROVAL_001\r\n",
          stderr: "",
        },
        stdout: ["CODEVALANCHE_RUN_COMMAND_LOCAL_APPROVAL_001\r\n"],
        stderr: [],
      },
    ],
  }
}

function finishedTerminalCommandState(runId: string): CodevalancheAgentRunState {
  return {
    ...resolvedTerminalCommandState(runId),
    status: "finished",
    finishedAt: "2026-06-03T18:00:03.000Z",
  }
}

function verifiedExternalState(runId: string): CodevalancheAgentRunState {
  const resolved = resolvedExternalState(runId)
  return {
    ...resolved,
    toolCalls: [
      ...resolved.toolCalls,
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "reversible",
        input: {
          command: "npm run test:codevalanche-desktop",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
          externalDiffVerification: {
            approvalId: "external_diff_external_1",
            artifactId: "diff_1",
            diffSha256: "a6fc30d0baaef109d38c2a1a6ff7486ad86f9238a2dd1607d6e48373264b97e8",
            worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          },
        },
        stdout: ["tests passed"],
        stderr: [],
        exitCode: 0,
      },
    ],
  }
}

function decidedExternalState(runId: string): CodevalancheAgentRunState {
  return {
    ...verifiedExternalState(runId),
    externalDiffDecisions: [
      {
        approvalId: "external_diff_external_1",
        toolCallId: "external_1",
        artifactId: "diff_1",
        decision: "approve",
        result: "applied",
        status: "decided",
        applied: true,
        disposedSandbox: true,
        worktreePath: "C:/repo/.codex-run/external-agent/run_1",
        changedPaths: ["app/page.tsx"],
        diffSha256: "a".repeat(64),
        requestedAt: "2026-06-03T18:00:06.000Z",
        decidedAt: "2026-06-03T18:00:07.000Z",
      },
    ],
  }
}

function cancelledState(runId: string): CodevalancheAgentRunState {
  return {
    ...runningState(runId),
    status: "cancelled",
    cancelRequested: false,
  }
}

function event(runId: string, seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent {
  return {
    v: 1,
    runId,
    seq,
    ts: `2026-06-03T18:00:0${seq}.000Z`,
    kind,
    payloadV: 1,
    payload,
  }
}
