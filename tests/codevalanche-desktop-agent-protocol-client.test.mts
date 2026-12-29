import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT,
  createCodevalancheAgentProtocolRequestId,
  executeCodevalancheAgentProtocolPrompt,
  getCodevalancheAgentRunHistory,
  rejectCodevalancheAgentRunApproval,
  requestCodevalancheAgentExternalRun,
  requestCodevalancheAgentFileWrite,
  getCodevalancheAgentRunEvents,
  requestCodevalancheAgentTool,
  runCodevalancheAgentNextActionsStreamed,
  startCodevalancheAgentProtocolRun,
  type CodevalancheAgentProtocolFetch,
} from "../lib/agent/codevalancheAgentProtocolClient.ts"
import { buildStudioClientResultFromResponse } from
  "../lib/agent/codevalancheAgentStudioClientResults.ts"
import { createEmptyCodevalancheChatKernelState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { ClaudeCliModelIdValidationError } from "../lib/desktop/claudeCliInvocationIdentity.ts"

function createFetchRecorder() {
  const calls: Array<{ input: string; init?: { method?: string; headers?: Record<string, string>; body?: string; cache?: RequestCache } }> = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (input, init) => {
    calls.push({ input, init })
    return {
      ok: true,
      json: async () => ({ requestId: "req", ok: true, runId: "run_1" }),
    }
  }
  return { calls, fetchImpl }
}

test("Studio client preserves a quota checkpoint and rebuilds the real suspended run projection", async () => {
  const calls: string[] = []
  const state = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run-quota",
    status: "running" as const,
  }
  const fetchImpl: CodevalancheAgentProtocolFetch = async (input) => {
    calls.push(input)
    return {
      ok: true,
      json: async () => ({
        requestId: "events-quota",
        ok: true,
        runId: "run-quota",
        state,
        events: [],
      }),
    }
  }
  const result = await buildStudioClientResultFromResponse({
    requestId: "run-quota-response",
    ok: false,
    runId: "run-quota",
    error: "subscription_quota_exhausted",
    quotaCheckpoint: {
      checkpointId: "csq_1234567890abcdef1234567890abcdef12345678",
      status: "paused_quota",
      provider: "anthropic-cli",
      modelId: "claude:claude-sonnet-5",
      authRoute: "claude_subscription",
      resetAt: "2026-07-15T10:00:00.000Z",
      rateLimitType: "five_hour",
      resumePolicy: "redispatch_same_request",
      physicalAttemptCount: 1,
    },
  }, fetchImpl)

  assert.equal(result.ok, false)
  assert.equal(result.runId, "run-quota")
  assert.equal(result.projection.runId, "run-quota")
  assert.equal(result.projection.status, "running")
  assert.equal(result.quotaCheckpoint?.checkpointId, "csq_1234567890abcdef1234567890abcdef12345678")
  assert.deepEqual(calls, ["/api/codevalanche-desktop/agent/runs/run-quota/events"])
})

test("createCodevalancheAgentProtocolRequestId returns unique robust ids", () => {
  const first = createCodevalancheAgentProtocolRequestId("req-tool")
  const second = createCodevalancheAgentProtocolRequestId("req-tool")

  assert.match(first, /^req_tool_[A-Za-z0-9_-]+/)
  assert.match(second, /^req_tool_[A-Za-z0-9_-]+/)
  assert.notEqual(first, second)
})

test("getCodevalancheAgentRunHistory reads desktop run list", async () => {
  const calls: Array<{ input: string; init?: { method?: string; headers?: Record<string, string>; body?: string; cache?: RequestCache } }> = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (input, init) => {
    calls.push({ input, init })
    return {
      ok: true,
      json: async () => ({
        ok: true,
        runs: [
          {
            runId: "run_1",
            status: "finished",
            summary: "Agent run finished.",
            durationMs: 47_625,
            workspaceId: "workspace_1",
            workspaceRoot: "C:/repo",
            workspaceRootRef: "local:C:/repo",
            conversationId: "conversation_1",
            engineLabel: "creator-local:llama3 (manual)",
            proofCardStatus: "verified",
            proofVerified: true,
            proofClaimCounts: { verified: 4, unverified: 0, unknown: 0, failed: 0, waived: 0 },
            changedPathCount: 1,
            diffDecisionResult: "applied",
            eventCount: 3,
            lastSeq: 3,
            lastTs: "2026-06-03T18:00:03.000Z",
          },
        ],
      }),
    }
  }

  const result = await getCodevalancheAgentRunHistory(fetchImpl)

  assert.equal(result.ok, true)
  assert.equal(calls[0]?.input, "/api/codevalanche-desktop/agent/runs")
  assert.equal(calls[0]?.init?.cache, "no-store")
  assert.equal(result.runs[0]?.runId, "run_1")
  assert.equal(result.runs[0]?.status, "finished")
  assert.equal(result.runs[0]?.workspaceRoot, "C:/repo")
  assert.equal(result.runs[0]?.conversationId, "conversation_1")
  assert.equal(result.runs[0]?.engineLabel, "creator-local:llama3 (manual)")
  assert.equal(result.runs[0]?.proofCardStatus, "verified")
  assert.equal(result.runs[0]?.proofVerified, true)
  assert.deepEqual(result.runs[0]?.proofClaimCounts, { verified: 4, unverified: 0, unknown: 0, failed: 0, waived: 0 })
  assert.equal(result.runs[0]?.durationMs, 47_625)
  assert.equal(result.runs[0]?.changedPathCount, 1)
  assert.equal(result.runs[0]?.diffDecisionResult, "applied")
})

test("getCodevalancheAgentRunHistory can scope reads to a local workspace root", async () => {
  const calls: Array<{ input: string; init?: { method?: string; headers?: Record<string, string>; body?: string; cache?: RequestCache } }> = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (input, init) => {
    calls.push({ input, init })
    return {
      ok: true,
      json: async () => ({ ok: true, runs: [] }),
    }
  }

  const result = await getCodevalancheAgentRunHistory({ workspaceRoot: "C:/repo with spaces", fetchImpl })

  assert.equal(result.ok, true)
  assert.equal(calls[0]?.input, "/api/codevalanche-desktop/agent/runs?workspaceRoot=C%3A%2Frepo%20with%20spaces")
  assert.equal(calls[0]?.init?.cache, "no-store")
})

test("getCodevalancheAgentRunHistory can filter durable runs by capability", async () => {
  const calls: string[] = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (input) => {
    calls.push(input)
    return { ok: true, json: async () => ({ ok: true, runs: [] }) }
  }

  const result = await getCodevalancheAgentRunHistory({
    workspaceRoot: "C:/repo",
    capabilityId: "terminal.exec",
    fetchImpl,
  })

  assert.equal(result.ok, true)
  assert.equal(
    calls[0],
    "/api/codevalanche-desktop/agent/runs?workspaceRoot=C%3A%2Frepo&capabilityId=terminal.exec",
  )
})

test("getCodevalancheAgentRunEvents preserves CodevalancheRun projection payload", async () => {
  const calls: Array<{ input: string; init?: { cache?: RequestCache } }> = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (input, init) => {
    calls.push({ input, init })
    assert.equal(input, "/api/codevalanche-desktop/agent/runs/run_1/events")
    return {
      ok: true,
      json: async () => ({
        requestId: "events",
        ok: true,
        runId: "run_1",
        events: [],
        codevalancheRun: {
          projection: {
            messages: [],
            tools: [],
            approvals: [],
            questions: [],
            errors: [],
            messageParts: [{
              id: "part:run_1:1",
              runId: "run_1",
              seq: 1,
              kind: "tool_call",
              eventKind: "tool.requested",
              title: "fs.read_file",
              body: null,
              status: "pending",
              relatedId: "tool_1",
              changedPaths: [],
              createdAt: "2026-06-03T18:00:01.000Z",
              metadata: { capabilityId: "fs.read_file" },
            }],
            droppedEvents: [],
          },
          receipts: {
            runId: "run_1",
            generatedAt: "2026-06-03T18:00:01.000Z",
            context: {
              receiptId: "run_1:context",
              runId: "run_1",
              kind: "context",
              generatedAt: "2026-06-03T18:00:01.000Z",
              availability: { status: "available", reason: null },
              source: "codevalanche_run_context",
              workspaceId: "workspace_1",
              conversationId: "run_1",
              filesUsed: ["app/page.tsx"],
              searches: null,
              commands: null,
              tokenPercent: null,
              omittedOrTruncated: null,
              pinnedOrRemoved: null,
            },
          },
        },
      }),
    }
  }

  const result = await getCodevalancheAgentRunEvents("run_1", fetchImpl)

  assert.equal(result.ok, true)
  assert.equal(calls[0]?.init?.cache, "no-store")
  assert.equal(result.codevalancheRun?.projection.messageParts[0]?.kind, "tool_call")
  assert.deepEqual(result.codevalancheRun?.receipts.context.filesUsed, ["app/page.tsx"])
})

test("requestCodevalancheAgentTool posts a generic protocol tool request", async () => {
  const { calls, fetchImpl } = createFetchRecorder()

  await requestCodevalancheAgentTool({
    runId: "run_1",
    capabilityId: "fs.list_dir",
    providerId: "local-fs-list",
    toolCallId: "tool_1",
    toolInput: { relativePath: "." },
    deadlineAt: "2026-07-17T18:00:00.000Z",
  }, fetchImpl)

  assert.equal(calls[0].input, "/api/codevalanche-desktop/agent/runs/run_1/input")
  const body = JSON.parse(calls[0].init?.body || "{}")
  assert.equal(body.capabilityId, "fs.list_dir")
  assert.equal(body.providerId, "local-fs-list")
  assert.deepEqual(body.toolInput, { relativePath: "." })
  assert.equal(body.deadlineAt, "2026-07-17T18:00:00.000Z")
})

test("desktop shell file write helper requests fs.write_file through local provider", async () => {
  const { calls, fetchImpl } = createFetchRecorder()

  await requestCodevalancheAgentFileWrite({
    runId: "run_1",
    relativePath: "tmp/codevalanche-agent-scratch.md",
    content: "hello",
  }, fetchImpl)

  assert.equal(calls[0].input, "/api/codevalanche-desktop/agent/runs/run_1/input")
  const body = JSON.parse(calls[0].init?.body || "{}")
  assert.equal(body.capabilityId, "fs.write_file")
  assert.equal(body.providerId, "local-fs-write")
  assert.deepEqual(body.toolInput, {
    relativePath: "tmp/codevalanche-agent-scratch.md",
    content: "hello",
    encoding: "utf8",
  })
})

test("desktop shell approval helper can explicitly deny a pending approval", async () => {
  const { calls, fetchImpl } = createFetchRecorder()

  await rejectCodevalancheAgentRunApproval({
    runId: "run_1",
    approvalId: "approval_terminal_1",
    scope: "terminal.exec",
    reason: "approval_denied",
  }, fetchImpl)

  assert.equal(calls[0].input, "/api/codevalanche-desktop/agent/runs/run_1/approve")
  assert.equal(calls[0].init?.method, "POST")
  const body = JSON.parse(calls[0].init?.body || "{}")
  assert.deepEqual(body, {
    approvalId: "approval_terminal_1",
    scope: "terminal.exec",
    grant: "deny",
    batched: false,
    reason: "approval_denied",
  })
})

test("desktop shell external run can carry a separate display prompt", async () => {
  const { calls, fetchImpl } = createFetchRecorder()

  await requestCodevalancheAgentExternalRun({
    runId: "run_1",
    workspaceRoot: "C:/repo",
    prompt: "<codevalanche_user_profile>\nProfile\n</codevalanche_user_profile>\n\nchange the button text",
    displayPrompt: "change the button text",
    selectedModelId: "claude:haiku",
  }, fetchImpl)

  const body = JSON.parse(calls[0].init?.body || "{}")
  assert.equal(body.toolInput.prompt.includes("codevalanche_user_profile"), true)
  assert.equal(body.toolInput.displayPrompt, "change the button text")
  assert.equal(body.toolInput.selectedModelId, "claude:haiku")
})

test("protocol start and external requests refuse raw unsafe Claude ids before trimming or HTTP", async () => {
  const { calls, fetchImpl } = createFetchRecorder()
  for (const selectedModelId of [
    "claude:--dangerously-skip-permissions", "anthropic-cli:-x", "claude:future model",
    " claude:claude-opus-5", "claude:claude-opus-5 ", "claude:claude-opus-5\r\n", "claude:future\u0000model",
  ]) {
    const input = { runId: "run_unsafe_model", workspaceRoot: "C:/repo", prompt: "keep prompt", selectedModelId }
    await assert.rejects(startCodevalancheAgentProtocolRun(input, fetchImpl), ClaudeCliModelIdValidationError)
    await assert.rejects(requestCodevalancheAgentExternalRun(input, fetchImpl), ClaudeCliModelIdValidationError)
  }
  assert.deepEqual(calls, [])
  const selectedModelId = "claude:Future_Model.v6:build-20261006+Case"
  const input = { runId: "run_opaque_model", workspaceRoot: "C:/repo", prompt: "keep prompt", selectedModelId }
  await startCodevalancheAgentProtocolRun(input, fetchImpl)
  await requestCodevalancheAgentExternalRun(input, fetchImpl)
  assert.equal(JSON.parse(calls[0].init?.body || "{}").engine.selectedModelId, selectedModelId)
  assert.equal(JSON.parse(calls[1].init?.body || "{}").toolInput.selectedModelId, selectedModelId)
})

test("desktop shell external run preserves a canonical display prompt byte-for-byte", async () => {
  const { calls, fetchImpl } = createFetchRecorder()
  const displayPrompt = "\n  păstrează Unicode-ul 🎨 și spațiile \t\n"

  await requestCodevalancheAgentExternalRun({
    runId: "run_1",
    workspaceRoot: "C:/repo",
    prompt: displayPrompt,
    displayPrompt,
    selectedModelId: "codex:auto",
  }, fetchImpl)

  const body = JSON.parse(calls[0].init?.body || "{}")
  assert.equal(body.toolInput.displayPrompt, displayPrompt)
})

test("external run request identity is stable per durable run and distinct across runs", async () => {
  const { calls, fetchImpl } = createFetchRecorder()
  const input = {
    workspaceRoot: "C:/repo",
    prompt: "same admitted prompt",
    selectedModelId: "codex:gpt-5.6",
  }

  await requestCodevalancheAgentExternalRun({ ...input, runId: "run_admission_one" }, fetchImpl)
  await requestCodevalancheAgentExternalRun({ ...input, runId: "run_admission_one" }, fetchImpl)
  await requestCodevalancheAgentExternalRun({ ...input, runId: "run_admission_two" }, fetchImpl)

  const toolCallIds = calls.map((call) => JSON.parse(call.init?.body || "{}").toolCallId)
  assert.equal(toolCallIds[0], toolCallIds[1])
  assert.notEqual(toolCallIds[0], toolCallIds[2])
})

test("streamed run returns on final response without waiting for stream close", async () => {
  const encoder = new TextEncoder()
  let cancelled = false
  const events: string[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("agent_event", {
        v: 1,
        runId: "run_1",
        seq: 1,
        ts: "2026-06-03T18:00:01.000Z",
        kind: "tool.started",
        payloadV: 1,
        payload: {
          toolCallId: "external_1",
          capabilityId: "external_agent.run",
          providerId: "external-agent",
        },
      })))
      controller.enqueue(encoder.encode(sse("final_response", {
        requestId: "run",
        ok: true,
        runId: "run_1",
        state: {
          runId: "run_1",
          status: "running",
          pendingApprovalIds: [],
          toolCalls: [],
          evidence: [],
          approvals: [],
          externalDiffDecisions: [],
          planProposals: [],
          cancelRequested: false,
          failedReason: null,
        },
      })))
    },
    cancel() {
      cancelled = true
    },
  })

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async () => ({ ok: true, status: 200, body }),
    onEvent: (event) => events.push(event.kind),
  })

  assert.equal(result.ok, true)
  assert.equal(result.runId, "run_1")
  assert.deepEqual(events, ["tool.started"])
  assert.equal(cancelled, true)
})

test("streamed run replays the durable projection before accepting a final response after lag", async () => {
  const encoder = new TextEncoder()
  const replayedEvent = {
    v: 1,
    runId: "run_1",
    seq: 1,
    ts: "2026-07-17T00:00:01.000Z",
    kind: "tool.stdout",
    payloadV: 1,
    payload: { toolCallId: "tool_1", chunk: "durable" },
  }
  const finalState = {
    runId: "run_1",
    status: "running",
    pendingApprovalIds: [],
    toolCalls: [],
    evidence: [],
    approvals: [],
    externalDiffDecisions: [],
    planProposals: [],
    cancelRequested: false,
    failedReason: null,
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("lagged", {
        runId: "run_1",
        logId: "codevalanche_agent_event_log_v1",
        fromSeq: 1,
        toSeq: 1,
        count: 1,
        recovery: "durable_replay_required",
      })))
      controller.enqueue(encoder.encode(sse("final_response", {
        requestId: "run",
        ok: true,
        runId: "run_1",
        state: finalState,
      })))
    },
  })
  const calls: string[] = []
  const delivered: number[] = []
  const diagnostics: string[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      calls.push(input)
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      if (/\/events(?:\?afterSeq=\d+)?$/u.test(input)) { // Lot G — G3 (TR-13): the cursor read too
        const afterSeq = Number(/afterSeq=(\d+)/u.exec(input)?.[1] ?? "0") // Lot G — G3 (TR-13)
        return {
          ok: true,
          json: async () => ({
            requestId: "events",
            ok: true,
            runId: "run_1",
            state: finalState,
            events: [replayedEvent].filter((event) => event.seq > afterSeq), // Lot G — G3 (TR-13)
          }),
        }
      }
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: (event) => delivered.push(event.seq),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
  })

  assert.equal(result.ok, true)
  assert.deepEqual(delivered, [1])
  assert.deepEqual(diagnostics, ["sse_projection_lagged"])
  // Lot G — G1 (TR-01): the lag is caught up from the log at once, and the end
  // reads it again for the tail the server never sends after a lag.
  // Lot G — G3 (TR-13): that end read starts at the cursor, not at the run's start.
  assert.deepEqual(calls, [
    "/api/codevalanche-desktop/agent/runs/run_1/run/stream",
    "/api/codevalanche-desktop/agent/runs/run_1/events",
    "/api/codevalanche-desktop/agent/runs/run_1/events?afterSeq=1", // Lot G — G3 (TR-13)
  ])
})

test("streamed run replays the durable projection before returning a streamed error after lag", async () => {
  const encoder = new TextEncoder()
  const replayedEvent = {
    v: 1,
    runId: "run_1",
    seq: 1,
    ts: "2026-07-17T00:00:01.000Z",
    kind: "run.failed",
    payloadV: 1,
    payload: { reason: "provider_failed" },
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("lagged", {
        runId: "run_1",
        logId: "codevalanche_agent_event_log_v1",
        fromSeq: 1,
        toSeq: 1,
        count: 1,
        recovery: "durable_replay_required",
      })))
      controller.enqueue(encoder.encode(sse("error", { message: "provider_failed" })))
    },
  })
  const calls: string[] = []
  const delivered: number[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      calls.push(input)
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      if (/\/events(?:\?afterSeq=\d+)?$/u.test(input)) { // Lot G — G3 (TR-13): the cursor read too
        const afterSeq = Number(/afterSeq=(\d+)/u.exec(input)?.[1] ?? "0") // Lot G — G3 (TR-13)
        return {
          ok: true,
          json: async () => ({
            requestId: "events",
            ok: true,
            runId: "run_1",
            events: [replayedEvent].filter((event) => event.seq > afterSeq), // Lot G — G3 (TR-13)
          }),
        }
      }
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: (event) => delivered.push(event.seq),
  })

  assert.equal(result.ok, false)
  assert.equal(result.error, "provider_failed")
  assert.deepEqual(delivered, [1])
  // Lot G — G1 (TR-01): caught up at once on the lag, and read again at the end.
  // Lot G — G3 (TR-13): that end read starts at the cursor.
  assert.deepEqual(calls, [
    "/api/codevalanche-desktop/agent/runs/run_1/run/stream",
    "/api/codevalanche-desktop/agent/runs/run_1/events",
    "/api/codevalanche-desktop/agent/runs/run_1/events?afterSeq=1", // Lot G — G3 (TR-13)
  ])
})

test("streamed run restores state from events when final response is missing", async () => {
  const encoder = new TextEncoder()
  const resolvedState = {
    runId: "run_1",
    status: "running",
    pendingApprovalIds: [],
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
    evidence: [],
    approvals: [],
    externalDiffDecisions: [],
    planProposals: [],
    cancelRequested: false,
    failedReason: null,
  }
  const resolvedEvent = {
    v: 1,
    runId: "run_1",
    seq: 9,
    ts: "2026-06-03T18:00:09.000Z",
    kind: "tool.resolved",
    payloadV: 1,
    payload: {
      toolCallId: "external_1",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      output: resolvedState.toolCalls[0].output,
    },
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("agent_event", resolvedEvent)))
      controller.close()
    },
  })
  const calls: string[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      calls.push(input)
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      if (input.endsWith("/events")) {
        return {
          ok: true,
          json: async () => ({
            requestId: "events",
            ok: true,
            runId: "run_1",
            state: resolvedState,
            events: [resolvedEvent],
          }),
        } as any
      }
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: () => undefined,
  })

  assert.equal(result.ok, true)
  assert.equal(result.runId, "run_1")
  assert.equal(result.state?.toolCalls[0]?.status, "resolved")
  assert.deepEqual(calls, [
    "/api/codevalanche-desktop/agent/runs/run_1/run/stream",
    "/api/codevalanche-desktop/agent/runs/run_1/events",
  ])
})

test("streamed run returns trailing SSE error before recovery", async () => {
  const encoder = new TextEncoder()
  const event = {
    v: 1,
    runId: "run_1",
    seq: 1,
    ts: "2026-06-03T18:00:01.000Z",
    kind: "tool.started",
    payloadV: 1,
    payload: {
      toolCallId: "external_1",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
    },
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("agent_event", event)))
      controller.enqueue(encoder.encode('event: error\ndata: {"message":"stream exploded"}'))
      controller.close()
    },
  })
  const calls: string[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      calls.push(input)
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      throw new Error("events_recovery_should_not_be_called")
    },
    onEvent() {},
  })

  assert.equal(result.ok, false)
  assert.equal(result.error, "stream exploded")
  assert.equal(result.requestId, "req_run_stream_error")
  assert.deepEqual(calls, ["/api/codevalanche-desktop/agent/runs/run_1/run/stream"])
})

test("streamed run cancels an open reader on early SSE error", async () => {
  const encoder = new TextEncoder()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("error", { message: "stream exploded early" })))
    },
    cancel() {
      cancelled = true
    },
  })

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async () => ({ ok: true, status: 200, body }),
    onEvent() {},
  })

  assert.equal(result.ok, false)
  assert.equal(result.error, "stream exploded early")
  assert.equal(cancelled, true)
})

test("streamed run reports malformed SSE events before recovery", async () => {
  const encoder = new TextEncoder()
  const state = {
    runId: "run_1",
    status: "running",
    pendingApprovalIds: [],
    toolCalls: [],
    evidence: [],
    approvals: [],
    externalDiffDecisions: [],
    planProposals: [],
    cancelRequested: false,
    failedReason: null,
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("event: agent_event\ndata: {not-json}\n\n"))
      controller.close()
    },
  })
  const diagnostics: Array<{ level: string; code: string; message: string }> = []
  const calls: string[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      calls.push(input)
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      if (input.endsWith("/events")) {
        return {
          ok: true,
          json: async () => ({
            requestId: "events",
            ok: true,
            runId: "run_1",
            state,
            events: [],
          }),
        } as any
      }
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent() {},
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })

  assert.equal(result.ok, false)
  assert.equal(result.error, "stream_run_no_final_response")
  assert.deepEqual(calls, ["/api/codevalanche-desktop/agent/runs/run_1/run/stream"])
  assert.deepEqual(diagnostics, [{
    level: "warn",
    code: "malformed_sse_event",
    message: "Ignored malformed SSE event in streamed run.",
  }])
})

test("streamed run reports known SSE events with malformed payloads", async () => {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("agent_event", { runId: "run_1", kind: "tool.started" })))
      controller.close()
    },
  })
  const diagnostics: Array<{ code: string }> = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async () => ({ ok: true, status: 200, body }),
    onEvent() {},
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })

  assert.equal(result.ok, false)
  assert.equal(result.error, "stream_run_no_final_response")
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.code), ["malformed_sse_event"])
})

test("streamed run replays an agent event larger than 1 MiB without cancelling model work", async () => {
  const encoder = new TextEncoder()
  const largeText = "x".repeat(CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT + 1024)
  const largeEvent = {
    v: 1,
    runId: "run_1",
    seq: 1,
    ts: "2026-07-15T01:00:00.000Z",
    kind: "assistant.message",
    payloadV: 1,
    payload: { text: largeText },
  }
  const finalResponse = {
    requestId: "req-large-event",
    ok: true,
    runId: "run_1",
    state: { runId: "run_1", status: "finished" },
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("agent_event", largeEvent)))
      controller.enqueue(encoder.encode(sse("final_response", finalResponse)))
      controller.close()
    },
  })
  const diagnostics: Array<{ code: string }> = []
  const calls: string[] = []
  const delivered: typeof largeEvent[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      calls.push(input)
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      if (input.endsWith("/events")) {
        return {
          ok: true,
          json: async () => ({ ...finalResponse, events: [largeEvent] }),
        } as any
      }
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: (event) => delivered.push(event as typeof largeEvent),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })

  assert.equal(result.ok, true)
  assert.equal(delivered.length, 1)
  assert.equal((delivered[0]?.payload as { text: string }).text, largeText)
  assert.deepEqual(calls, [
    "/api/codevalanche-desktop/agent/runs/run_1/run/stream",
    "/api/codevalanche-desktop/agent/runs/run_1/events",
  ])
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.code), [
    "sse_projection_replayed_from_durable_log",
  ])
})

// ---------------------------------------------------------------------------
// Mandate 14.4: the cursor is the last CONTINUOUSLY applied seq, not the
// highest one seen. An oversized frame opens a gap; nothing later may be
// applied over that gap, and recovery is only "recovery" once it is closed.
// ---------------------------------------------------------------------------

function largeEventStreamFixture() {
  const largeText = "x".repeat(CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT + 1024)
  const event = (seq: number, text: string) => ({
    v: 1,
    runId: "run_1",
    seq,
    ts: "2026-09-13T01:00:00.000Z",
    kind: "assistant.message",
    payloadV: 1,
    payload: { text },
  })
  const finalResponse = {
    requestId: "req-gap",
    ok: true,
    runId: "run_1",
    state: { runId: "run_1", status: "finished" },
  }
  return { events: [event(1, "first"), event(2, largeText), event(3, "last")], finalResponse }
}

function streamOf(frames: readonly string[]) {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
}

test("an event that arrives after an oversized frame is applied in order, once, before recovery is claimed", async () => {
  const { events, finalResponse } = largeEventStreamFixture()
  const body = streamOf([
    ...events.map((event) => sse("agent_event", event)),
    sse("final_response", finalResponse),
  ])
  const delivered: number[] = []
  const cursors: number[] = []
  const diagnostics: string[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      // Lot G — G3 (TR-13): the run's log answers its cursor reads too, as the
      // server does (the catch-up and the end's replay both read from the cursor).
      if (/\/events(?:\?afterSeq=\d+)?$/u.test(input)) {
        const afterSeq = Number(/afterSeq=(\d+)/u.exec(input)?.[1] ?? "0") // Lot G — G3 (TR-13)
        return { ok: true, json: async () => ({ ...finalResponse, events: events.filter((event) => event.seq > afterSeq) }) } as any // Lot G — G3 (TR-13): filtered
      }
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: (event) => delivered.push(event.seq),
    onEventCursor: (seq) => cursors.push(seq),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
  })

  assert.deepEqual(delivered, [1, 2, 3], "the skipped event is delivered, and nothing is delivered twice")
  assert.deepEqual(cursors, [1, 2, 3], "the cursor never runs ahead of what was applied")
  assert.equal(result.ok, true)
  assert.deepEqual(diagnostics, ["sse_projection_replayed_from_durable_log"])
})

test("a gap the durable log cannot close is reported as incomplete, never as ok", async () => {
  const { events, finalResponse } = largeEventStreamFixture()
  const body = streamOf([
    ...events.map((event) => sse("agent_event", event)),
    sse("final_response", finalResponse),
  ])
  const delivered: number[] = []
  const diagnostics: string[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      if (input.endsWith("/events")) {
        // The durable log answers without the event the parser dropped.
        return {
          ok: true,
          json: async () => ({ ...finalResponse, events: [events[0], events[2]] }),
        } as any
      }
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: (event) => delivered.push(event.seq),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
  })

  assert.equal(result.ok, false, "an unrecovered gap may not be presented as a finished run")
  assert.equal(result.error, "stream_run_incomplete_projection")
  assert.deepEqual(delivered, [1], "an event may not be applied over an open gap")
  assert.ok(
    diagnostics.includes("sse_projection_recovery_incomplete"),
    `recovery failure must be reported, saw ${JSON.stringify(diagnostics)}`,
  )
})

test("a repeated event neither moves the cursor nor reaches the callbacks twice", async () => {
  const { events, finalResponse } = largeEventStreamFixture()
  const body = streamOf([
    sse("agent_event", events[0]),
    sse("agent_event", events[0]),
    sse("agent_event", events[2]),
    sse("agent_event", events[2]),
    sse("final_response", finalResponse),
  ])
  const delivered: number[] = []
  const cursors: number[] = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent: (event) => delivered.push(event.seq),
    onEventCursor: (seq) => cursors.push(seq),
  })

  assert.equal(result.ok, true)
  assert.deepEqual(delivered, [1, 3], "each sequence is applied exactly once")
  assert.deepEqual(cursors, [1, 3])
})

test("streamed run returns a final response larger than 1 MiB through durable replay", async () => {
  const encoder = new TextEncoder()
  const largeText = "z".repeat(CODEVALANCHE_AGENT_PROTOCOL_SSE_PROJECTION_BUFFER_CHAR_LIMIT + 2048)
  const largeResponse = {
    requestId: "req-large-final",
    ok: true,
    runId: "run_1",
    state: {
      runId: "run_1",
      status: "finished",
      evidence: [{ kind: "summary", content: largeText }],
    },
    events: [],
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("final_response", largeResponse)))
      controller.close()
    },
  })
  const calls: string[] = []
  const diagnostics: Array<{ code: string }> = []

  const result = await runCodevalancheAgentNextActionsStreamed("run_1", {
    fetchImpl: async (input) => {
      calls.push(input)
      if (input.endsWith("/run/stream")) return { ok: true, status: 200, body }
      if (input.endsWith("/events")) return { ok: true, json: async () => largeResponse } as any
      throw new Error(`unexpected request: ${input}`)
    },
    onEvent() {},
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })

  assert.equal(result.ok, true)
  assert.equal((result.state?.evidence[0] as { content: string }).content, largeText)
  // Lot G — G1 (TR-01): the dropped frame is caught up at once; the stream then
  // ends without a final response it could read, so the end reads the run again.
  assert.deepEqual(calls, [
    "/api/codevalanche-desktop/agent/runs/run_1/run/stream",
    "/api/codevalanche-desktop/agent/runs/run_1/events",
    "/api/codevalanche-desktop/agent/runs/run_1/events",
  ])
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.code), [
    "sse_projection_replayed_from_durable_log",
  ])
})

function sse(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

test("startCodevalancheAgentProtocolRun carries the per-run modelChoice binding into the engine block", async () => {
  const { calls, fetchImpl } = createFetchRecorder()

  await startCodevalancheAgentProtocolRun({
    workspaceRoot: "C:/repo",
    prompt: "hello",
    selectedModelId: "codex:gpt-5.5-codex",
    modelChoice: {
      connectionId: "conn_0123456789abcdef",
      driverId: "codex",
      modelId: "gpt-5.5-codex",
      harnessId: "codex",
    },
  }, fetchImpl)

  const body = JSON.parse(calls[0].init?.body || "{}")
  assert.deepEqual(body.engine.modelChoice, {
    connectionId: "conn_0123456789abcdef",
    driverId: "codex",
    modelId: "gpt-5.5-codex",
    harnessId: "codex",
  })

  // Absent binding stays absent — legacy starts serialize exactly as before.
  const { calls: legacyCalls, fetchImpl: legacyFetch } = createFetchRecorder()
  await startCodevalancheAgentProtocolRun({
    workspaceRoot: "C:/repo",
    prompt: "hello",
    selectedModelId: "codex:gpt-5.5-codex",
  }, legacyFetch)
  const legacyBody = JSON.parse(legacyCalls[0].init?.body || "{}")
  assert.equal("modelChoice" in legacyBody.engine, false)
})

test("startCodevalancheAgentProtocolRun carries the exact goal binding in the durable run start", async () => {
  const { calls, fetchImpl } = createFetchRecorder()
  const goal = {
    id: "goal_release_recovery",
    objective: "Prove recovery before release",
    conversationId: "conversation-recovery",
    statusAtStart: "active" as const,
    evidencePolicyVersion: 1 as const,
  }

  await startCodevalancheAgentProtocolRun({
    workspaceRoot: "C:/repo",
    conversationId: goal.conversationId,
    prompt: "continue the active goal",
    goal,
    selectedModelId: "codex:gpt-5.5-codex",
  }, fetchImpl)

  const body = JSON.parse(calls[0].init?.body || "{}")
  assert.deepEqual(body.goal, goal)
})

// ui-1141 item 4 (9 Nov 2026): several projects may share one folder and each
// works by its own id. A start names its project; without one it sends no
// placeholder project ("desktop-workspace" was retired), so the desktop
// resolves the folder alone instead of reading a made-up id.
test("a run start names its project, and never a placeholder project", async () => {
  const bodies: Array<{ workspace: { id: unknown; rootRef: string } }> = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return { ok: true, json: async () => ({ ok: true, runId: "run_1" }) } as Response
  }
  await startCodevalancheAgentProtocolRun({ workspaceRoot: "C:/shared", workspaceId: " cws_travel_west ", prompt: "p", selectedModelId: "codex:gpt-5.5" }, fetchImpl)
  await startCodevalancheAgentProtocolRun({ workspaceRoot: "C:/shared", prompt: "p", selectedModelId: "codex:gpt-5.5" }, fetchImpl)
  assert.deepEqual(bodies.map(body => body.workspace.id), ["cws_travel_west", null])
  assert.deepEqual(bodies.map(body => body.workspace.rootRef), ["local:C:/shared", "local:C:/shared"])
})
