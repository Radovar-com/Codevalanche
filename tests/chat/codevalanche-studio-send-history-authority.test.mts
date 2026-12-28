import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { recordedRunState } from "../_helpers/recordedRunStates.mts"
import { readCodevalancheAgentStudioLifecycleStatus } from "../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import type { CodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import type { AgentMessageSendFrames } from "../../lib/agent/codevalancheAgentMessage.generated.ts"
import { studioRunsPath, studioSendFrame, studioSendReceipt, studioSendResponse } from "../_helpers/codevalancheStudioSendFixture.mts"

const runId = "run_projection_authority"
const workspaceRoot = "C:/synthetic/workspace"
const workspace = { id: "fixture-workspace", rootRef: `local:${workspaceRoot}`, conversationId: "fixture-conversation" }
const startedAt = "2026-11-29T09:00:00.000Z"
const finishedAt = "2026-11-29T09:00:01.000Z"
const running = { ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "running" as const, startedAt }
const finished = { ...running, status: "finished" as const, finishedAt }

async function sendToStudio(input: {
  terminalVersion?: number
  events?: CodevalancheAgentEvent[]
  decisions?: AgentMessageSendFrames["run_decisions"]
  receiptState?: CodevalancheAgentRunState
  receiptSeq?: number
  onProjection?: (projection: CodevalancheAgentStudioProjection) => void
  final: { ok: boolean; state?: Omit<CodevalancheAgentRunState, "status"> & { status: string }; error?: string }
}) {
  const events = input.events ?? [
    {
      v: 1, runId, seq: 1, kind: "run.started", payloadV: 1, ts: startedAt,
      payload: { actor: { id: "fixture", kind: "local_user" }, permissionSnapshot: [], workspace },
    },
    { v: 1, runId, seq: 2, kind: "run.finished", payloadV: input.terminalVersion ?? 1, ts: finishedAt, payload: {} },
  ]
  const requests: string[] = []
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot, workspaceId: workspace.id, conversationId: workspace.conversationId,
    prompt: "Read the sample.", admissionKey: "fixture-send", onProjection: input.onProjection,
    fetchImpl: async (url, init) => {
      requests.push(url)
      const receipt = studioSendReceipt(init, runId, input.receiptState ?? running)
      return studioSendResponse([
        studioSendFrame("send_receipt", input.decisions ? { ...receipt, stateSeq: input.receiptSeq, decisionVersion: 1 } : receipt),
        ...events.flatMap(event => [studioSendFrame("agent_event", event),
          ...(input.decisions?.stateSeq === event.seq ? [studioSendFrame("run_decisions", input.decisions)] : [])]),
        studioSendFrame("final_response", { requestId: "fixture-send", runId, headSeq: events.length, ...input.final }),
      ].join(""))
    },
  })
  assert.deepEqual(requests, [studioRunsPath])
  return result
}

test("Studio Send history displays the engine's terminal state even if local replay cannot decode the event", async () => {
  const result = await sendToStudio({ terminalVersion: 2, final: { ok: true, state: finished } })

  assert.equal(result.ok, true)
  assert.equal(result.projection.status, "finished")
  assert.ok(result.runHistoryItem)
  assert.equal(result.runHistoryItem.status, "finished")
  assert.equal(result.runHistoryItem.summary, result.projection.summary)
  assert.equal(result.runHistoryItem.lastSeq, 2)
})

test("Studio Send history waits for the engine state when an older response omits it", async () => {
  const result = await sendToStudio({ terminalVersion: 1, final: { ok: false, error: "fixture_refusal" } })

  assert.equal(result.ok, false)
  assert.equal(result.error, "fixture_refusal")
  assert.equal(result.projection?.nativeRunStatus, undefined)
  assert.equal(result.runHistoryItem, undefined, "received events cannot authorize a Studio history row")
})

test("Studio Send history keeps its workspace when the engine state omits workspace metadata", async () => {
  const result = await sendToStudio({ terminalVersion: 2, final: { ok: true, state: { ...finished, workspace: null } } })

  assert.equal(result.runHistoryItem?.workspaceRoot, workspaceRoot)
  assert.equal(result.runHistoryItem?.conversationId, workspace.conversationId)
  assert.equal(result.runHistoryItem?.status, "finished")
})

function appliedDiffJournal() {
  const binding = {
    generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "fixture-operation",
    journalLogId: "fixture-log", runId, tenantId: "fixture-tenant", userId: "fixture-user",
    workspaceId: workspace.id, conversationId: workspace.conversationId,
    origin: "studio", admissionRequestId: "fixture-send", requestSha256: "a".repeat(64),
  }
  const tool = { toolCallId: "tool_edit", capabilityId: "external_agent.run", providerId: "external-agent" }
  const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => ({
    v: 1, runId, seq, kind, payloadV: 1, ts: seq === 1 ? startedAt : finishedAt, payload,
  })
  return [
    event(1, "run.started", {
      actor: { id: binding.userId, kind: "local_user" }, permissionSnapshot: [], workspace,
      runtimeContractVersion: 1, nativeRunBinding: binding,
    }),
    event(2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: "Update the sample." } }),
    event(3, "tool.started", tool),
    event(4, "tool.resolved", { ...tool, output: {
      assistantMessage: "Updated the sample.", worktreePath: workspaceRoot,
      diffArtifact: { artifactId: "fixture-diff", format: "unified_diff", content: "diff --git a/sample.txt b/sample.txt\n--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-before\n+after\n" },
    } }),
    event(5, "external_diff.decided", {
      approvalId: "external_diff_tool_edit", toolCallId: tool.toolCallId, artifactId: "fixture-diff",
      decision: "approve", result: "applied", applied: true, disposedSandbox: false, changedPaths: ["sample.txt"],
    }),
    event(6, "run.finished", { reason: "external_agent_conversation_completed" }),
  ]
}

test("Studio Send history omits an unknown native status and still presents the applied diff", async () => {
  const events = appliedDiffJournal()
  const state = { ...recordedRunState(events), status: "future_status" }
  const result = await sendToStudio({ events, final: { ok: true, state } })

  assert.equal(result.ok, true)
  assert.ok(result.runHistoryItem)
  assert.equal(result.runHistoryItem.status, "external_diff_decided")
  assert.equal(result.runHistoryItem.nativeRunStatus, undefined)
})

test("Studio Send keeps the applied diff while the native lifecycle moves from running to finished", async () => {
  const events = appliedDiffJournal()
  const last = events.pop()!
  events.push({ ...last, kind: "run.checkpointed", payload: {} }, { ...last, seq: last.seq + 1 })
  const seen: Array<{ display: string; lifecycle: string | undefined }> = []
  const result = await sendToStudio({
    events, receiptSeq: 5, receiptState: { ...recordedRunState(events.slice(0, 5)), status: "running" },
    decisions: { runId, stateSeq: 6, decisions: { status: "running", cancelRequested: false,
      pendingApprovalIds: [], requestedApprovalToolIds: [], question: null, planId: null,
      runningExternalToolCallId: null, activeTool: null } },
    final: { ok: true, state: recordedRunState(events) },
    onProjection: projection => seen.push({ display: projection.status, lifecycle: readCodevalancheAgentStudioLifecycleStatus(projection) }),
  })

  // P09 P7: the shown status has the engine's lifecycle; the applied diff stays in the projection.
  assert.deepEqual(seen, [
    { display: "running", lifecycle: "running" },
    { display: "running", lifecycle: "running" },
  ])
  assert.equal(result.projection?.status, "external_diff_decided")
  assert.equal(readCodevalancheAgentStudioLifecycleStatus(result.projection), "finished")
  assert.equal(result.runHistoryItem?.nativeRunStatus, result.projection?.nativeRunStatus)
})
