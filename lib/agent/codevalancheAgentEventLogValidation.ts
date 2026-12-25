import { upcastCodevalancheAgentEvent } from "./codevalancheAgentEventUpcast.ts"
export { upcastCodevalancheAgentEvent }
import { validateCodevalancheAgentClaimWaiverGrantPayload } from "./codevalancheAgentClaimWaiver.ts"
import {
  buildCodevalancheAgentToolOperationAuthority,
  classifyCodevalancheAgentToolOperationOutcome,
  parseCodevalancheAgentToolOperationEnvelope,
  type CodevalancheAgentToolOperationEnvelope,
} from "./codevalancheAgentToolOperationEnvelope.ts"
import { isCodevalancheAuthorityGrantRequiredCapability } from "./codevalancheAuthorityGrantRequirement.ts"
import {
  createEmptyCodevalancheRunBudgetState,
  reduceCodevalancheRunBudgetState,
  type CodevalancheRunBudgetState,
} from "./codevalancheAgentRunBudget.ts"
import { incrementRuntimeWireInteger } from "../runtime/runtimeConvergenceWire.ts"
import {
  isCodevalancheProjectsControlEvent, PROJECT_CONTROL_STREAM_PREFIX,
  validateCodevalancheProjectsControlEvent, type ProjectControlCursor,
} from "../projects/codevalancheProjectsControlValidation.ts"
import type {
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentEvent,
  CodevalancheAgentEventKind,
  CodevalancheAgentEvidencePayload,
  CodevalancheAgentToolRequestedPayload,
} from "./codevalancheAgentPlatformKernel.ts"
import { validateCodevalancheRunLeaseGrantPayload } from "./codevalancheAgentRunLeaseGrantValidation.ts"
import {
  advanceToolExecutionLifecycle,
  collectToolExecutionLifecycleEndOfStreamFindings,
  formatToolExecutionLifecycleFinding,
  type ToolExecutionLifecycleEvent,
  type ToolExecutionLifecycleOperationState,
  type ToolExecutionLifecycleOperationStates,
} from "../runtime/toolExecutionLifecycle.ts"

/**
 * What the run-log check has learned from the events it has read, and nothing
 * else: no event is kept, only what a later rule reads (lane C9, 25 Sep 2026).
 *
 * WHY IT EXISTS. The durable journal checks every append against the whole run
 * it extends. It used to do that by re-reading the run and walking all of it
 * again on every append, inside the append lock, on the sidecar's only thread:
 * ~14 ms per append at 3,000 events and growing with every event, so a long run
 * cost the square of its length (lane C7's measurement). Every rule below only
 * ever looks BACK -- at a count, a flag, the latest envelope of an operation, a
 * request by id -- so the walk is a fold, and the store keeps the fold per run
 * and checks each new event against it (`validateNextCodevalancheAgentEvent`).
 *
 * THE VERDICT IS THE WHOLE-LOG VERDICT. `validateCodevalancheAgentEventLog` IS
 * this fold (run from the first event) plus `readCodevalancheAgentEventLogValidationVerdict`,
 * so the two cannot disagree about a rule; the incremental path only adds the
 * bookkeeping that lets a step be taken back. The error list keeps its order:
 * per-event findings in event order, then the first-event rule, then the tool
 * lifecycle findings in event order, then the operations a terminal run left
 * open.
 */
export type CodevalancheAgentEventLogValidationState = {
  /**
   * Every scalar of the fold. A trial copies this object and puts the copy
   * back, so a scalar the fold keeps anywhere else would survive a refused
   * append. Objects held here are replaced, never edited in place.
   */
  cursor: CodevalancheAgentEventLogValidationCursor
  /** Findings each event raised as it was read, in event order. */
  errors: string[]
  /** Tool lifecycle transition findings and malformed tool ids, in event order. */
  lifecycleDiagnostics: string[]
  runIds: Set<string>
  toolLifecycle: Map<string, ToolExecutionLifecycleOperationState>
  /** `tool.requested`, reduced to the two fields a later event is compared with. */
  toolRequestsById: Map<string, CodevalancheAgentEventLogRequestedTool>
  /** `approval.requested`, reduced to the fields a decision is compared with. */
  approvalRequestsById: Map<string, CodevalancheAgentEventLogRequestedApproval>
  toolOperationById: Map<string, CodevalancheAgentToolOperationEnvelope>
  toolOperationModeById: Map<string, "legacy" | "enveloped">
  projectOperations: Map<string, string>
  /** Only while a step runs: how to take the step's collection writes back. */
  undo: CodevalancheAgentEventLogValidationUndo[] | null
}

type CodevalancheAgentEventLogValidationCursor = {
  domain: "native" | "project" | null
  project: ProjectControlCursor | null
  /** Events read so far; the next one must carry `seq` = this + 1. */
  eventCount: number
  /** Null before the first event. */
  firstEventIsRunStarted: boolean | null
  runStartedSeen: boolean
  runtimeContractRequired: boolean
  cancelRequested: boolean
  terminalKind: CodevalancheAgentEventKind | null
  pendingUserQuestion: CodevalancheAgentEventLogQuestionProgress | null
  /** Asked on the same tool call while `pendingUserQuestion` waited, oldest first. */
  queuedUserQuestions: readonly CodevalancheAgentEventLogQuestionProgress[]
  toolLifecycleEventCount: number
  toolOperationOwnerId: string | null
  operationCancelEpoch: number
  operationBudget: CodevalancheRunBudgetState
  operationBudgetSnapshotEventSeq: number | null
}

type CodevalancheAgentEventLogQuestionProgress = Readonly<{
  requestId: string
  toolCallId: string
  providerId: string
  phase: "waiting" | "answered" | "resuming" | "settled"
}>

type CodevalancheAgentEventLogRequestedTool = Pick<CodevalancheAgentToolRequestedPayload, "capabilityId" | "providerId">

type CodevalancheAgentEventLogRequestedApproval = Pick<
  CodevalancheAgentApprovalPayload,
  "approvalId" | "scope" | "toolCallId" | "capabilityId" | "providerId"
> & {
  nativeRequest?: Pick<NonNullable<CodevalancheAgentApprovalPayload["nativeRequest"]>, "harnessId" | "method">
}

type CodevalancheAgentEventLogValidationUndo =
  | Readonly<{ map: Map<string, unknown>; key: string; had: boolean; previous: unknown }>
  | Readonly<{ set: Set<string>; member: string }>

export function createCodevalancheAgentEventLogValidationState(): CodevalancheAgentEventLogValidationState {
  return {
    cursor: {
      domain: null,
      project: null,
      eventCount: 0,
      firstEventIsRunStarted: null,
      runStartedSeen: false,
      runtimeContractRequired: false,
      cancelRequested: false,
      terminalKind: null,
      pendingUserQuestion: null,
      queuedUserQuestions: [],
      toolLifecycleEventCount: 0,
      toolOperationOwnerId: null,
      operationCancelEpoch: 0,
      operationBudget: createEmptyCodevalancheRunBudgetState(),
      operationBudgetSnapshotEventSeq: null,
    },
    errors: [],
    lifecycleDiagnostics: [],
    runIds: new Set(),
    toolLifecycle: new Map(),
    toolRequestsById: new Map(),
    approvalRequestsById: new Map(),
    toolOperationById: new Map(),
    toolOperationModeById: new Map(),
    projectOperations: new Map(),
    undo: null,
  }
}

export function validateCodevalancheAgentEventLog(events: readonly CodevalancheAgentEvent[]): { ok: boolean; errors: string[] } {
  return readCodevalancheAgentEventLogValidationVerdict(foldCodevalancheAgentEventLogValidationState(events))
}

/**
 * The whole-log walk, stopped before the verdict: the state a run's events
 * fold to, read from the first event. This is the one full validation the
 * durable store pays per run; everything after it is one step per event.
 */
export function foldCodevalancheAgentEventLogValidationState(
  events: readonly CodevalancheAgentEvent[],
): CodevalancheAgentEventLogValidationState {
  const state = createCodevalancheAgentEventLogValidationState()
  // Every run id is read before any rule runs, as the whole-log check always
  // has: an entry that is not an event is refused here, whatever precedes it.
  state.runIds = new Set(events.map((event) => event.runId))
  events.forEach((event, index) => advanceCodevalancheAgentEventLogValidation(state, event, index))
  state.cursor.eventCount = events.length
  return state
}

/**
 * The verdict the whole-log check gives the events folded into `state`
 * followed by `event` -- the same `ok`, the same errors in the same order, and
 * the same exception when the whole-log check would throw -- WITHOUT moving
 * `state`. The durable store asks this before it writes, and folds the event
 * in only once the append has committed.
 */
export function validateNextCodevalancheAgentEvent(
  state: CodevalancheAgentEventLogValidationState,
  event: CodevalancheAgentEvent,
): { ok: boolean; errors: string[] } {
  return stepCodevalancheAgentEventLogValidation(state, event, false)
}

/**
 * Folds one more event into `state`: afterwards `state` is the fold of the
 * previous events and this one, exactly as `foldCodevalancheAgentEventLogValidationState`
 * would build it. When it throws, `state` is left as it was.
 */
export function advanceCodevalancheAgentEventLogValidationState(
  state: CodevalancheAgentEventLogValidationState,
  event: CodevalancheAgentEvent,
): void {
  stepCodevalancheAgentEventLogValidation(state, event, true)
}

export function readCodevalancheAgentEventLogValidationVerdict(
  state: CodevalancheAgentEventLogValidationState,
): { ok: boolean; errors: string[] } {
  const cursor = state.cursor
  const errors: string[] = []
  if (cursor.eventCount === 0) errors.push("empty_event_log")
  if (state.runIds.size > 1) errors.push("mixed_run_ids")
  for (const error of state.errors) errors.push(error)
  if (cursor.domain !== "project" && cursor.firstEventIsRunStarted === false) errors.push("first_event_must_be_run_started")
  errors.push(...state.lifecycleDiagnostics)
  if (cursor.terminalKind) {
    errors.push(...collectToolExecutionLifecycleEndOfStreamFindings(state.toolLifecycle)
      .map(formatToolExecutionLifecycleFinding))
  }
  return { ok: errors.length === 0, errors }
}

function stepCodevalancheAgentEventLogValidation(
  state: CodevalancheAgentEventLogValidationState,
  event: CodevalancheAgentEvent,
  keep: boolean,
): { ok: boolean; errors: string[] } {
  if (state.undo) throw new Error("codevalanche_agent_event_log_validation_step_in_progress")
  const cursor = { ...state.cursor }
  const errorCount = state.errors.length
  const diagnosticCount = state.lifecycleDiagnostics.length
  const undo: CodevalancheAgentEventLogValidationUndo[] = []
  state.undo = undo
  let kept = false
  try {
    advanceCodevalancheAgentEventLogValidation(state, event, cursor.eventCount)
    const verdict = keep ? { ok: true, errors: [] } : readCodevalancheAgentEventLogValidationVerdict(state)
    kept = keep
    return verdict
  } finally {
    state.undo = null
    if (!kept) {
      for (let position = undo.length - 1; position >= 0; position -= 1) {
        const entry = undo[position] as CodevalancheAgentEventLogValidationUndo
        if ("set" in entry) entry.set.delete(entry.member)
        else if (entry.had) entry.map.set(entry.key, entry.previous)
        else entry.map.delete(entry.key)
      }
      state.errors.length = errorCount
      state.lifecycleDiagnostics.length = diagnosticCount
      state.cursor = cursor
    }
  }
}

/**
 * One event of the whole-log walk. The rules, their order and their strings
 * are the walk's; only the place the walk keeps what it learned has moved into
 * `state`, and every collection write goes through `write`/`addMember` so a
 * trial can be taken back.
 */
function advanceCodevalancheAgentEventLogValidation(
  state: CodevalancheAgentEventLogValidationState,
  event: CodevalancheAgentEvent,
  index: number,
): void {
  const cursor = state.cursor
  const errors = state.errors
  addMember(state, state.runIds, event.runId)
  if (index === 0) cursor.firstEventIsRunStarted = event.kind === "run.started"
  cursor.eventCount = index + 1
  if (event.seq !== index + 1) errors.push(`non_contiguous_seq:${event.seq}`)
  if (event.v !== 1) errors.push(`unsupported_envelope_version:${event.v}`)
  if (index === 0) cursor.domain = isCodevalancheProjectsControlEvent(event) ? "project" : "native"
  if (cursor.domain === "project") {
    const result = validateCodevalancheProjectsControlEvent({
      event, previous: cursor.project, operationSeen: (id) => state.projectOperations.has(id),
    })
    errors.push(...result.errors)
    if (result.record) {
      cursor.project = { revision: result.record.revision, controllerTerm: result.record.controllerTerm }
      write(state, state.projectOperations, result.record.operationId, result.record.requestHash)
    }
    return
  }
  if (isCodevalancheProjectsControlEvent(event) || event.runId.startsWith(PROJECT_CONTROL_STREAM_PREFIX)) {
    errors.push("mixed_native_project_domain")
  }
  const upcasted = upcastCodevalancheAgentEvent(event)
  if (cursor.terminalKind) {
    errors.push(`event_after_terminal:${cursor.terminalKind}:${upcasted.kind}:${event.seq}`)
    if (isCodevalancheAgentTerminalEventKind(upcasted.kind)) {
      errors.push(`second_terminal:${cursor.terminalKind}:${upcasted.kind}:${event.seq}`)
    }
  }
  if (upcasted.kind === "run.started") {
    if (cursor.runStartedSeen) errors.push(`duplicate_run_started:${event.seq}`)
    cursor.runStartedSeen = true
    const runtimeContractVersion = (upcasted.payload as { runtimeContractVersion?: unknown } | null)
      ?.runtimeContractVersion
    if (runtimeContractVersion !== undefined && runtimeContractVersion !== 1) {
      errors.push(`unsupported_runtime_contract_version:${String(runtimeContractVersion)}`)
    }
    cursor.runtimeContractRequired = runtimeContractVersion === 1
  }
  if (upcasted.kind === "run.cancel.requested") {
    if (cursor.cancelRequested) errors.push(`duplicate_cancel_request:${event.seq}`)
    cursor.cancelRequested = true
  }
  if (upcasted.kind === "run.cancelled" && !cursor.cancelRequested) {
    errors.push(`cancelled_without_request:${event.seq}`)
  }
  if (upcasted.kind === "run.finished" && cursor.cancelRequested) {
    errors.push(`finished_after_cancel_request:${event.seq}`)
  }
  if (!cursor.terminalKind && isCodevalancheAgentTerminalEventKind(upcasted.kind)) {
    cursor.terminalKind = upcasted.kind
  }
  if (upcasted.payloadV !== 1) {
    errors.push(`unsupported_payload_version:${event.kind}:${event.payloadV}`)
  }
  if (!event.ts) errors.push(`missing_ts:${event.seq}`)
  const toolLifecyclePhase = codevalancheAgentToolLifecyclePhase(upcasted.kind)
  if (toolLifecyclePhase) {
    const lifecyclePayload = upcasted.payload as {
      toolCallId?: unknown
      capabilityId?: unknown
      providerId?: unknown
      operation?: unknown
      authorityGrant?: unknown
      error?: { code?: unknown }
    } | null
    const operationId = lifecyclePayload?.toolCallId
    if (typeof operationId === "string" && operationId.trim()) {
      const finding = advanceToolExecutionLifecycle(
        lifecycleStatesOf(state),
        { operationId, sequence: event.seq, phase: toolLifecyclePhase },
        cursor.toolLifecycleEventCount,
      )
      cursor.toolLifecycleEventCount += 1
      if (finding) state.lifecycleDiagnostics.push(formatToolExecutionLifecycleFinding(finding))
      try {
        errors.push(...validateCodevalancheAgentToolOperationEvent({
          event: upcasted,
          operationId,
          lifecyclePhase: toolLifecyclePhase,
          runtimeContractRequired: cursor.runtimeContractRequired,
          previous: state.toolOperationById.get(operationId) || null,
          mode: state.toolOperationModeById.get(operationId) || null,
          expectedOwnerId: cursor.toolOperationOwnerId,
          expectedCancelEpoch: String(cursor.operationCancelEpoch),
          expectedBudgetSnapshotEventSeq: cursor.operationBudgetSnapshotEventSeq,
          expectedBudgetExhausted: cursor.operationBudget.exhausted,
        }, {
          onLegacy() {
            if (!state.toolOperationModeById.has(operationId)) {
              write(state, state.toolOperationModeById, operationId, "legacy")
            }
          },
          onEnvelope(operation) {
            write(state, state.toolOperationModeById, operationId, "enveloped")
            write(state, state.toolOperationById, operationId, operation)
            cursor.toolOperationOwnerId ||= operation.ownerId
          },
        }))
      } catch {
        errors.push(`invalid_tool_operation_transition:${upcasted.kind}:${event.seq}`)
      }
    } else {
      state.lifecycleDiagnostics.push(`invalid_tool_operation_id:${upcasted.kind}:${event.seq}`)
    }
  }
  if (upcasted.kind === "tool.requested") {
    const payload = upcasted.payload as CodevalancheAgentToolRequestedPayload
    if (typeof payload.toolCallId === "string" && payload.toolCallId) {
      write(state, state.toolRequestsById, payload.toolCallId, {
        capabilityId: payload.capabilityId,
        providerId: payload.providerId,
      })
    }
  }
  if (upcasted.kind === "approval.requested") {
    const payload = upcasted.payload as CodevalancheAgentApprovalPayload
    if (typeof payload.approvalId === "string" && payload.approvalId) {
      write(state, state.approvalRequestsById, payload.approvalId, readRequestedApproval(payload))
    }
  }
  if (
    upcasted.kind === "approval.granted" ||
    upcasted.kind === "approval.rejected" ||
    upcasted.kind === "approval.batched"
  ) {
    const payload = upcasted.payload as CodevalancheAgentApprovalPayload
    const requested = typeof payload.approvalId === "string"
      ? state.approvalRequestsById.get(payload.approvalId)
      : undefined
    if (!requested) {
      errors.push(`approval_without_request:${upcasted.kind}:${String(payload.approvalId || "")}`)
    } else if (!codevalancheAgentApprovalPayloadMatchesRequest(payload, requested)) {
      errors.push(`approval_request_mismatch:${upcasted.kind}:${payload.approvalId}`)
    }
  }
  if (upcasted.kind === "evidence.added") {
    const payload = upcasted.payload as CodevalancheAgentEvidencePayload
    const requested = typeof payload.toolCallId === "string"
      ? state.toolRequestsById.get(payload.toolCallId)
      : undefined
    if (!requested) {
      errors.push(`evidence_without_tool_request:${String(payload.toolCallId || "")}`)
    } else if (
      payload.capabilityId !== requested.capabilityId ||
      payload.providerId !== requested.providerId
    ) {
      errors.push(`evidence_tool_request_mismatch:${payload.toolCallId}`)
    }
  }
  if (upcasted.kind === "user_question.requested") {
    const payload = upcasted.payload as { requestId?: unknown; toolCallId?: unknown; providerId?: unknown; questions?: unknown }
    const requested = typeof payload.toolCallId === "string" ? state.toolRequestsById.get(payload.toolCallId) : undefined
    const pendingUserQuestion = cursor.pendingUserQuestion
    // A resumed turn may ask a new question (owner, 9 Oct 2026, #31): it
    // follows the one being resumed, on that same tool call, under a new id.
    const followsResumedQuestion = pendingUserQuestion?.phase === "resuming"
      && payload.toolCallId === pendingUserQuestion.toolCallId
      && payload.requestId !== pendingUserQuestion.requestId
    const openQuestion = pendingUserQuestion && pendingUserQuestion.phase !== "settled" && !followsResumedQuestion
      ? pendingUserQuestion : null
    // One turn may ask several questions at once: each under its own id, on the
    // tool call the open one is on, while that one is not carried on from yet.
    const besideOpenQuestion = openQuestion !== null && openQuestion.phase !== "resuming"
      && payload.toolCallId === openQuestion.toolCallId
      && ![openQuestion, ...cursor.queuedUserQuestions].some((question) => question.requestId === payload.requestId)
    if (
      openQuestion && !besideOpenQuestion
      || typeof payload.requestId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(payload.requestId)
      || !requested || requested.providerId !== payload.providerId
      || !Array.isArray(payload.questions) || payload.questions.length === 0
    ) {
      errors.push(`user_question_request_invalid:${event.seq}`)
    } else {
      const asked: CodevalancheAgentEventLogQuestionProgress = {
        requestId: payload.requestId,
        toolCallId: payload.toolCallId as string,
        providerId: payload.providerId as string,
        phase: "waiting",
      }
      if (besideOpenQuestion) cursor.queuedUserQuestions = [...cursor.queuedUserQuestions, asked]
      else cursor.pendingUserQuestion = asked
    }
  }
  if (
    upcasted.kind === "user_question.answered"
    || upcasted.kind === "user_question.resume_started"
    || upcasted.kind === "user_question.cancelled"
    || upcasted.kind === "user_question.timed_out"
  ) {
    const payload = upcasted.payload as { requestId?: unknown; toolCallId?: unknown; providerId?: unknown }
    const queued = cursor.queuedUserQuestions.find((question) => question.requestId === payload.requestId)
    const pendingUserQuestion = queued ?? cursor.pendingUserQuestion
    if (
      !pendingUserQuestion
      || pendingUserQuestion.phase === "settled"
      || payload.requestId !== pendingUserQuestion.requestId
      || payload.toolCallId !== pendingUserQuestion.toolCallId
      || payload.providerId !== pendingUserQuestion.providerId
      || (upcasted.kind === "user_question.answered" && pendingUserQuestion.phase !== "waiting")
      || (upcasted.kind === "user_question.resume_started" && pendingUserQuestion.phase !== "answered")
      || ((upcasted.kind === "user_question.cancelled" || upcasted.kind === "user_question.timed_out")
        && pendingUserQuestion.phase === "resuming")
    ) {
      errors.push(`user_question_identity_mismatch:${upcasted.kind}:${event.seq}`)
    } else {
      const moved: CodevalancheAgentEventLogQuestionProgress = {
        ...pendingUserQuestion,
        phase: upcasted.kind === "user_question.answered" ? "answered"
          : upcasted.kind === "user_question.resume_started" ? "resuming" : "settled",
      }
      const over = moved.phase !== "answered"
      if (queued) {
        cursor.queuedUserQuestions = cursor.queuedUserQuestions.flatMap((question) => question !== queued ? [question] : over ? [] : [moved])
      } else if (over && cursor.queuedUserQuestions.length > 0) {
        // One that is over gives its place to the oldest of the others.
        [cursor.pendingUserQuestion, ...cursor.queuedUserQuestions] = cursor.queuedUserQuestions as [CodevalancheAgentEventLogQuestionProgress]
      } else {
        cursor.pendingUserQuestion = moved
      }
    }
  }
  if (
    (upcasted.kind === "tool.resolved" || upcasted.kind === "tool.failed")
    && cursor.pendingUserQuestion?.phase === "resuming"
    && (upcasted.payload as { toolCallId?: unknown }).toolCallId === cursor.pendingUserQuestion.toolCallId
  ) {
    cursor.pendingUserQuestion = { ...cursor.pendingUserQuestion, phase: "settled" }
  }
  if (upcasted.kind === "claim.waived") errors.push(...validateCodevalancheAgentClaimWaiverGrantPayload(upcasted.payload, event.seq))
  if (upcasted.kind === "lease.takeover") {
    errors.push(...validateCodevalancheRunLeaseGrantPayload(upcasted.payload, event.seq))
    if ((upcasted.payload as { reason?: unknown } | null)?.reason !== "takeover") {
      errors.push(`invalid_takeover_lease_reason:${event.seq}`)
    }
  }
  if (upcasted.kind === "run.cancel.requested") cursor.operationCancelEpoch += 1
  if (upcasted.kind === "budget.updated") cursor.operationBudgetSnapshotEventSeq = event.seq
  cursor.operationBudget = reduceCodevalancheRunBudgetState(cursor.operationBudget, upcasted)
}

function write<Value>(
  state: CodevalancheAgentEventLogValidationState,
  map: Map<string, Value>,
  key: string,
  value: Value,
): void {
  state.undo?.push({ map: map as Map<string, unknown>, key, had: map.has(key), previous: map.get(key) })
  map.set(key, value)
}

function addMember(state: CodevalancheAgentEventLogValidationState, set: Set<string>, member: string): void {
  if (set.has(member)) return
  state.undo?.push({ set, member })
  set.add(member)
}

function lifecycleStatesOf(state: CodevalancheAgentEventLogValidationState): ToolExecutionLifecycleOperationStates {
  return {
    get: (operationId) => state.toolLifecycle.get(operationId),
    set: (operationId, operationState) => write(state, state.toolLifecycle, operationId, operationState),
  }
}

/**
 * The fields of a request that `codevalancheAgentApprovalPayloadMatchesRequest`
 * reads, and no more: the request's `nativeRequest` keeps its truthiness and
 * the two fields a decision is compared on.
 */
function readRequestedApproval(payload: CodevalancheAgentApprovalPayload): CodevalancheAgentEventLogRequestedApproval {
  const nativeRequest = payload.nativeRequest
  return {
    approvalId: payload.approvalId,
    scope: payload.scope,
    toolCallId: payload.toolCallId,
    capabilityId: payload.capabilityId,
    providerId: payload.providerId,
    nativeRequest: nativeRequest
      ? { harnessId: nativeRequest.harnessId, method: nativeRequest.method }
      : nativeRequest,
  }
}

function validateCodevalancheAgentToolOperationEvent(
  input: {
    event: CodevalancheAgentEvent
    operationId: string
    lifecyclePhase: ToolExecutionLifecycleEvent["phase"]
    runtimeContractRequired: boolean
    previous: CodevalancheAgentToolOperationEnvelope | null
    mode: "legacy" | "enveloped" | null
    expectedOwnerId: string | null
    expectedCancelEpoch: string
    expectedBudgetSnapshotEventSeq: number | null
    expectedBudgetExhausted: boolean
  },
  sink: {
    onLegacy(): void
    onEnvelope(operation: CodevalancheAgentToolOperationEnvelope): void
  },
): string[] {
  const errors: string[] = []
  const payload = input.event.payload as {
    capabilityId?: unknown
    providerId?: unknown
    operation?: unknown
    authorityGrant?: unknown
    error?: { code?: unknown }
  } | null
  const operationValue = payload?.operation
  if (operationValue === undefined) {
    if (input.runtimeContractRequired || input.mode === "enveloped") {
      errors.push(`missing_tool_operation_envelope:${input.event.kind}:${input.event.seq}`)
    } else {
      sink.onLegacy()
    }
    return errors
  }
  if (input.mode === "legacy") {
    errors.push(`tool_operation_envelope_after_legacy_request:${input.operationId}:${input.event.seq}`)
    return errors
  }

  let operation: CodevalancheAgentToolOperationEnvelope
  try {
    operation = parseCodevalancheAgentToolOperationEnvelope(operationValue)
  } catch {
    errors.push(`invalid_tool_operation_envelope:${input.event.kind}:${input.event.seq}`)
    return errors
  }
  sink.onEnvelope(operation)

  if (operation.payload.operationId !== input.operationId) {
    errors.push(`tool_operation_id_mismatch:${input.operationId}:${input.event.seq}`)
  }
  if (operation.occurredAt !== input.event.ts) {
    errors.push(`tool_operation_timestamp_mismatch:${input.operationId}:${input.event.seq}`)
  }
  if (input.expectedOwnerId && operation.ownerId !== input.expectedOwnerId) {
    errors.push(`tool_operation_owner_mismatch:${input.operationId}:${input.event.seq}`)
  }
  if (operation.payload.cancelEpoch !== input.expectedCancelEpoch) {
    errors.push(`tool_operation_cancel_epoch_mismatch:${input.operationId}:${input.event.seq}`)
  }
  const expectedBudgetSeq = input.expectedBudgetSnapshotEventSeq === null
    ? null
    : String(input.expectedBudgetSnapshotEventSeq)
  if (operation.payload.budget.snapshotEventSeq !== expectedBudgetSeq ||
    operation.payload.budget.exhausted !== input.expectedBudgetExhausted) {
    errors.push(`tool_operation_budget_mismatch:${input.operationId}:${input.event.seq}`)
  }

  if (input.lifecyclePhase === "request") {
    if (input.previous || operation.seq !== "0" || operation.generation !== "0" ||
      operation.payload.outcome !== "pending") {
      errors.push(`invalid_tool_operation_request_envelope:${input.operationId}:${input.event.seq}`)
    }
  } else if (!input.previous) {
    errors.push(`tool_operation_envelope_without_request:${input.operationId}:${input.event.seq}`)
  } else {
    if (operation.seq !== incrementRuntimeWireInteger(input.previous.seq)) {
      errors.push(`tool_operation_sequence_mismatch:${input.operationId}:${input.event.seq}`)
    }
    const expectedGeneration = operation.runtimeInstanceId === input.previous.runtimeInstanceId
      ? input.previous.generation
      : incrementRuntimeWireInteger(input.previous.generation)
    if (operation.generation !== expectedGeneration) {
      errors.push(`tool_operation_generation_mismatch:${input.operationId}:${input.event.seq}`)
    }
    if (operation.ownerId !== input.previous.ownerId ||
      operation.payload.deadlineAt !== input.previous.payload.deadlineAt) {
      errors.push(`tool_operation_lineage_mismatch:${input.operationId}:${input.event.seq}`)
    }
    if (!isCodevalancheAgentToolOperationAuthorityTransitionValid(
      input.previous.payload.authority,
      operation.payload.authority,
    )) {
      errors.push(`tool_operation_authority_transition_invalid:${input.operationId}:${input.event.seq}`)
    }
  }

  const capabilityId = typeof payload?.capabilityId === "string" ? payload.capabilityId : ""
  const authorityRequired = isCodevalancheAuthorityGrantRequiredCapability(capabilityId)
  if ((!authorityRequired && operation.payload.authority.state !== "not_required") ||
    (authorityRequired && operation.payload.authority.state === "not_required")) {
    errors.push(`tool_operation_authority_requirement_mismatch:${input.operationId}:${input.event.seq}`)
  }
  const errorCode = typeof payload?.error?.code === "string" ? payload.error.code : null
  const expectedOutcome = classifyCodevalancheAgentToolOperationOutcome({
    eventKind: input.event.kind,
    errorCode,
  })
  if (operation.payload.outcome !== expectedOutcome) {
    errors.push(`tool_operation_outcome_mismatch:${input.operationId}:${input.event.seq}`)
  }

  if (input.lifecyclePhase === "terminal") {
    const grant = payload?.authorityGrant && typeof payload.authorityGrant === "object"
      ? payload.authorityGrant as Parameters<typeof buildCodevalancheAgentToolOperationAuthority>[0]["grant"]
      : null
    const expectedAuthority = buildCodevalancheAgentToolOperationAuthority({
      authorityRequired,
      grant,
      denied: errorCode === "authority.denied" || errorCode === "permission_not_granted",
      previous: input.previous?.payload.authority,
    })
    if (operation.payload.authority.state !== expectedAuthority.state ||
      operation.payload.authority.grantRef !== expectedAuthority.grantRef) {
      errors.push(`tool_operation_terminal_authority_mismatch:${input.operationId}:${input.event.seq}`)
    }
  }
  return errors
}

function isCodevalancheAgentToolOperationAuthorityTransitionValid(
  previous: CodevalancheAgentToolOperationEnvelope["payload"]["authority"],
  next: CodevalancheAgentToolOperationEnvelope["payload"]["authority"],
): boolean {
  if (previous.state === "not_required") return next.state === "not_required"
  if (previous.state === "granted") {
    return next.state === "granted" && next.grantRef === previous.grantRef
  }
  if (previous.state === "denied") return next.state === "denied"
  return next.state !== "not_required"
}

function codevalancheAgentToolLifecyclePhase(
  kind: CodevalancheAgentEventKind,
): ToolExecutionLifecycleEvent["phase"] | null {
  if (kind === "tool.requested") return "request"
  if (
    kind === "tool.started" ||
    kind === "tool.provider_entered" ||
    kind === "tool.stdout" ||
    kind === "tool.stderr" ||
    kind === "tool.exited"
  ) return "progress"
  if (kind === "tool.resolved" || kind === "tool.failed") return "terminal"
  return null
}

function isCodevalancheAgentTerminalEventKind(kind: CodevalancheAgentEventKind): boolean {
  return kind === "run.finished" || kind === "run.failed" || kind === "run.cancelled"
}

function codevalancheAgentApprovalPayloadMatchesRequest(
  payload: CodevalancheAgentApprovalPayload,
  requested: CodevalancheAgentEventLogRequestedApproval,
) {
  return (
    payload.approvalId === requested.approvalId &&
    payload.scope === requested.scope &&
    payload.toolCallId === requested.toolCallId &&
    payload.capabilityId === requested.capabilityId &&
    payload.providerId === requested.providerId &&
    // Legacy decisions may omit native metadata. A decision that carries it
    // must derive its native classification from the recorded request.
    (!payload.nativeRequest || Boolean(requested.nativeRequest &&
      payload.nativeRequest.harnessId === requested.nativeRequest.harnessId &&
      payload.nativeRequest.method === requested.nativeRequest.method))
  )
}
