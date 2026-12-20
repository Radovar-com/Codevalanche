import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { applyAgentChatDesktopProtocolStreamEvent } from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { createInitialStudioState, studioReducer } from "../../app/studio/_state/studioReducer.ts"
import { validateCodevalancheAgentEventLog } from "../../lib/agent/codevalancheAgentEventLogValidation.ts"
import {
  createEmptyCodevalancheAgentRunState,
  type CodevalancheAgentApprovalPayload,
  type CodevalancheAgentEvent,
  type CodevalancheAgentRunStartedPayload,
  type CodevalancheAgentUserQuestionRequestedPayload,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import { startCodevalancheAgentStudioExternalRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import type { CodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { studioRunsPath, studioSendFrame, studioSendReceipt, studioSendResponse } from "../_helpers/codevalancheStudioSendFixture.mts"
import type { AgentMessageSendFrames } from "../../lib/agent/codevalancheAgentMessage.generated.ts"

const runId = "run_live_status_authority"
const workspaceRoot = "C:/synthetic/workspace"
const workspace = { id: "fixture-workspace", rootRef: `local:${workspaceRoot}`, conversationId: "fixture-conversation" }
const startedAt = "2026-11-29T09:00:00.000Z"
const stoppedAt = "2026-11-29T09:00:01.000Z"
const running = { ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "running" as const, startedAt }
const cancelled = { ...running, status: "cancelled" as const, cancelRequested: true, finishedAt: stoppedAt }

async function replayStoppedSend(receiptState: typeof running | typeof cancelled, terminalSeq?: number, voiceTurn = false, stateSeq?: number) {
  const requests: string[] = []
  const cursors: number[] = []
  const events: string[] = []
  const shownStatuses: Array<[number, string]> = []
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot, workspaceId: workspace.id, conversationId: workspace.conversationId,
    prompt: "Read the sample.", admissionKey: "fixture-send", voiceTurn,
    onEvent: (event) => { events.push(event.kind) },
    onEventCursor: (seq) => { cursors.push(seq) },
    onProjection: (projection) => { shownStatuses.push([cursors.at(-1) ?? 0, projection.status]) },
    fetchImpl: async (url, init) => {
      requests.push(url)
      const started = studioSendReceipt(init, runId, receiptState)
      const journal: CodevalancheAgentEvent[] = [
        { v: 1, runId, seq: 1, kind: "run.started", payloadV: 1, ts: startedAt,
          payload: { actor: { id: "fixture", kind: "local_user" }, permissionSnapshot: [], workspace } },
        { v: 1, runId, seq: 2, kind: "run.cancel.requested", payloadV: 1, ts: stoppedAt, payload: { reason: "user" } },
        { v: 1, runId, seq: 3, kind: "run.cancelled", payloadV: 1, ts: stoppedAt, payload: { reason: "user" } },
      ]
      return studioSendResponse([
        studioSendFrame("send_receipt", { ...started, ...(stateSeq ? { stateSeq } : {}), receipt: { ...started.receipt, terminalSeq } }),
        ...journal.flatMap(entry => [
          studioSendFrame("agent_event", entry),
          ...(stateSeq ? engineStateFrame(journal, entry.seq, stateSeq) : []),
        ]),
        studioSendFrame("final_response", { requestId: "fixture-send", ok: true, runId, headSeq: 3, state: cancelled }),
      ].join(""))
    },
  })
  assert.deepEqual(requests, [studioRunsPath])
  assert.deepEqual(events, ["run.started", "run.cancel.requested", "run.cancelled"])
  assert.deepEqual(cursors, [1, 2, 3])
  assert.equal(result.projection?.status, "cancelled")
  assert.equal(result.runHistoryItem?.lastSeq, 3)
  return shownStatuses
}

test("a repeated Studio Send keeps the native cancelled receipt visible while it replays the earlier Stop request", async () => {
  assert.deepEqual(await replayStoppedSend(cancelled, 3), [[0, "cancelled"]])
})

test("a Studio Send with a running receipt shows the engine's Stop and end before the final response", async () => {
  assert.deepEqual(await replayStoppedSend(running, 3, false, 1), [[0, "running"], [2, "cancel_requested"], [3, "cancelled"]])
})

// P09 P2+P3: an engine without `run_state` frames keeps its last state on screen; the client never folds the Stop itself.
test("a Studio Send from an older engine without state frames keeps its receipt state until the final response", async () => {
  assert.deepEqual(await replayStoppedSend(running, 3), [[0, "running"]])
  assert.deepEqual(await replayStoppedSend(running), [[0, "running"]])
})

test("a repeated voice Send keeps its native cancelled receipt; the earlier Stop request is not replayed over it", async () => {
  assert.deepEqual(await replayStoppedSend(cancelled, 3, true), [[0, "cancelled"]])
})

const binding: NonNullable<CodevalancheAgentRunStartedPayload["nativeRunBinding"]> = {
  generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "fixture-operation",
  journalLogId: "fixture-log", runId, tenantId: "fixture-tenant", userId: "fixture-user",
  workspaceId: workspace.id, conversationId: workspace.conversationId,
  origin: "studio", admissionRequestId: "fixture-send", requestSha256: "a".repeat(64),
}

const tool = { toolCallId: `external_${runId}`, capabilityId: "external_agent.run", providerId: "external-agent" }
const timestamp = (seq: number) => new Date(Date.parse(startedAt) + seq * 1000).toISOString()
const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent => ({
  v: 1, runId, seq, kind, payloadV: 1, payload, ts: timestamp(seq),
})

test("a nonterminal final response cannot put a confirmed Studio Stop back in progress", async () => {
  const journal = [
    event(1, "run.started", { actor: { id: binding.userId, kind: "local_user" }, workspace,
      permissionSnapshot: [], nativeRunBinding: binding, runtimeContractVersion: 1 }),
    event(2, "run.cancel.requested", { reason: "user" }),
    event(3, "run.cancelled", { reason: "user" }),
  ]
  const requests: string[] = []
  const adopted: string[] = []
  const shown: string[] = []
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot, workspaceId: workspace.id, conversationId: workspace.conversationId,
    prompt: "Read the sample.", admissionKey: "fixture-send",
    onRunStarted: id => { adopted.push(id) },
    onProjection: projection => { shown.push(projection.status) },
    fetchImpl: async (url, init) => {
      requests.push(url)
      if (url === studioRunsPath) {
        const started = studioSendReceipt(init, runId, replayCodevalancheAgentRun(journal))
        return studioSendResponse([
          studioSendFrame("send_receipt", { ...started, stateSeq: 3, receipt: { ...started.receipt, terminalSeq: 3 } }),
          ...journal.map(entry => studioSendFrame("agent_event", entry)),
          studioSendFrame("final_response", { requestId: "fixture-send", ok: true, runId, headSeq: 3, state: running }),
        ].join(""))
      }
      assert.equal(url, `${studioRunsPath}/${runId}/events?afterSeq=3&pageVersion=1&pageSize=128`)
      return Response.json({ requestId: "fixture-restore", ok: true, runId, state: replayCodevalancheAgentRun(journal), events: [] })
    },
  })
  assert.deepEqual(adopted, [runId])
  assert.deepEqual(shown, ["cancelled"])
  assert.equal(result.transportLost, true, `a live state (${result.projection?.status}) cannot confirm the end of the Send stream`)
  assert.ok(result.restoreSend)
  assert.equal((await result.restoreSend(() => {})).projection?.status, "cancelled")
  assert.deepEqual(requests, [studioRunsPath, `${studioRunsPath}/${runId}/events?afterSeq=3&pageVersion=1&pageSize=128`])
})

const operation = (eventSeq: number, seq: string, outcome: "pending" | "success", cancelEpoch = "0") => ({
  schemaVersion: 1, ownerId: "fixture-agent", runtimeInstanceId: binding.generation,
  generation: "0", seq, occurredAt: timestamp(eventSeq),
  payload: {
    version: 1, operationId: tool.toolCallId, authority: { state: "not_required", grantRef: null },
    budget: { snapshotEventSeq: null, exhausted: false }, deadlineAt: null, cancelEpoch, outcome,
  },
})

function decisionJournal(native: boolean, decisions: CodevalancheAgentEvent[]) {
  const resolvedSeq = 4 + decisions.length
  const resolvedOperationSeq = decisions.some(event => event.kind === "tool.stdout") ? "3" : "2"
  return [
    event(1, "run.started", {
      actor: { id: binding.userId, kind: "local_user" }, workspace, permissionSnapshot: [],
      ...(native ? { nativeRunBinding: binding, runtimeContractVersion: 1 } : {}),
    }),
    event(2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: "Review the sample." }, operation: operation(2, "0", "pending") }),
    event(3, "tool.started", { ...tool, operation: operation(3, "1", "pending") }),
    ...decisions,
    event(resolvedSeq, "tool.resolved", { ...tool, output: {}, operation: operation(resolvedSeq, resolvedOperationSeq, "success") }),
    event(resolvedSeq + 1, "run.finished", { reason: "external_agent_conversation_completed" }),
  ]
}

/**
 * P09 P1: an engine that sends the receipt's `stateSeq` follows each event that
 * moves its state with a `run_state` frame. The test stands in for the engine's
 * reducer; the client shows only what it is sent.
 */
function engineStateFrame(journal: CodevalancheAgentEvent[], seq: number, stateSeq: number) {
  if (seq <= stateSeq) return []
  const pick = (state: ReturnType<typeof replayCodevalancheAgentRun>) => ({
    status: state.status, cancelRequested: state.cancelRequested, pendingApprovalIds: state.pendingApprovalIds,
    pendingUserQuestion: state.pendingUserQuestion, recovery: state.recovery,
  })
  const before = pick(replayCodevalancheAgentRun(journal.slice(0, seq - 1)))
  const after = pick(replayCodevalancheAgentRun(journal.slice(0, seq)))
  if (JSON.stringify(before) === JSON.stringify(after)) return []
  return [`event: run_state\ndata: ${JSON.stringify({ runId, stateSeq: seq, partial: false, ...after })}\n\n`]
}

async function streamDecisions(
  journal: CodevalancheAgentEvent[], receiptSeq: number, voiceTurn: boolean,
  readCard: (projection: CodevalancheAgentStudioProjection) => { id: string; revision?: number } | null,
  stateSeq?: number,
  observeEvent?: (event: CodevalancheAgentEvent, projection: CodevalancheAgentStudioProjection | null, skipApprovalWaitingLabel?: true) => void,
  windows?: { negotiate: boolean; frames: Readonly<Record<number, unknown[]>> },
) {
  assert.deepEqual(validateCodevalancheAgentEventLog(journal), { ok: true, errors: [] })
  const cursors: number[] = []
  const requests: string[] = []
  const shown: Array<[number, string | null, number | null]> = []
  let displayedProjection: CodevalancheAgentStudioProjection | null = null
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot, workspaceId: workspace.id, conversationId: workspace.conversationId,
    prompt: "Review the sample.", admissionKey: "fixture-send", voiceTurn,
    onEvent: (event, skipApprovalWaitingLabel) => observeEvent?.(event, displayedProjection, skipApprovalWaitingLabel),
    onEventCursor: (seq) => { cursors.push(seq) },
    onProjection: (projection) => {
      displayedProjection = projection
      const pending = readCard(projection)
      shown.push([cursors.at(-1) ?? 0, pending?.id ?? null, pending?.revision ?? null])
    },
    fetchImpl: async (url, init) => {
      requests.push(url)
      const frames = [
        studioSendFrame("send_receipt", {
          ...studioSendReceipt(init, runId, replayCodevalancheAgentRun(journal.slice(0, receiptSeq))),
          ...(stateSeq === undefined ? {} : { stateSeq }),
          ...(windows?.negotiate ? { decisionVersion: 1 } : {}),
        }),
        ...journal.flatMap(event => [
          studioSendFrame("agent_event", event),
          ...(stateSeq !== undefined ? engineStateFrame(journal, event.seq, stateSeq) : []),
          ...(windows?.frames[event.seq] ?? []).map(frame =>
            `event: run_decisions\ndata: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`),
        ]),
        studioSendFrame("final_response", { requestId: "fixture-send", ok: true, runId, headSeq: journal.length, state: replayCodevalancheAgentRun(journal) }),
      ]
      if (!windows) return studioSendResponse(frames.join(""))
      const encoder = new TextEncoder()
      return studioSendResponse(new ReadableStream({
        async pull(controller) {
          await new Promise<void>(resolve => setImmediate(resolve))
          const frame = frames.shift()
          if (frame) controller.enqueue(encoder.encode(frame))
          else controller.close()
        },
      }))
    },
  })
  assert.deepEqual(requests, [studioRunsPath])
  assert.deepEqual(cursors, journal.map(event => event.seq))
  assert.equal(result.projection?.status, journal.at(-1)?.kind === "run.cancelled" ? "cancelled" : "finished")
  assert.equal(result.runHistoryItem?.lastSeq, journal.length)
  return shown
}

function streamQuestions({ native = true, voiceTurn = false, resume = true, legacyEngine = false } = {}) {
  const first = { requestId: "first-question", toolCallId: tool.toolCallId, providerId: tool.providerId }
  const second = { ...first, requestId: "second-question" }
  const ask = (request: typeof first, prompt: string): CodevalancheAgentUserQuestionRequestedPayload => ({
    ...request, expiresAt: "2026-11-29T10:00:00.000Z",
    questions: [{ id: "choice", prompt, multiSelect: false, allowOther: false, options: [{ id: "yes", label: "Yes" }] }],
  })
  const answers = { choice: { selectedOptionIds: ["yes"] } }
  const journal = decisionJournal(native, [
    event(4, "user_question.requested", ask(first, "Include the supporting material?")),
    event(5, "user_question.answered", { ...first, answers }),
    event(6, "user_question.resume_started", first),
    event(7, "user_question.requested", ask(second, "Include the appendix?")),
    event(8, "user_question.answered", { ...second, answers }),
    event(9, "user_question.resume_started", second),
  ])
  const receiptSeq = resume ? 7 : 1
  return streamDecisions(journal, receiptSeq, voiceTurn, ({ pendingUserQuestion: question }) =>
    question?.status === "waiting" ? { id: question.requestId, revision: question.expectedRequestRevision } : null,
  legacyEngine ? undefined : receiptSeq)
}

test("repeated native text Send never replaces the current question with an answered earlier question", async () => {
  assert.deepEqual(await streamQuestions(), [
    [0, "second-question", null], [7, "second-question", 7], [8, null, null], [9, null, null], [10, null, null], [11, null, null],
  ])
})

test("a fresh native text Send displays each question when its event arrives", async () => {
  assert.deepEqual(await streamQuestions({ resume: false }), [
    [0, null, null], [4, "first-question", 4], [5, null, null], [6, null, null],
    [7, "second-question", 7], [8, null, null], [9, null, null], [10, null, null], [11, null, null],
  ])
})

// The receipt already holds the state at its cursor: earlier questions are not replayed over it.
const questionsAfterReceipt = [[0, "second-question", null], [8, null, null], [9, null, null], [10, null, null], [11, null, null]]

test("an older journal without native binding shows question updates from the engine's frames only", async () => {
  assert.deepEqual(await streamQuestions({ native: false }), questionsAfterReceipt)
})

test("a repeated voice Send shows its question updates from the engine's frames only", async () => {
  assert.deepEqual(await streamQuestions({ voiceTurn: true }), questionsAfterReceipt)
})

test("an engine without state frames keeps the receipt's question until the final response", async () => {
  assert.deepEqual(await streamQuestions({ native: false, legacyEngine: true }), [[0, "second-question", null]])
})

const firstApproval = `native_codex_${runId}_first`
const secondApproval = `native_codex_${runId}_second`

function streamApprovals({ native = true, voiceTurn = false, resume = true, overlap = false, stateSeq, observeEvent, scope = "terminal.exec", legacyEngine = false }: {
  native?: boolean; voiceTurn?: boolean; resume?: boolean; overlap?: boolean; stateSeq?: number; legacyEngine?: boolean;
  observeEvent?: Parameters<typeof streamDecisions>[5];
  scope?: "terminal.exec" | "remote.execute";
} = {}) {
  const method = scope === "remote.execute" ? "mcpServer/elicitation/request" : "item/commandExecution/requestApproval"
  const ask = (approvalId: string, commandPreview: string): CodevalancheAgentApprovalPayload => ({
    ...tool, approvalId, scope, grant: "ask", boundary: "provider",
    nativeRequest: { harnessId: "codex", method, commandPreview, cwd: workspaceRoot },
  })
  const first = ask(firstApproval, scope === "remote.execute" ? "Read a remote sample" : "Get-Content sample.txt")
  const second = ask(secondApproval, scope === "remote.execute" ? "Read a remote appendix" : "Get-Content appendix.txt")
  const journal = decisionJournal(native, [
    event(4, "approval.requested", first),
    ...(overlap
      ? [event(5, "approval.requested", second), event(6, "approval.rejected", { ...first, grant: "deny" })]
      : [event(5, "approval.rejected", { ...first, grant: "deny" }), event(6, "approval.requested", second)]),
    event(7, "approval.granted", { ...second, grant: "auto" }),
  ])
  const receiptSeq = stateSeq ?? (resume ? (overlap ? 5 : 6) : 1)
  return streamDecisions(journal, receiptSeq, voiceTurn, ({ pendingApproval: approval }) =>
    approval ? { id: approval.approvalId, revision: approval.expectedRequestRevision } : null, legacyEngine ? undefined : receiptSeq, observeEvent)
}

test("a native running receipt never shows an approval already resolved at its snapshot, and still displays new approvals", async () => {
  assert.deepEqual(await streamApprovals({ stateSeq: 5 }), [[0, null, null], [6, secondApproval, 6], [7, null, null], [9, null, null]])
})

async function observeApprovalTimeline(stateSeq: number, scope?: "terminal.exec" | "remote.execute") {
  let state = createInitialStudioState({ previewSession: null })
  const frames: Array<{ seq: number; label: string | null; waitingLabel: string; approvalId: string | null }> = []
  await streamApprovals({ stateSeq, scope, observeEvent: (event, projection, skipApprovalWaitingLabel) => {
    applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: workspace.conversationId, assistantEntryId: "fixture-assistant", event, skipApprovalWaitingLabel,
      getConversationChatState: () => state.chat,
      dispatchChatActionForConversation: (_, action) => { state = studioReducer(state, action) },
    })
    const parts = buildCodevalancheResponseTimelineParts({
      projection, runHistory: [], isRunningAgent: true, runningMode: "chat", showLiveStatus: true,
      runningStatusLabel: state.chat.runningStatusLabel, runningElapsedMs: 0,
      runningReviewCompare: null, workspaceRevisionNotice: null,
    })
    const live = parts.find(part => part.kind === "live")
    const approval = parts.find(part => part.kind === "approval")
    frames.push({ seq: event.seq, label: live?.activity ?? live?.label ?? null,
      waitingLabel: state.chat.runningStatusLabel, approvalId: approval?.approvalId ?? null })
  } })
  assert.deepEqual(frames.map(({ seq }) => seq), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  return frames
}

for (const [scope, label] of [["terminal.exec", "Waiting to verify"], ["remote.execute", "Waiting for permission"]] as const) {
  test(`the live timeline omits ${label} for a ${scope} approval resolved at the native snapshot`, async () => {
    const frames = await observeApprovalTimeline(5, scope)
    assert.deepEqual(frames.filter(frame => frame.label === label).map(({ seq }) => seq), [6])
  })
}

test("a new native Send still shows its live waiting label as an approval arrives", async () => {
  const frames = await observeApprovalTimeline(1)
  assert.equal(frames.find(({ seq }) => seq === 4)?.label, "Waiting to verify")
})

test("a pending approval still supplies its waiting label and card when replay reaches it", async () => {
  const frames = await observeApprovalTimeline(6)
  assert.deepEqual(frames.filter(({ waitingLabel }) => waitingLabel === "Waiting to verify...").map(({ seq }) => seq), [6])
  assert.equal(frames.find(({ seq }) => seq === 6)?.approvalId, secondApproval)
})

test("repeated native text Send does not show a rejected approval while replay catches up to the current one", async () => {
  assert.deepEqual(await streamApprovals(), [[0, secondApproval, null], [6, secondApproval, 6], [7, null, null], [9, null, null]])
  assert.deepEqual(await streamApprovals({ stateSeq: 6 }), [[0, secondApproval, null], [6, secondApproval, 6], [7, null, null], [9, null, null]])
})

test("repeated native text Send displays each approval still pending at its request event", async () => {
  assert.deepEqual(await streamApprovals({ overlap: true }), [
    [0, firstApproval, null], [4, firstApproval, 4], [5, secondApproval, 5], [6, secondApproval, 5], [7, null, null], [9, null, null],
  ])
})

test("a fresh native text Send displays approvals immediately", async () => {
  assert.deepEqual(await streamApprovals({ resume: false }), [
    [0, null, null], [4, firstApproval, 4], [5, null, null], [6, secondApproval, 6], [7, null, null], [9, null, null],
  ])
})

// The receipt already holds the state at its cursor: earlier approvals are not replayed over it.
const approvalsAfterReceipt = [[0, secondApproval, null], [7, null, null], [9, null, null]]

test("an older journal without native binding shows approval updates from the engine's frames only", async () => {
  assert.deepEqual(await streamApprovals({ native: false }), approvalsAfterReceipt)
  assert.deepEqual(await streamApprovals({ native: false, stateSeq: 6 }), approvalsAfterReceipt)
})

test("a repeated voice Send shows its approval updates from the engine's frames only", async () => {
  assert.deepEqual(await streamApprovals({ voiceTurn: true }), approvalsAfterReceipt)
})

test("an engine without state frames keeps the receipt's approval until the final response", async () => {
  assert.deepEqual(await streamApprovals({ native: false, legacyEngine: true }), [[0, secondApproval, null]])
})

type DecisionFrame = AgentMessageSendFrames["run_decisions"]
type Decisions = NonNullable<DecisionFrame["decisions"]>

function decisionFrame(stateSeq: number, updates: Partial<Decisions> = {}): DecisionFrame {
  return { runId, stateSeq, decisions: {
    status: "running", cancelRequested: false, pendingApprovalIds: [], requestedApprovalToolIds: [],
    question: null, planId: null, runningExternalToolCallId: tool.toolCallId,
    activeTool: { capabilityId: tool.capabilityId, cancelPolicy: "boundary_only" }, ...updates,
  } }
}

const approvalPayload = (approvalId: string) => ({
  ...tool, approvalId, scope: "terminal.exec", grant: "ask", boundary: "provider",
  nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval", commandPreview: "Get-Content sample.txt", cwd: workspaceRoot },
})

function approvalDecisionJournal() {
  const first = approvalPayload(firstApproval)
  const second = approvalPayload(secondApproval)
  return decisionJournal(true, [
    event(4, "approval.requested", first),
    event(5, "approval.rejected", { ...first, grant: "deny", reason: "Native request withdrawn by its harness." }),
    event(6, "approval.requested", second),
    event(7, "tool.stdout", { ...tool, operation: operation(7, "2", "pending"),
      chunk: JSON.stringify({ format: "codevalanche.assistant_delta.v1", text: "A visible answer.", done: false }) }),
    event(8, "approval.granted", { ...second, grant: "auto" }),
  ])
}

const readApproval = ({ pendingApproval }: CodevalancheAgentStudioProjection) => pendingApproval
  ? { id: pendingApproval.approvalId, revision: pendingApproval.expectedRequestRevision } : null

test("native Send skips the approval withdrawn in its committed window and keeps the next card's request revision", async () => {
  const journal = approvalDecisionJournal()
  let studio = createInitialStudioState({ previewSession: null })
  const labels: string[] = []
  const textBeforeDecision: [string, string | null][] = []
  const shown = await streamDecisions(journal, 1, false, readApproval, 1, (event, projection, skipApprovalWaitingLabel) => {
    const delta = applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: workspace.conversationId, assistantEntryId: "fixture-native-decision-assistant", event, skipApprovalWaitingLabel,
      getConversationChatState: () => studio.chat,
      dispatchChatActionForConversation: (_, action) => { studio = studioReducer(studio, action) },
    })
    labels.push(studio.chat.runningStatusLabel)
    if (delta?.text) {
      textBeforeDecision.push([delta.text, projection?.pendingApproval?.approvalId ?? null])
    }
  }, { negotiate: true, frames: {
    5: [decisionFrame(5)],
    7: [decisionFrame(7, { status: "waiting_approval", pendingApprovalIds: [secondApproval] })],
    8: [decisionFrame(8)],
  } })
  assert.deepEqual(shown, [[0, null, null], [5, null, null], [7, secondApproval, 6], [8, null, null]])
  assert.equal(labels.includes("Waiting to verify..."), false)
  assert.deepEqual(textBeforeDecision, [["A visible answer.", null]])
})

test("native Send ignores decisions from another run, out of order or with malformed state", async () => {
  const journal = approvalDecisionJournal()
  const pending = { status: "waiting_approval" as const, pendingApprovalIds: [secondApproval] }
  const shown = await streamDecisions(journal, 1, false, readApproval, 1, undefined, {
    negotiate: true, frames: {
      4: [decisionFrame(5, { pendingApprovalIds: [firstApproval] }), { ...decisionFrame(4), runId: "another-run" }],
      5: [decisionFrame(5), decisionFrame(5, { pendingApprovalIds: [firstApproval] })],
      7: ["{", "x".repeat(1_048_576), { ...decisionFrame(7), decisions: { status: "invented" } },
        decisionFrame(4, pending), decisionFrame(7, pending)],
      8: [decisionFrame(7, pending), { ...decisionFrame(8), decisions: null }],
    },
  })
  assert.deepEqual(shown, [[0, null, null], [5, null, null], [7, secondApproval, 6], [8, null, null]])
})

test("an older Send ignores unnegotiated decisions and retains immediate approval projection", async () => {
  const shown = await streamDecisions(approvalDecisionJournal(), 1, false, readApproval, 1, undefined, {
    negotiate: false, frames: { 4: [decisionFrame(4)], 5: [decisionFrame(5)] },
  })
  assert.deepEqual(shown, [[0, null, null], [4, firstApproval, 4], [5, null, null], [6, secondApproval, 6], [8, null, null], [10, null, null]])
})

test("the native question remains bound to its request when the decision head includes later output", async () => {
  const question = { requestId: "native-question", ...tool }
  const journal = decisionJournal(true, [
    event(4, "user_question.requested", { ...question, expiresAt: "2026-11-29T10:00:00.000Z",
      questions: [{ id: "selection", prompt: "Use the appendix?", multiSelect: false, allowOther: false, options: [{ id: "yes", label: "Yes" }] }] }),
    event(5, "tool.stdout", { ...tool, operation: operation(5, "2", "pending"), chunk: "The appendix is optional." }),
    event(6, "user_question.answered", { ...question, answers: { selection: { selectedOptionIds: ["yes"] } } }),
    event(7, "user_question.resume_started", question),
  ])
  const shown = await streamDecisions(journal, 1, false, ({ pendingUserQuestion }) => {
    if (pendingUserQuestion?.status !== "waiting") return null
    assert.equal(pendingUserQuestion.questions[0]?.prompt, "Use the appendix?")
    return { id: pendingUserQuestion.requestId, revision: pendingUserQuestion.expectedRequestRevision }
  }, 1, undefined, { negotiate: true, frames: {
    5: [decisionFrame(5, { status: "waiting_user_input", question: { ...question, status: "waiting" } })],
    6: [decisionFrame(6, { question: { ...question, status: "answered" } })],
  } })
  assert.deepEqual(shown, [[0, null, null], [5, "native-question", 4], [6, null, null]])
})

test("native Send shows the referenced plan and uses the engine's Stop boundary", async () => {
  const journal = decisionJournal(true, [
    event(4, "plan.proposed", { planId: "review-plan", providerId: tool.providerId,
      goal: "Review", summary: "Review the sample", steps: [{ id: "first", title: "Read the sample" }] }),
    event(5, "run.cancel.requested", { reason: "user" }),
  ])
  const resolvedSeq = journal.length - 1
  journal[resolvedSeq - 1] = event(resolvedSeq, "tool.resolved", { ...tool, output: {},
    operation: operation(resolvedSeq, "2", "success", "1") })
  journal[journal.length - 1] = event(journal.length, "run.cancelled", { reason: "user" })
  const shown = await streamDecisions(journal, 1, false, ({ planProposal, cancellation, status }) => {
    if (!planProposal) return null
    assert.equal(planProposal.steps[0]?.title, "Read the sample")
    return { id: `${planProposal.planId}:${status}:${cancellation.phase}` }
  }, 1, undefined, { negotiate: true, frames: {
    4: [decisionFrame(4, { planId: "review-plan" })],
    5: [decisionFrame(5, { planId: "review-plan", status: "cancel_requested", cancelRequested: true })],
  } })
  assert.deepEqual(shown, [[0, null, null], [4, "review-plan:running_external_agent:none", null],
    [5, "review-plan:cancel_requested:waiting_safe_boundary", null]])
})
