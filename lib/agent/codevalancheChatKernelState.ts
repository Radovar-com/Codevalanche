import { upcastCodevalancheAgentEvent } from "./codevalancheAgentEventUpcast.ts"
import { CODEVALANCHE_AGENT_EVENT_KINDS } from "./codevalancheAgentEventKinds.ts"
import {
  appendBoundedCodevalancheAgentToolOutputChunk,
  cloneCodevalancheAgentPlanProposal,
  existingCancelPolicy,
  existingOutputChunks,
  mergeCodevalancheAgentPermission,
  unique,
  upsertExternalDiffDecision,
  upsertToolCall,
} from "./codevalancheAgentRunStateHelpers.ts"
import {
  reduceCodevalancheRunBudgetState,
} from "./codevalancheAgentRunBudget.ts"
import {
  upsertCodevalancheAgentClaimWaiverGrant,
  type CodevalancheAgentClaimWaiverGrant,
} from "./codevalancheAgentClaimWaiver.ts"
import type {
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentEvent,
  CodevalancheAgentEvidencePayload,
  CodevalancheAgentExternalDiffDecidedPayload,
  CodevalancheAgentExternalDiffDecisionRequestedPayload,
  CodevalancheAgentPlanProposedPayload,
  CodevalancheAgentRecoveryDecisionPayload,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentRunState,
  CodevalancheAgentRunStateDegradation,
  CodevalancheAgentToolExitedPayload,
  CodevalancheAgentToolFailedPayload,
  CodevalancheAgentToolOutputPayload,
  CodevalancheAgentToolProviderEnteredPayload,
  CodevalancheAgentToolRequestedPayload,
  CodevalancheAgentToolResolvedPayload,
  CodevalancheAgentToolStartedPayload,
  CodevalancheAgentUserQuestionAnsweredPayload,
  CodevalancheAgentUserQuestionProjection,
  CodevalancheAgentUserQuestionRequestedPayload,
} from "./codevalancheAgentPlatformKernel.ts"
import { normalizeCodevalancheToolPolicyPermissionMode } from "./codevalancheAgentToolPolicyResolver.ts"

const CODEVALANCHE_AGENT_KNOWN_EVENT_KINDS: ReadonlySet<string> = new Set(CODEVALANCHE_AGENT_EVENT_KINDS)

function degradeCodevalancheAgentRunState(
  next: CodevalancheAgentRunState,
  event: CodevalancheAgentEvent,
  reason: CodevalancheAgentRunStateDegradation["reason"],
): CodevalancheAgentRunState {
  next.degradedEvents = [
    ...next.degradedEvents,
    { seq: event.seq, kind: event.kind, payloadV: event.payloadV, reason },
  ]
  return next
}

/**
 * The write half of the forward-compatibility policy.
 *
 * Reading a run this build only partly understands is allowed, and useful — the
 * operator still gets to see what happened. Appending to one is not: the event
 * that was skipped may have been the approval, the cancel or the budget cap, so
 * every decision taken from this state would be taken from a state that is
 * knowably incomplete.
 */
export function assertCodevalancheAgentRunStateAllowsMutation(state: CodevalancheAgentRunState): void {
  assertCodevalancheAgentDegradationsAllowMutation(state.degradedEvents ?? [])
}

export function assertCodevalancheAgentDegradationsAllowMutation(
  degraded: readonly CodevalancheAgentRunStateDegradation[],
): void {
  if (degraded.length === 0) return
  const detail = degraded.map((entry) => `${entry.reason}:${entry.kind}:${entry.payloadV}`).join(",")
  throw new Error(`run_state_degraded:${detail}`)
}

/**
 * The same verdict as a full replay, without folding the log.
 *
 * The append funnel already scans every event on every append to find a
 * terminal one, so this costs the same order it already pays; a replay per
 * append would not.
 */
export function collectCodevalancheAgentEventDegradations(
  events: readonly CodevalancheAgentEvent[],
): CodevalancheAgentRunStateDegradation[] {
  const degraded: CodevalancheAgentRunStateDegradation[] = []
  for (const event of events) {
    const upcasted = upcastCodevalancheAgentEvent(event)
    if (upcasted.payloadV !== 1) {
      degraded.push({
        seq: event.seq,
        kind: event.kind,
        payloadV: upcasted.payloadV,
        reason: "unsupported_payload_version",
      })
      continue
    }
    if (!CODEVALANCHE_AGENT_KNOWN_EVENT_KINDS.has(upcasted.kind)) {
      degraded.push({ seq: event.seq, kind: event.kind, payloadV: upcasted.payloadV, reason: "unknown_event_kind" })
    }
  }
  return degraded
}

/** n10 U1a 0020: the text fields of a failure's detail; anything else is not kept. */
function readFailureDetail(detail: unknown): Readonly<Record<string, string>> | null {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null
  const fields = Object.entries(detail).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0)
  return fields.length ? Object.fromEntries(fields) : null
}

// P09 P0b: the empty run state lives with the run-state helpers, so a reader of it does not load this reducer.
export { createEmptyCodevalancheChatKernelState } from "./codevalancheAgentRunStateHelpers.ts"

const CODEVALANCHE_AGENT_TERMINAL_RUN_STATUSES: ReadonlySet<CodevalancheAgentRunState["status"]> = new Set(["cancelled", "finished", "failed"])

/**
 * P10 (execuția 36): a terminal status absorbs every later event. Its list of
 * allowed next statuses is empty (`codevalancheAgentRunTransitions.ts`), and the
 * engine's writers already treat it as over (`cancel_journal` returns at
 * `ended`). Before, a run failed by a tool or a rejected approval read
 * `waiting_approval`, `running` or `cancelled` again when a later event arrived.
 * The event's other facts are still folded; only the status stays.
 */
export function applyCodevalancheChatKernelEvent(
  next: CodevalancheAgentRunState,
  event: CodevalancheAgentEvent,
): CodevalancheAgentRunState {
  const before = next.status
  const after = applyCodevalancheChatKernelEventFacts(next, event)
  if (CODEVALANCHE_AGENT_TERMINAL_RUN_STATUSES.has(before) && after.status !== before) after.status = before
  return after
}

function applyCodevalancheChatKernelEventFacts(
  next: CodevalancheAgentRunState,
  event: CodevalancheAgentEvent,
): CodevalancheAgentRunState {

  // Forward-incompatibility used to be handled two opposite ways in this one
  // function: an unknown payloadV threw — making a whole run unreadable on
  // every read-only route because of a single newer event — while an unknown
  // kind fell through the if-chain and vanished without a diagnostic.
  //
  // Both now record and continue, matching the policy run-os already applies in
  // its own projector. Reading degrades and says so; writing to a degraded run
  // is refused by assertCodevalancheAgentRunStateAllowsMutation.
  if (event.payloadV !== 1) {
    return degradeCodevalancheAgentRunState(next, event, "unsupported_payload_version")
  }
  if (!CODEVALANCHE_AGENT_KNOWN_EVENT_KINDS.has(event.kind)) {
    return degradeCodevalancheAgentRunState(next, event, "unknown_event_kind")
  }

  if (event.kind === "run.started") {
    const payload = event.payload as CodevalancheAgentRunStartedPayload
    next.runId = event.runId
    next.parentRunId = normalizeCodevalancheAgentParentRunId(payload.parentRunId)
    next.correlationId = normalizeCodevalancheAgentCorrelationId(payload.correlationId)
    next.status = "running"
    next.startedAt = event.ts
    next.actor = payload.actor
    next.workspace = payload.workspace
    next.goal = payload.goal || null
    next.engine = payload.engine || null
    next.permissionMode = normalizeCodevalancheToolPolicyPermissionMode(payload.permissionMode)
    next.permissionSnapshot = [...payload.permissionSnapshot]
    next.fullAccessAuthority = payload.fullAccessAuthority
      ? {
          ...payload.fullAccessAuthority,
          derivation: {
            ...payload.fullAccessAuthority.derivation,
            inputs: payload.fullAccessAuthority.derivation.inputs.map((item) => ({ ...item })),
            ...(payload.fullAccessAuthority.derivation.details
              ? { details: { ...payload.fullAccessAuthority.derivation.details } }
              : {}),
          },
        }
      : null
    next.retryOfRunId = payload.retryOfRunId?.trim() || null
    next.effectivePermissions = [...payload.permissionSnapshot]
    return next
  }

  if (event.kind === "approval.requested") {
    const payload = event.payload as CodevalancheAgentApprovalPayload
    // N1-03: a request that reaches the journal after Stop (it was in flight)
    // leaves the run cancelling (TR-11); it read "waiting for you". P10: the
    // engine's own requests too -- a landed Stop is never asked about again.
    next.status = next.cancelRequested ? "cancel_requested" : "waiting_approval"
    next.pendingApprovalIds = unique([...next.pendingApprovalIds, payload.approvalId])
    return next
  }

  if (event.kind === "approval.granted" || event.kind === "approval.batched") {
    const payload = event.payload as CodevalancheAgentApprovalPayload
    next.effectivePermissions = mergeCodevalancheAgentPermission(next.effectivePermissions, {
      scope: payload.scope,
      grant: payload.grant,
      boundary: payload.boundary,
    })
    next.pendingApprovalIds = next.pendingApprovalIds.filter((id) => id !== payload.approvalId)
    // Audit TR-11: an Allow that lands after Stop leaves the run cancelling;
    // it used to read `running` again until the cancel landed.
    next.status = next.cancelRequested
      ? "cancel_requested"
      : next.pendingApprovalIds.length > 0 ? "waiting_approval" : "running"
    return next
  }

  if (event.kind === "approval.rejected") {
    const payload = event.payload as CodevalancheAgentApprovalPayload
    if (payload.nativeRequest) {
      // The harness receives a refusal for this request and can choose another
      // action. It is neither Stop nor a run-wide denial of this scope.
      next.pendingApprovalIds = next.pendingApprovalIds.filter((id) => id !== payload.approvalId)
      // N1-01: a Deny (or a withdrawal) that lands after Stop leaves the run
      // cancelling, as an Allow does (TR-11); it read `running` again.
      next.status = next.cancelRequested
        ? "cancel_requested"
        : next.pendingApprovalIds.length > 0 ? "waiting_approval" : "running"
      return next
    }
    next.effectivePermissions = mergeCodevalancheAgentPermission(next.effectivePermissions, {
      scope: payload.scope,
      grant: "deny",
      boundary: payload.boundary,
    })
    next.pendingApprovalIds = next.pendingApprovalIds.filter((id) => id !== payload.approvalId)
    next.status = "failed"
    next.failedReason = `approval_rejected:${payload.scope}`
    delete next.failedDetail
    return next
  }

  if (event.kind === "tool.requested") {
    const payload = event.payload as CodevalancheAgentToolRequestedPayload
    next.toolCalls = upsertToolCall(next.toolCalls, {
      toolCallId: payload.toolCallId,
      capabilityId: payload.capabilityId,
      providerId: payload.providerId,
      status: "requested",
      cancelPolicy: payload.cancelPolicy,
      input: payload.input,
      operation: payload.operation,
      stdout: [],
      stderr: [],
    })
    return next
  }

  if (event.kind === "tool.started") {
    const payload = event.payload as CodevalancheAgentToolStartedPayload
    next.toolCalls = upsertToolCall(next.toolCalls, {
      toolCallId: payload.toolCallId,
      capabilityId: payload.capabilityId,
      providerId: payload.providerId,
      status: "running",
      cancelPolicy: existingCancelPolicy(next.toolCalls, payload.toolCallId),
      stdout: existingOutputChunks(next.toolCalls, payload.toolCallId, "stdout"),
      stderr: existingOutputChunks(next.toolCalls, payload.toolCallId, "stderr"),
      startedAt: payload.startedAt,
      operation: payload.operation || next.toolCalls.find((toolCall) => toolCall.toolCallId === payload.toolCallId)?.operation,
    })
    return next
  }

  if (event.kind === "tool.provider_entered") {
    const payload = event.payload as CodevalancheAgentToolProviderEnteredPayload
    const existing = next.toolCalls.find((toolCall) => toolCall.toolCallId === payload.toolCallId)
    next.toolCalls = upsertToolCall(next.toolCalls, {
      toolCallId: payload.toolCallId,
      capabilityId: payload.capabilityId,
      providerId: payload.providerId,
      status: existing?.status || "running",
      cancelPolicy: existingCancelPolicy(next.toolCalls, payload.toolCallId),
      stdout: existing?.stdout || [],
      stderr: existing?.stderr || [],
      startedAt: existing?.startedAt,
      operation: payload.operation || existing?.operation,
    })
    return next
  }

  if (event.kind === "tool.stdout" || event.kind === "tool.stderr") {
    const payload = event.payload as CodevalancheAgentToolOutputPayload
    const existing = next.toolCalls.find((toolCall) => toolCall.toolCallId === payload.toolCallId)
    next.toolCalls = upsertToolCall(next.toolCalls, {
      toolCallId: payload.toolCallId,
      capabilityId: payload.capabilityId,
      providerId: payload.providerId,
      status: existing?.status || "running",
      cancelPolicy: existingCancelPolicy(next.toolCalls, payload.toolCallId),
      stdout: event.kind === "tool.stdout"
        ? appendBoundedCodevalancheAgentToolOutputChunk(existing?.stdout || [], payload.chunk)
        : existing?.stdout || [],
      stderr: event.kind === "tool.stderr"
        ? appendBoundedCodevalancheAgentToolOutputChunk(existing?.stderr || [], payload.chunk)
        : existing?.stderr || [],
      operation: payload.operation || existing?.operation,
    })
    return next
  }

  if (event.kind === "tool.exited") {
    const payload = event.payload as CodevalancheAgentToolExitedPayload
    const existing = next.toolCalls.find((toolCall) => toolCall.toolCallId === payload.toolCallId)
    next.toolCalls = upsertToolCall(next.toolCalls, {
      toolCallId: payload.toolCallId,
      capabilityId: payload.capabilityId,
      providerId: payload.providerId,
      status: existing?.status || "running",
      cancelPolicy: existingCancelPolicy(next.toolCalls, payload.toolCallId),
      stdout: existing?.stdout || [],
      stderr: existing?.stderr || [],
      exitCode: payload.exitCode,
      operation: payload.operation || existing?.operation,
    })
    return next
  }

  if (event.kind === "tool.resolved") {
    const payload = event.payload as CodevalancheAgentToolResolvedPayload
    const existing = next.toolCalls.find((toolCall) => toolCall.toolCallId === payload.toolCallId)
    next.toolCalls = upsertToolCall(next.toolCalls, {
      toolCallId: payload.toolCallId,
      capabilityId: payload.capabilityId,
      providerId: payload.providerId,
      status: "resolved",
      cancelPolicy: existingCancelPolicy(next.toolCalls, payload.toolCallId),
      stdout: existing?.stdout || [],
      stderr: existing?.stderr || [],
      output: payload.output,
      workerBoundary: payload.workerBoundary,
      authorityGrant: payload.authorityGrant,
      operation: payload.operation || existing?.operation,
    })
    if (next.pendingUserQuestion?.toolCallId === payload.toolCallId && next.pendingUserQuestion.status === "resuming") {
      next.pendingUserQuestion.status = "resumed"
    }
    return next
  }

  if (event.kind === "tool.failed") {
    const payload = event.payload as CodevalancheAgentToolFailedPayload
    const existing = next.toolCalls.find((toolCall) => toolCall.toolCallId === payload.toolCallId)
    const interrupted = payload.error.code === "external_agent_interrupted_by_runtime_restart"
    next.toolCalls = upsertToolCall(next.toolCalls, {
      toolCallId: payload.toolCallId,
      capabilityId: payload.capabilityId,
      providerId: payload.providerId,
      status: interrupted ? "needs_verification" : "failed",
      cancelPolicy: existingCancelPolicy(next.toolCalls, payload.toolCallId),
      stdout: existing?.stdout || [],
      stderr: existing?.stderr || [],
      output: payload.output,
      authorityGrant: payload.authorityGrant,
      error: payload.error,
      operation: payload.operation || existing?.operation,
    })
    if (interrupted) {
      next.status = "interrupted"
      next.failedReason = null
      delete next.failedDetail
      next.recovery = {
        interruptedAt: event.ts,
        uncertainToolCallId: payload.toolCallId,
        lastConfirmedToolCallId: [...next.toolCalls]
          .reverse()
          .find((toolCall) => toolCall.toolCallId !== payload.toolCallId && toolCall.status === "resolved")
          ?.toolCallId ?? null,
        verification: "required",
        lastDecision: null,
      }
      return next
    }
    // P10: a tool failing under a landed Stop (the cancel path fails the tools it
    // cuts off, then writes run.cancelled) leaves the run cancelling, never
    // `failed` first -- a terminal status nothing may move out of.
    next.status = next.cancelRequested ? "cancel_requested" : "failed"
    next.failedReason = payload.error.code
    const detail = readFailureDetail(payload.error.detail)
    if (detail) next.failedDetail = detail
    else delete next.failedDetail
    return next
  }

  if (event.kind === "run.recovery.decision") {
    const payload = event.payload as CodevalancheAgentRecoveryDecisionPayload
    if (!next.recovery || next.recovery.uncertainToolCallId !== payload.uncertainToolCallId) return next
    next.recovery = {
      ...next.recovery,
      verification: payload.verification,
      lastDecision: payload.decision,
      ...(payload.finding ? { finding: { ...payload.finding } } : {}),
      ...(typeof payload.handoffRunId === "string" && payload.handoffRunId ? { handoffRunId: payload.handoffRunId } : {}),
    }
    // H112: a choice handed to a new run leaves THIS run waiting for its end
    // (the cancel that follows in the same request), never `running` with
    // nothing to execute -- that state is what read "Working · 0s" forever.
    // P10: a choice read after Stop does not undo the Stop; the run stays cancelling.
    if ((payload.decision === "continue" || payload.decision === "repeat") && !payload.handoffRunId) {
      next.status = next.cancelRequested ? "cancel_requested" : "running"
    }
    return next
  }

  if (event.kind === "user_question.requested") {
    const payload = event.payload as CodevalancheAgentUserQuestionRequestedPayload
    const question: CodevalancheAgentUserQuestionProjection = {
      ...payload,
      status: "waiting",
      requestedAt: event.ts,
      answers: null,
    }
    if (questionIsOpen(next.pendingUserQuestion)) {
      next.queuedUserQuestions = [...next.queuedUserQuestions ?? [], question]
      showWaitingQuestion(next)
    } else {
      next.pendingUserQuestion = question
    }
    // N1-07: N1-03's rule for a question the harness had in flight at Stop.
    next.status = next.cancelRequested ? "cancel_requested" : "waiting_user_input"
    return next
  }

  if (event.kind === "user_question.answered" || event.kind === "user_question.resume_started"
    || event.kind === "user_question.cancelled" || event.kind === "user_question.timed_out") {
    const payload = event.payload as { requestId: string }
    const question = next.pendingUserQuestion?.requestId === payload.requestId
      ? next.pendingUserQuestion
      : next.queuedUserQuestions?.find((queued) => queued.requestId === payload.requestId)
    if (question) {
      if (event.kind === "user_question.answered") {
        question.status = "answered"
        question.answers = (event.payload as CodevalancheAgentUserQuestionAnsweredPayload).answers
      } else {
        question.status = event.kind === "user_question.resume_started" ? "resuming"
          : event.kind === "user_question.cancelled" ? "cancelled" : "timed_out"
      }
      showWaitingQuestion(next)
      // While another question waits, the run stays as it was.
      // #56: a question withdrawn while its turn still runs (no Stop) leaves that turn running;
      // N1-07 (TR-11): one answered or withdrawn after Stop leaves the run cancelling.
      const withdrawn = event.kind === "user_question.cancelled" || event.kind === "user_question.timed_out"
      if (next.pendingUserQuestion?.status !== "waiting" && (!withdrawn || next.status === "waiting_user_input")) {
        next.status = next.cancelRequested ? "cancel_requested" : "running"
      }
    }
    return next
  }

  if (event.kind === "authority.denied") {
    const payload = event.payload as { toolCallId: string; capabilityId: string; providerId: string }
    const existing = next.toolCalls.find((toolCall) => toolCall.toolCallId === payload.toolCallId)
    next.toolCalls = upsertToolCall(next.toolCalls, {
      toolCallId: payload.toolCallId,
      capabilityId: payload.capabilityId,
      providerId: payload.providerId,
      status: existing?.status || "requested",
      cancelPolicy: existingCancelPolicy(next.toolCalls, payload.toolCallId),
      stdout: existing?.stdout || [],
      stderr: existing?.stderr || [],
    })
    return next
  }

  // APPEND IN PLACE. `next` is owned here: the batch replay builds it from an
  // empty state and clones it once before it escapes, and the one-event reducer
  // clones before it calls in. Copying the whole list per event made replay
  // quadratic in a run's evidence -- 154 ms for the owner's 14 604-event run,
  // 1 570 ms for 32 000 (lane L2-B, 22 Sep 2026;
  // `tests/codevalanche-agent-run-replay-linear.test.mts`).
  if (event.kind === "plan.proposed") {
    const payload = event.payload as CodevalancheAgentPlanProposedPayload
    next.planProposals.push(cloneCodevalancheAgentPlanProposal(payload))
    return next
  }

  if (event.kind === "evidence.added") {
    const payload = event.payload as CodevalancheAgentEvidencePayload
    next.evidence.push({ ...payload })
    return next
  }

  if (event.kind === "claim.waived") {
    next.claimWaivers = upsertCodevalancheAgentClaimWaiverGrant(
      next.claimWaivers,
      event.payload as CodevalancheAgentClaimWaiverGrant,
    )
    return next
  }

  if (event.kind === "budget.updated") {
    next.budget = reduceCodevalancheRunBudgetState(next.budget, event)
    return next
  }

  if (event.kind === "external_diff.decision_requested") {
    const payload = event.payload as CodevalancheAgentExternalDiffDecisionRequestedPayload
    next.externalDiffDecisions = upsertExternalDiffDecision(next.externalDiffDecisions, {
      ...payload,
      status: "requested",
      requestedAt: event.ts,
      decidedAt: null,
      result: null,
      applied: false,
      disposedSandbox: false,
    })
    return next
  }

  if (event.kind === "external_diff.decided") {
    const payload = event.payload as CodevalancheAgentExternalDiffDecidedPayload
    const existing = next.externalDiffDecisions.find((item) => item.approvalId === payload.approvalId)
    next.externalDiffDecisions = upsertExternalDiffDecision(next.externalDiffDecisions, {
      ...payload,
      status: "decided",
      requestedAt: existing?.requestedAt || null,
      decidedAt: event.ts,
      result: payload.result,
      applied: payload.applied,
      disposedSandbox: payload.disposedSandbox,
      error: payload.error,
    })
    return next
  }

  if (event.kind === "run.cancel.requested") {
    next.cancelRequested = true
    next.status = "cancel_requested"
    return next
  }

  if (event.kind === "run.cancelled") {
    next.cancelRequested = false
    next.status = "cancelled"
    next.finishedAt = event.ts
    return standDownFromTheUser(next)
  }

  if (event.kind === "run.finished") {
    next.status = "finished"
    next.finishedAt = event.ts
    return standDownFromTheUser(next)
  }

  if (event.kind === "run.failed") {
    next.status = "failed"
    const reason = String((event.payload as { reason?: unknown })?.reason || "run_failed")
    // The detail belongs to the tool failure it came with; another reason does not carry it.
    if (reason !== next.failedReason) delete next.failedDetail
    next.failedReason = reason
    next.finishedAt = event.ts
    return standDownFromTheUser(next)
  }

  return next
}

/**
 * A run that has ended asks nothing more of the user.
 *
 * Stop pressed on a run parked on an approval leaves the journal with an
 * approval.requested that is never decided: the cancel path fails the tool and
 * writes run.cancelled without touching the approval. The state kept that id
 * in pendingApprovalIds and the studio projection kept building a pending
 * approval from it, so the permission card stayed on screen over a run that
 * was already over, with Allow and Deny pointing at nothing. Found by the
 * journal fuzzer, minimal case (6 events): run.started, tool.requested,
 * approval.requested, run.cancel.requested, tool.failed, run.cancelled
 * (tests/codevalanche-agent-journal-fuzzer.test.mts, invariant b).
 *
 * The same is true of a question the provider asked and never got: once the
 * terminal event is written, answering it can no longer reach the run.
 */
function standDownFromTheUser(state: CodevalancheAgentRunState): CodevalancheAgentRunState {
  state.pendingApprovalIds = []
  state.pendingUserQuestion = null
  delete state.queuedUserQuestions
  return state
}

/** The owner has not answered it yet, or its answer has not reached the agent. */
function questionIsOpen(question: CodevalancheAgentUserQuestionProjection | null): question is CodevalancheAgentUserQuestionProjection {
  return question?.status === "waiting" || question?.status === "answered"
}

/** `show_waiting_question` of kernel.rs: the oldest waiting question is the pending one; settled ones leave the queue. */
function showWaitingQuestion(state: CodevalancheAgentRunState): void {
  const open = [state.pendingUserQuestion, ...state.queuedUserQuestions ?? []].filter(questionIsOpen)
  if (open.length > 0) {
    const first = Math.max(0, open.findIndex((question) => question.status === "waiting"))
    state.pendingUserQuestion = open.splice(first, 1)[0]!
  }
  if (open.length > 0) state.queuedUserQuestions = open
  else delete state.queuedUserQuestions
}

function normalizeCodevalancheAgentParentRunId(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null
  if (typeof value !== "string") throw new Error("run_parent_id_invalid")
  const parentRunId = value.trim()
  if (!/^[A-Za-z0-9_-]{1,160}$/u.test(parentRunId)) throw new Error("run_parent_id_invalid")
  return parentRunId
}

function normalizeCodevalancheAgentCorrelationId(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null
  if (typeof value !== "string") throw new Error("run_correlation_id_invalid")
  const correlationId = value.trim()
  if (!/^[A-Za-z0-9_-]{1,160}$/u.test(correlationId)) throw new Error("run_correlation_id_invalid")
  return correlationId
}
