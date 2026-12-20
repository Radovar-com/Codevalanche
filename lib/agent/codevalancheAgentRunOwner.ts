import { NativeRunBindingSchema } from "./codevalancheAgentNativeSettlementContract.ts"
import { appendCodevalancheAgentOwnerEvent, readCodevalancheAgentEventsForProjection, readCodevalancheAgentEventsForWriter, settleCodevalancheAgentOwnerStreamedAppends, settleCodevalancheAgentOwnerStreamedAppendsAfter } from "./codevalancheAgentEventStore.ts"
import { createCodevalancheAgentHumanResponsePreparer, humanResponseAnswersSha256 } from "./codevalancheAgentHumanResponseProvenance.ts"
import type { CodevalancheAgentRunOwnerStreamEmitter, CodevalancheAgentRunOwnerDeps, CodevalancheAgentRunOwner } from "./codevalancheAgentRunOwnerContracts.ts"
import { coalesceCodevalancheAssistantDeltas, streamCodevalancheAgentProviderJoiningDeltas } from "./codevalancheAgentAssistantDeltaCoalescer.ts" // RV-01
import {
  buildCodevalancheAgentToolResolvedEventFromProviderResult,
  CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY,
  CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY,
  assertCodevalancheAgentCapabilityPermitted,
  assertCodevalancheAgentDegradationsAllowMutation,
  buildCodevalancheAgentVerifiedPermissionMarker,
  decideCodevalancheAgentNextActions,
  replayCodevalancheAgentRun,
  requiresCodevalancheAgentVerifiedPermissionMarker,
  validateCodevalancheAgentEventLog,
  type CodevalancheAgentApprovalPayload,
  type CodevalancheAgentEvidencePayload,
  type CodevalancheAgentEvent,
  type CodevalancheAgentEventKind,
  type CodevalancheAgentPlannerProposeOutput,
  type CodevalancheAgentPermissionScope,
  type CodevalancheAgentProviderRequest,
  type CodevalancheAgentProviderResult,
  type CodevalancheAgentRecoveryDecisionPayload,
  type CodevalancheAgentRunStartedPayload,
  type CodevalancheAgentRunState,
  type CodevalancheAgentToolExitedPayload,
  type CodevalancheAgentToolFailedPayload,
  type CodevalancheAgentToolOutputPayload,
  type CodevalancheAgentToolProviderEnteredPayload,
  type CodevalancheAgentToolRequestedPayload,
  type CodevalancheAgentToolResolvedPayload,
  type CodevalancheAgentToolStartedPayload,
  type CodevalancheAgentUserQuestionAnsweredPayload,
} from "./codevalancheAgentPlatformKernel.ts"
import { sanitizeCodevalancheAgentClaimWaiverGrant } from "./codevalancheAgentClaimWaiver.ts"
import {
  CODEVALANCHE_AGENT_RECOVERY_CHECKED_REASON,
  CODEVALANCHE_AGENT_RECOVERY_CONTINUED_REASON,
  CODEVALANCHE_AGENT_RECOVERY_REPEATED_REASON,
  checkCodevalancheAgentInterruptedStep,
  isCodevalancheAgentRecoveryHandoffRunId,
} from "./codevalancheAgentInterruptedRunRecovery.ts"
import {
  CODEVALANCHE_AGENT_RUN_START_TIMED_OUT_REASON,
  createCodevalancheAgentRunAppendFold,
  findCodevalancheAgentTerminalEvent,
  foldCodevalancheAgentRunAppendEvent,
  hasUnsettledTerminalExec,
  isCodevalancheAgentRunAppendFoldPrefixOf,
  isCodevalancheAgentRunNeverStartedPastGrace,
  type CodevalancheAgentRunAppendFold,
} from "./codevalancheAgentRunOwnerAppendFold.ts"
export { CODEVALANCHE_AGENT_RUN_START_TIMED_OUT_REASON, CODEVALANCHE_AGENT_RUN_START_GRACE_MS } from "./codevalancheAgentRunOwnerAppendFold.ts"
import { endCodevalancheAgentTurnAtStopBeforeHarnessStarted } from "./codevalancheAgentRunOwnerStopBeforeStart.ts"
import {
  buildCodevalancheAgentProviderPolicyContext,
  canReachSafeCancelledState,
  defaultCancelPolicyForCapability,
  evaluateCodevalancheAgentProviderPolicyContextForAction,
  findCodevalancheAgentApprovalRequestedPayload,
  normalizeCodevalancheAgentApprovalEventBoundary,
} from "./codevalancheAgentRunPolicyContext.ts"
import {
  authorizeCodevalancheAgentProviderRequestOrAppendDenied,
  isCodevalancheAuthorityGrantRequiredCapability,
  type CodevalancheAuthorityGrant,
} from "./codevalancheAuthorityGrant.ts"
import {
  advanceCodevalancheAgentToolOperationEnvelope,
  buildCodevalancheAgentToolOperationAuthority,
  buildCodevalancheAgentToolOperationBudget,
  classifyCodevalancheAgentToolOperationOutcome,
  createCodevalancheAgentToolOperationEnvelope,
  inferCodevalancheAgentToolOperationDeadlineAt,
  isCodevalancheAgentToolOperationDeadlineExpired,
  parseCodevalancheAgentToolOperationCancelEpoch,
  parseCodevalancheAgentToolOperationEnvelope,
  type CodevalancheAgentToolOperationEnvelope,
} from "./codevalancheAgentToolOperationEnvelope.ts"
import { sanitizeCodevalancheAgentFailureEvent, sanitizeCodevalancheAgentProviderResultEvent, } from "./codevalancheAgentRunOwnerRedaction.ts"
import { redactSecretLikeJsonLines } from "./codevalancheSecretLikeRedaction.ts"
import { sanitizeCodevalancheAgentPlanProposal } from "./codevalancheAgentRunOwnerFakeProviders.ts"
// Lot E — E5-J (Q89): a browser screenshot's picture stays out of the journal and the live stream.
import { omitCodevalancheBrowserScreenshotImageData } from "./codevalancheAgentBrowserScreenshotJournal.ts"
import { observeCodevalancheAgentRunLimits, releaseCodevalancheAgentRunLimitWatch } from "./codevalancheAgentRunLimits.ts" // UPF 1.5: per-run step/token limits
import {
  askCodevalancheAgentLiveUserQuestion, cloneUserQuestionAnswers, deliverCodevalancheAgentLiveUserQuestionAnswer, isValidUserQuestionAnswers,
  normalizeUserQuestionInterruption, readFollowUpUserQuestion, withdrawCodevalancheAgentLiveUserQuestion,
  questionIdentityPayload,
} from "./codevalancheAgentRunOwnerUserQuestion.ts"
import { markAiProviderInvocationBoundaryEntered, prepareAiProviderInvocationBoundary } from "../ai/providerInvocationBoundary.ts"
import { buildCodevalancheAgentSubscriptionQuotaResult, readCodevalancheAgentRefusedQuotaPauseFailure } from "./codevalancheAgentSubscriptionQuotaContract.ts"
export { sanitizeCodevalancheAgentSnapshotForJson } from "./codevalancheAgentRunOwnerRedaction.ts"
export { readCodevalancheAgentEventsForProjection } from "./codevalancheAgentEventStore.ts"
export type { CodevalancheAgentEventReader, CodevalancheAgentEventStore } from "./codevalancheAgentEventStore.ts"
export type {
  CodevalancheAgentProviderExecutor,
  CodevalancheAgentRunOwnerStreamEmitter,
  CodevalancheAgentRunOwnerDeps,
  CodevalancheAgentRunOwner,
} from "./codevalancheAgentRunOwnerContracts.ts"

type CodevalancheAgentBoundaryAwareApprovalPayload = CodevalancheAgentApprovalPayload & { submittedBoundary?: CodevalancheAgentApprovalPayload["boundary"] }

export { createInMemoryCodevalancheAgentEventStore } from "./codevalancheAgentRunOwnerInMemoryStore.ts"

export function createCodevalancheAgentRunOwner(deps: CodevalancheAgentRunOwnerDeps): CodevalancheAgentRunOwner {
  let runId: string | null = null
  let runNextActionsPromise: Promise<CodevalancheAgentRunState> | null = null

  function currentEvents() {
    return runId ? readCodevalancheAgentEventsForProjection(deps.store, runId) : []
  }

  function readLineageCorrelationId(sourceRunId: string | null | undefined): string | null {
    const normalizedRunId = sourceRunId?.trim()
    if (!normalizedRunId) return null
    const started = readCodevalancheAgentEventsForProjection(deps.store, normalizedRunId).find((event) => event.kind === "run.started")
    const value = (started?.payload as CodevalancheAgentRunStartedPayload | undefined)?.correlationId
    if (typeof value !== "string" || !value.trim()) return null
    const correlationId = value.trim()
    if (!/^[A-Za-z0-9_-]{1,160}$/u.test(correlationId)) {
      throw new Error("run_correlation_id_invalid")
    }
    return correlationId
  }

  function resolveRunCorrelationId(input: { parentRunId?: string | null; retryOfRunId?: string | null }): string {
    const inherited = [
      readLineageCorrelationId(input.parentRunId),
      readLineageCorrelationId(input.retryOfRunId),
    ].filter((value): value is string => Boolean(value))
    if (new Set(inherited).size > 1) throw new Error("run_correlation_lineage_conflict")
    const correlationId = inherited[0] || deps.newId("correlation")
    if (!/^[A-Za-z0-9_-]{1,160}$/u.test(correlationId)) throw new Error("run_correlation_id_invalid")
    return correlationId
  }

  // Lane C7 (25 Sep 2026): what the append funnel reads from the run's history
  // -- next seq, terminal, degradations, cancel epoch, budget, the latest
  // operation envelope of each tool call -- folded ONCE per event and kept.
  // RETIRED HERE: re-walking the whole run on every append (two reversed
  // copies, a filter, the budget fold, the terminal and degradation scans, each
  // over every event), which made each streamed chunk O(run) and a run O(n^2):
  // 20,000 stdout appends took 2.7 s of owner CPU, the last 5,000 of them
  // 1.0-1.1 s. The store is still the only source of truth: every append reads
  // it once and folds only the events it has not folded yet.
  let appendFold: CodevalancheAgentRunAppendFold | null = null

  function syncRunAppendFold(): CodevalancheAgentRunAppendFold {
    if (!runId) return createCodevalancheAgentRunAppendFold(null)
    const events = readCodevalancheAgentEventsForWriter(deps.store, runId) // + its own chunks still being made durable
    let fold = appendFold
    if (!fold || fold.runId !== runId || !isCodevalancheAgentRunAppendFoldPrefixOf(fold, events)) {
      fold = createCodevalancheAgentRunAppendFold(runId)
      appendFold = fold
    }
    for (let index = fold.length; index < events.length; index += 1) {
      foldCodevalancheAgentRunAppendEvent(fold, events[index]!)
    }
    return fold
  }

  function nextSeq(fold: CodevalancheAgentRunAppendFold = syncRunAppendFold()) {
    return fold.length + 1
  }

  function assertRunMutable(fold: CodevalancheAgentRunAppendFold = syncRunAppendFold()) {
    if (!runId) throw new Error("run_not_started")
    const terminal = fold.terminal
    if (terminal) throw new Error(`run_terminal:${runId}:${terminal.kind}`)
    // Reading a run this build only partly understands is allowed; appending to
    // one is not. The event it could not read may have been the approval, the
    // cancel or the budget cap. resumeRun's validator catches the same thing
    // earlier — this is the seam an owner cannot reach a log without crossing.
    assertCodevalancheAgentDegradationsAllowMutation(fold.degradations)
  }

  function append(kind: CodevalancheAgentEventKind, payload: unknown, payloadV = 1): CodevalancheAgentEvent {
    return appendAt(kind, payload, deps.now(), payloadV)
  }

  function appendAt(
    kind: CodevalancheAgentEventKind,
    payload: unknown,
    timestamp: string,
    payloadV = 1,
    // One read of the run per append: nothing can land between the reads an
    // append makes, because they run without yielding.
    fold: CodevalancheAgentRunAppendFold = syncRunAppendFold(),
    delivery: { synchronous?: boolean } = {},
  ): CodevalancheAgentEvent {
    assertRunMutable(fold)
    if (!runId) throw new Error("run_not_started")
    const event: CodevalancheAgentEvent = sanitizeCodevalancheAgentFailureEvent({
      v: 1,
      runId,
      seq: nextSeq(fold),
      ts: timestamp,
      kind,
      payloadV,
      payload,
    })
    appendCodevalancheAgentOwnerEvent(deps.store, event, delivery) // output events stream: fsyncs off the event loop, same order
    return releaseCodevalancheAgentRunLimitWatch(deps.store, event) // UPF 1.5: an ended run's limit watch is let go
  }

  function appendToolLifecycleEvent(
    kind: Extract<CodevalancheAgentEventKind,
      "tool.requested" | "tool.started" | "tool.provider_entered" | "tool.stdout" | "tool.stderr" | "tool.exited" | "tool.failed">,
    payload: CodevalancheAgentToolRequestedPayload | CodevalancheAgentToolStartedPayload |
      CodevalancheAgentToolProviderEnteredPayload | CodevalancheAgentToolOutputPayload |
      CodevalancheAgentToolExitedPayload | CodevalancheAgentToolFailedPayload,
    options: {
      authorityGrant?: CodevalancheAuthorityGrant | null
      deadlineAt?: string | null
    } = {},
  ): CodevalancheAgentEvent {
    const timestamp = deps.now()
    const fold = syncRunAppendFold()
    const operation = buildToolOperationEnvelope(kind, payload, timestamp, options, fold)
    return appendAt(kind, operation ? { ...payload, operation } : payload, timestamp, 1, fold)
  }

  function buildToolOperationEnvelope(
    kind: Extract<CodevalancheAgentEventKind,
      "tool.requested" | "tool.started" | "tool.provider_entered" | "tool.stdout" | "tool.stderr" | "tool.exited" | "tool.resolved" | "tool.failed">,
    payload: CodevalancheAgentToolRequestedPayload | CodevalancheAgentToolStartedPayload |
      CodevalancheAgentToolProviderEnteredPayload |
      CodevalancheAgentToolOutputPayload | CodevalancheAgentToolExitedPayload |
      CodevalancheAgentToolResolvedPayload | CodevalancheAgentToolFailedPayload,
    timestamp: string,
    options: {
      authorityGrant?: CodevalancheAuthorityGrant | null
      deadlineAt?: string | null
    } = {},
    fold: CodevalancheAgentRunAppendFold = syncRunAppendFold(),
  ): CodevalancheAgentToolOperationEnvelope | undefined {
    const runContractRequired = fold.runContractRequired
    const runtimeIdentity = deps.runtimeIdentity
    if (kind === "tool.requested") {
      if (!runtimeIdentity) {
        if (runContractRequired) throw new Error("codevalanche_agent_operation_runtime_identity_required")
        return undefined
      }
      return createCodevalancheAgentToolOperationEnvelope({
        operationId: payload.toolCallId,
        runtimeIdentity,
        occurredAt: timestamp,
        authorityRequired: isCodevalancheAuthorityGrantRequiredCapability(payload.capabilityId),
        budget: currentOperationBudget(fold),
        deadlineAt: inferCodevalancheAgentToolOperationDeadlineAt({
          explicitDeadlineAt: options.deadlineAt,
          toolInput: (payload as CodevalancheAgentToolRequestedPayload).input,
          occurredAt: timestamp,
        }),
        cancelEpoch: currentCancelEpoch(fold),
      })
    }

    const previous = findLatestToolOperationEnvelope(fold, payload.toolCallId)
    if (!previous) {
      if (runContractRequired) throw new Error("codevalanche_agent_tool_operation_envelope_missing")
      return undefined
    }
    if (!runtimeIdentity) throw new Error("codevalanche_agent_operation_runtime_identity_required")
    const errorCode = kind === "tool.failed"
      ? (payload as CodevalancheAgentToolFailedPayload).error?.code
      : null
    const authorityRequired = isCodevalancheAuthorityGrantRequiredCapability(payload.capabilityId)
    return advanceCodevalancheAgentToolOperationEnvelope({
      previous,
      runtimeIdentity,
      occurredAt: timestamp,
      authority: buildCodevalancheAgentToolOperationAuthority({
        authorityRequired,
        grant: options.authorityGrant,
        denied: errorCode === "authority.denied" || errorCode === "permission_not_granted",
        previous: previous.payload.authority,
      }),
      budget: currentOperationBudget(fold),
      cancelEpoch: currentCancelEpoch(fold),
      outcome: classifyCodevalancheAgentToolOperationOutcome({ eventKind: kind, errorCode }),
    })
  }

  function currentOperationBudget(fold: CodevalancheAgentRunAppendFold) {
    return buildCodevalancheAgentToolOperationBudget({
      snapshotEventSeq: fold.budgetSnapshotEventSeq,
      // Lane MB (24 Sep 2026): the budget fold, not a whole-run replay per
      // streamed chunk — see readCodevalancheAgentRunBudgetExhausted.
      exhausted: fold.budget?.exhausted ?? false,
    })
  }

  function currentCancelEpoch(fold: CodevalancheAgentRunAppendFold) {
    return parseCodevalancheAgentToolOperationCancelEpoch(fold.cancelRequests)
  }

  function findLatestToolOperationEnvelope(
    fold: CodevalancheAgentRunAppendFold,
    toolCallId: string,
  ): CodevalancheAgentToolOperationEnvelope | null {
    const operation = fold.latestOperationByToolCallId.get(toolCallId)
    return operation === undefined ? null : parseCodevalancheAgentToolOperationEnvelope(operation)
  }

  function replay() {
    return replayCodevalancheAgentRun(currentEvents())
  }

  function requirePendingApproval(
    approvalId: string,
    scope: CodevalancheAgentPermissionScope,
  ): CodevalancheAgentApprovalPayload {
    const state = replay()
    if (!state.pendingApprovalIds.includes(approvalId)) {
      throw new Error("codevalanche_agent_approval_not_pending")
    }
    const requestedApproval = findCodevalancheAgentApprovalRequestedPayload(currentEvents(), approvalId)
    if (!requestedApproval) throw new Error("codevalanche_agent_approval_not_pending")
    if (requestedApproval.scope !== scope) {
      throw new Error("codevalanche_agent_approval_scope_mismatch")
    }
    return requestedApproval
  }

  const humanResponse = createCodevalancheAgentHumanResponsePreparer({
    port: deps.humanResponse, currentEvents, runId: () => runId, actorId: () => replay().actor?.id ?? "",
  })

  function settleRequestedToolsBeforeRunTerminal(
    state: CodevalancheAgentRunState,
    terminal: "failed" | "cancelled",
  ): void {
    for (const toolCall of state.toolCalls) {
      if (toolCall.status !== "requested") continue
      appendToolLifecycleEvent("tool.failed", {
        toolCallId: toolCall.toolCallId,
        capabilityId: toolCall.capabilityId,
        providerId: toolCall.providerId,
        error: terminal === "cancelled"
          ? {
              code: "run_cancelled_before_tool_start",
              message: "The run was cancelled before this tool started.",
            }
          : {
              code: "run_failed_before_tool_start",
              message: "The run failed before this tool started.",
            },
      } satisfies CodevalancheAgentToolFailedPayload)
    }
  }

  function settleRunTerminalIfNeeded(): boolean {
    if (findCodevalancheAgentTerminalEvent(currentEvents())) return true
    const state = replay()
    if (
      state.status === "failed"
      && isUnconfirmedProcessTreeCleanup(state.failedReason)
    ) {
      const reason = state.failedReason || "run_failed"
      settleRequestedToolsBeforeRunTerminal(state, "failed")
      append("run.failed", { reason })
      return true
    }
    if (state.cancelRequested && canReachSafeCancelledState(state)) {
      settleRequestedToolsBeforeRunTerminal(state, "cancelled")
      append("run.cancelled", { reason: "safe_boundary_reached" })
      return true
    }
    if (state.status === "failed") {
      const reason = state.failedReason || "run_failed"
      settleRequestedToolsBeforeRunTerminal(state, "failed")
      append("run.failed", { reason })
      return true
    }
    return false
  }

  function isUnconfirmedProcessTreeCleanup(reason: string | null): boolean {
    return reason === "codex_cli_process_tree_cleanup_failed"
      || reason === "claude_cli_process_tree_termination_failed"
  }

  function assertRunCanFinish(): void {
    const state = replay()
    if (state.status === "failed") {
      settleRunTerminalIfNeeded()
      throw new Error(`run_terminal:${runId}:run.failed`)
    }
    if (state.cancelRequested) throw new Error(`run_cancel_requested:${runId}`)
    const pendingTool = state.toolCalls.some((toolCall) => toolCall.status === "requested" || toolCall.status === "running")
    const pendingExternalDecision = state.externalDiffDecisions.some((decision) => decision.status === "requested")
    if (pendingTool || state.pendingApprovalIds.length > 0 || pendingExternalDecision) {
      throw new Error(`run_has_pending_actions:${runId}`)
    }
  }

  function failPendingUserQuestionTool(
    pending: NonNullable<CodevalancheAgentRunState["pendingUserQuestion"]>,
    code: string,
    message: string,
  ) {
    const tool = replay().toolCalls.find((item) => item.toolCallId === pending.toolCallId)
    if (!tool || tool.status === "failed" || tool.status === "resolved") return
    appendToolLifecycleEvent("tool.failed", {
      toolCallId: tool.toolCallId,
      capabilityId: tool.capabilityId,
      providerId: tool.providerId,
      error: { code, message },
    } satisfies CodevalancheAgentToolFailedPayload)
  }

  return {
    startRun(input) {
      if (runId) throw new Error("run_already_started")
      runId = input.runId?.trim() || deps.newId("run")
      if (input.nativeRunBinding) {
        const binding = NativeRunBindingSchema.parse(input.nativeRunBinding)
        if (binding.runId !== runId || binding.admissionRequestId !== input.admissionRequestId
          || binding.requestSha256 !== input.admissionRequestHash || binding.workspaceId !== input.workspace.id
          || binding.conversationId !== (input.workspace.conversationId || "default")) {
          throw new Error("native_run_binding_mismatch")
        }
      }
      const correlationId = resolveRunCorrelationId(input)
      deps.store.append({
        v: 1,
        runId,
        seq: 1,
        ts: deps.now(),
        kind: "run.started",
        payloadV: 1,
        payload: {
          admissionRequestId: input.admissionRequestId,
          admissionRequestHash: input.admissionRequestHash,
          ...(input.nativeRunBinding ? { nativeRunBinding: structuredClone(input.nativeRunBinding) } : {}),
          correlationId,
          parentRunId: input.parentRunId?.trim() || null,
          actor: input.actor,
          workspace: input.workspace,
          goal: input.goal || null,
          engine: input.engine,
          permissionMode: input.permissionMode || "ask",
          permissionSnapshot: input.permissionSnapshot,
          fullAccessAuthority: input.fullAccessAuthority || null,
          retryOfRunId: input.retryOfRunId?.trim() || null,
          ...(deps.runtimeIdentity ? { runtimeContractVersion: 1 as const } : {}),
        } satisfies CodevalancheAgentRunStartedPayload,
      })
      return replay()
    },

    resumeRun(inputRunId) {
      if (runId) throw new Error("run_already_started")
      const events = readCodevalancheAgentEventsForProjection(deps.store, inputRunId)
      if (events.length === 0) throw new Error("run_not_found")
      const validation = validateCodevalancheAgentEventLog(events)
      if (!validation.ok) {
        throw new Error(`invalid_codevalanche_agent_event_log:${validation.errors.join(",")}`)
      }
      const terminal = findCodevalancheAgentTerminalEvent(events)
      if (terminal) throw new Error(`run_terminal:${inputRunId}:${terminal.kind}`)
      runId = inputRunId
      return replay()
    },

    settleInterruptedRunTerminal() {
      if (!runId) throw new Error("run_not_started")
      settleRunTerminalIfNeeded()
      return replay()
    },

    requestTool(input) {
      if (input.capabilityId === "terminal.exec" && hasUnsettledTerminalExec(replay())) {
        throw new Error("terminal_session_busy")
      }
      try {
        appendToolLifecycleEvent("tool.requested", {
          toolCallId: input.toolCallId || deps.newId("tool"),
          capabilityId: input.capabilityId,
          providerId: input.providerId,
          input: input.toolInput,
          cancelPolicy: input.cancelPolicy || defaultCancelPolicyForCapability(input.capabilityId),
        } satisfies CodevalancheAgentToolRequestedPayload, { deadlineAt: input.deadlineAt })
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        const lostTerminalAdmissionRace =
          input.capabilityId === "terminal.exec" &&
          message.startsWith("invalid_codevalanche_agent_event_log:") &&
          message.includes("non_contiguous_seq:") &&
          hasUnsettledTerminalExec(replay())
        if (lostTerminalAdmissionRace) throw new Error("terminal_session_busy")
        throw error
      }
      return replay()
    },

    async runNextActions() {
      if (runNextActionsPromise) return replay()
      assertRunMutable()
      const pending = runNextActionsUntilBlocked()
      runNextActionsPromise = pending
      try {
        return await pending
      } finally {
        if (runNextActionsPromise === pending) runNextActionsPromise = null
      }
    },

    answerUserQuestion(input) {
      const state = replay()
      const pending = state.pendingUserQuestion
      if (!pending || pending.status === "cancelled" || pending.status === "timed_out" || pending.status === "resumed") {
        throw new Error("ask_user_question_already_settled")
      }
      if (pending.status !== "waiting") throw new Error("ask_user_question_already_settled")
      if (input.requestId !== pending.requestId) throw new Error("ask_user_question_identity_mismatch")
      if (!isValidUserQuestionAnswers(pending.questions, input.answers)) {
        throw new Error("ask_user_question_answer_invalid")
      }
      const provenance = deps.humanResponse ? humanResponse({ kind: "question", requestId: pending.requestId,
        answersSha256: humanResponseAnswersSha256(input.answers) }) : undefined
      append("user_question.answered", {
        requestId: pending.requestId,
        toolCallId: pending.toolCallId,
        providerId: pending.providerId,
        answers: cloneUserQuestionAnswers(input.answers),
        ...(provenance ? { humanResponse: provenance } : {}),
      } satisfies CodevalancheAgentUserQuestionAnsweredPayload)
      if (deliverCodevalancheAgentLiveUserQuestionAnswer({ runId, requestId: pending.requestId, answers: input.answers })) append("user_question.resume_started", questionIdentityPayload(pending)) // #56: the turn that asked still waits
      return replay()
    },

    grantApproval(input) {
      assertRunMutable()
      const requestedApproval = requirePendingApproval(input.approvalId, input.scope)
      const submittedBoundary = input.boundary
      const payload: CodevalancheAgentBoundaryAwareApprovalPayload = {
        approvalId: input.approvalId,
        scope: input.scope,
        grant: input.grant || (input.batched ? "batch" : "auto"),
        boundary: normalizeCodevalancheAgentApprovalEventBoundary(
          input.scope,
          input.boundary || requestedApproval?.boundary || "run",
        ),
        ...(requestedApproval?.toolCallId ? { toolCallId: requestedApproval.toolCallId } : {}),
        ...(requestedApproval?.capabilityId ? { capabilityId: requestedApproval.capabilityId } : {}),
        ...(requestedApproval?.providerId ? { providerId: requestedApproval.providerId } : {}),
        ...(requestedApproval?.riskKey ? { riskKey: requestedApproval.riskKey } : {}),
        ...(submittedBoundary ? { submittedBoundary } : {}),
      }
      const provenance = humanResponse({ kind: "approval", approvalId: input.approvalId, scope: input.scope,
        grant: payload.grant, batched: input.batched === true, ...(input.boundary ? { boundary: input.boundary } : {}) })
      append(input.batched ? "approval.batched" : "approval.granted", { ...payload, ...(provenance ? { humanResponse: provenance } : {}) })
      return replay()
    },

    rejectApproval(input) {
      assertRunMutable()
      const requestedApproval = requirePendingApproval(input.approvalId, input.scope)
      const provenance = humanResponse({ kind: "approval", approvalId: input.approvalId, scope: input.scope,
        grant: "deny", batched: false, ...(input.boundary ? { boundary: input.boundary } : {}) })
      append("approval.rejected", {
        approvalId: input.approvalId,
        scope: input.scope,
        grant: "deny",
        ...(requestedApproval.nativeRequest ? { nativeRequest: requestedApproval.nativeRequest } : {}),
        boundary: normalizeCodevalancheAgentApprovalEventBoundary(
          input.scope,
          input.boundary || requestedApproval?.boundary || "run",
        ),
        ...(requestedApproval?.toolCallId ? { toolCallId: requestedApproval.toolCallId } : {}),
        ...(requestedApproval?.capabilityId ? { capabilityId: requestedApproval.capabilityId } : {}),
        ...(requestedApproval?.providerId ? { providerId: requestedApproval.providerId } : {}),
        ...(requestedApproval?.riskKey ? { riskKey: requestedApproval.riskKey } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(provenance ? { humanResponse: provenance } : {}),
      } satisfies CodevalancheAgentApprovalPayload)
      settleRunTerminalIfNeeded()
      return replay()
    },

    requestCancel(input = {}) {
      if (runId && deps.readRunStopRequest?.(runId)?.answeredAtStop && replay().toolCalls.some((toolCall) => toolCall.status === "running")) return replay() // #53 race: the harness keeps the answer this Stop found complete (codevalancheAgentAnsweredStop.ts)
      append("run.cancel.requested", { reason: input.reason || "user" })
      const pending = replay().pendingUserQuestion
      if (pending && (pending.status === "waiting" || pending.status === "answered")) {
        append("user_question.cancelled", questionIdentityPayload(pending))
        if (!withdrawCodevalancheAgentLiveUserQuestion({ runId, requestId: pending.requestId })) failPendingUserQuestionTool(pending, "ask_user_question_cancelled", "The user cancelled the pending question.") // #56: a waiting turn ends its own tool
      }
      settleRunTerminalIfNeeded()
      return replay()
    },

    recordExternalDiffDecisionRequested(input) {
      append("external_diff.decision_requested", input)
      return replay()
    },

    recordExternalDiffDecided(input) {
      append("external_diff.decided", input)
      return replay()
    },

    recordBudgetUpdated(input) {
      append("budget.updated", input)
      return replay()
    },

    recordEvidence(input) { appendAt("evidence.added", input, deps.now(), 1, undefined, { synchronous: true }); return replay() }, // answers with the state it made: durable on return

    recordClaimWaived(input) { append("claim.waived", sanitizeCodevalancheAgentClaimWaiverGrant(input)); return replay() },

    reconcileInterruptedExternalAgentRun(input) {
      const state = replay()
      const runtimeIdentity = deps.runtimeIdentity
      const events = currentEvents()
      const pending = state.pendingUserQuestion
      // A waiting question survives any number of restarts unanswered.
      if (pending?.status === "waiting") return state
      if (pending?.status === "resuming") {
        // A resume whose worker is alive in this process is simply still
        // running. Before this check the branch fired on the first recovery
        // sweep during the resume and killed it (seen live, 2026-09-09:
        // "resume interrupted by runtime restart" with no restart at all).
        if (input.workerActive) return state
        failPendingUserQuestionTool(
          pending,
          "ask_user_question_resume_interrupted_by_runtime_restart",
          "Codevalanche restarted after the one-shot provider resume began; the resume was not replayed.",
        )
        settleRunTerminalIfNeeded()
        return replay()
      }
      if (state.status === "interrupted") return state
      if (input.workerActive) return state
      if (!runtimeIdentity || !["running", "waiting_approval", "cancel_requested"].includes(state.status)) return state // #28: a Stop whose worker died
      const interrupted = state.toolCalls.find((toolCall) => {
        if (
          toolCall.status !== "running"
          || toolCall.capabilityId !== CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id
          || toolCall.providerId !== "external-agent"
          || toolCall.operation?.ownerId !== runtimeIdentity.ownerId
          || toolCall.operation.runtimeInstanceId === runtimeIdentity.runtimeInstanceId
        ) return false
        return events.some((event) =>
          event.kind === "tool.started"
          && (event.payload as { toolCallId?: unknown }).toolCallId === toolCall.toolCallId)
      })
      if (!interrupted) {
        if (state.cancelRequested && settleRunTerminalIfNeeded()) return replay() // #28: the Stop had reached its boundary
        // A crash can land between the native diff receipt and run.finished.
        // Only close a fully accounted turn from a previous runtime; never
        // replay the provider or claim success for an uncertain operation.
        const decidedNativeTurn = state.toolCalls.some((toolCall) =>
          toolCall.status === "resolved"
          && toolCall.capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id
          && toolCall.providerId === "external-agent"
          && toolCall.operation?.ownerId === runtimeIdentity.ownerId
          && toolCall.operation.runtimeInstanceId !== runtimeIdentity.runtimeInstanceId
          && state.externalDiffDecisions.some((decision) =>
            decision.toolCallId === toolCall.toolCallId && decision.status === "decided"
            && decision.result === "applied" && decision.applied))
        if (state.status === "running" && decidedNativeTurn && !state.cancelRequested
          && state.pendingApprovalIds.length === 0 && !state.pendingUserQuestion
          && state.toolCalls.every((toolCall) => toolCall.status === "resolved")
          && state.externalDiffDecisions.every((decision) => decision.status === "decided")) {
          assertRunCanFinish()
          append("run.finished", { reason: "recovered_completed_native_turn" })
          return replay()
        }
        // Lot G — G1 (TR-05 🟠): an admitted run nothing ever drove.
        if (isCodevalancheAgentRunNeverStartedPastGrace(state, events, deps.now())) {
          settleRequestedToolsBeforeRunTerminal(state, "failed")
          append("run.failed", { reason: CODEVALANCHE_AGENT_RUN_START_TIMED_OUT_REASON })
          return replay()
        }
        return state
      }
      // These requests belonged to a process that no longer exists. Declining
      // them grants nothing and records the expiry reason, without inventing a
      // user's answer or leaving a card that no native waiter can consume.
      // Lot F — F1 (Q104): shared with the turn the shell ended at a close.
      expireNativeApprovalsOfToolCall(interrupted.toolCallId, events)
      appendToolLifecycleEvent("tool.failed", {
        toolCallId: interrupted.toolCallId,
        capabilityId: interrupted.capabilityId,
        providerId: interrupted.providerId,
        error: { ...CODEVALANCHE_AGENT_RUNTIME_INTERRUPTION_ERROR },
      } satisfies CodevalancheAgentToolFailedPayload)
      if (state.cancelRequested) settleRunTerminalIfNeeded() // #28: the person's Stop ends it `cancelled`, never `failed`
      return replay()
    },

    recoverInterruptedRun(input) {
      const state = replay()
      const recovery = state.recovery
      if (state.status !== "interrupted" || !recovery) throw new Error("run_not_interrupted")
      if (input.decision === "verify" && input.handoffRunId === undefined) {
        // H112: Verify is a real check -- of this run's own record of the
        // agent's steps -- and its result is what is recorded. It used to
        // record "inconclusive" without looking at anything.
        const checked = checkCodevalancheAgentInterruptedStep({ state, events: currentEvents() })
        append("run.recovery.decision", {
          decision: "verify",
          uncertainToolCallId: recovery.uncertainToolCallId,
          verification: checked.verification,
          finding: checked.finding,
        } satisfies CodevalancheAgentRecoveryDecisionPayload)
        return replay()
      }
      if (input.decision !== "stop" && input.handoffRunId !== undefined) {
        // H112: the choice runs in a new run (a native run cannot execute
        // again once the process that owned it is gone): Continue, Repeat, or
        // a Verify that asks the agent. The caller hands the new run's id over
        // once that run has started; this run records where the choice went
        // and ends.
        if (!isCodevalancheAgentRecoveryHandoffRunId(input.handoffRunId) || input.handoffRunId === runId) {
          throw new Error("recovery_handoff_run_invalid")
        }
        if (recovery.handoffRunId && recovery.handoffRunId !== input.handoffRunId) {
          throw new Error("recovery_handoff_run_conflict")
        }
        // A decision already recorded for this new run (a crash landed before
        // the end below) is not recorded twice; only the end is written.
        if (recovery.handoffRunId !== input.handoffRunId) {
          append("run.recovery.decision", {
            decision: input.decision,
            uncertainToolCallId: recovery.uncertainToolCallId,
            verification: recovery.verification,
            handoffRunId: input.handoffRunId,
          } satisfies CodevalancheAgentRecoveryDecisionPayload)
        }
        append("run.cancel.requested", {
          reason: input.decision === "continue"
            ? CODEVALANCHE_AGENT_RECOVERY_CONTINUED_REASON
            : input.decision === "repeat"
              ? CODEVALANCHE_AGENT_RECOVERY_REPEATED_REASON
              : CODEVALANCHE_AGENT_RECOVERY_CHECKED_REASON,
        })
        settleRunTerminalIfNeeded()
        return replay()
      }
      const verification = recovery.verification
      append("run.recovery.decision", {
        decision: input.decision,
        uncertainToolCallId: recovery.uncertainToolCallId,
        verification,
      } satisfies CodevalancheAgentRecoveryDecisionPayload)
      if (input.decision === "repeat") {
        const uncertain = state.toolCalls.find((toolCall) => toolCall.toolCallId === recovery.uncertainToolCallId)
        if (!uncertain) throw new Error("recovery_tool_not_found")
        appendToolLifecycleEvent("tool.requested", {
          toolCallId: deps.newId("tool"),
          capabilityId: uncertain.capabilityId,
          providerId: uncertain.providerId,
          input: uncertain.input,
          cancelPolicy: uncertain.cancelPolicy,
        } satisfies CodevalancheAgentToolRequestedPayload)
      } else if (input.decision === "stop") {
        append("run.cancel.requested", { reason: "user_stopped_after_recovery" })
        settleRunTerminalIfNeeded()
      }
      return replay()
    },

    finishRun(input = {}) {
      if (input.failed) { if (!settleRunTerminalIfNeeded()) { settleRequestedToolsBeforeRunTerminal(replay(), "failed"); append("run.failed", { reason: input.reason || "run_failed" }) } return replay() } // a refused run nothing started ends failed, never finished
      assertRunCanFinish()
      append("run.finished", { reason: input.reason || "completed" })
      return replay()
    },

    failRunAtRefusedQuotaPause(input) { // N28, 13 Oct: its usage-limit pause could not be written
      if (!settleRunTerminalIfNeeded()) append("run.failed", readCodevalancheAgentRefusedQuotaPauseFailure(replay(), input.reason))
      return replay()
    },

    replay,

    events() {
      return runId ? deps.store.list(runId) : []
    },
  }

  async function runNextActionsUntilBlocked(): Promise<CodevalancheAgentRunState> {
    while (true) {
      if (settleRunTerminalIfNeeded()) return replay()
      const state = replay()
      if (state.cancelRequested || state.status !== "running") return state
      if (state.pendingUserQuestion?.status === "answered") {
        const pending = state.pendingUserQuestion
        const tool = state.toolCalls.find((item) => item.toolCallId === pending.toolCallId)
        if (!tool || tool.status !== "running" || tool.providerId !== pending.providerId) {
          throw new Error("ask_user_question_tool_identity_mismatch")
        }
        const provider = deps.providers[pending.providerId]
        if (!provider) {
          failPendingUserQuestionTool(pending, "provider_missing", "Provider is not registered.")
          settleRunTerminalIfNeeded()
          return replay()
        }
        const request: CodevalancheAgentProviderRequest = {
          providerId: tool.providerId,
          capabilityId: tool.capabilityId,
          input: tool.input,
          runId: state.runId || undefined,
          correlationId: state.correlationId || undefined,
          workspace: state.workspace || undefined,
          goal: state.goal || undefined,
          verifiedPermission: buildCodevalancheAgentVerifiedPermissionMarker(state, tool.capabilityId) || undefined,
          operation: tool.operation,
          userQuestionResume: {
            requestId: pending.requestId,
            questions: pending.questions.map((question) => ({
              ...question,
              options: question.options.map((option) => ({ ...option })),
            })),
            answers: cloneUserQuestionAnswers(pending.answers || {}),
          },
          ...buildCodevalancheAgentProviderPolicyContext({
            state,
            action: {
              type: "call_provider",
              toolCallId: tool.toolCallId,
              capabilityId: tool.capabilityId,
              providerId: tool.providerId,
              input: tool.input,
            },
            events: currentEvents(),
            runtimeTruthMode: deps.runtimeTruth?.truthMode,
          }),
        }
        append("user_question.resume_started", questionIdentityPayload(pending))
        let result: CodevalancheAgentProviderResult
        try {
          const invoke = () => provider.executeStreaming
            ? streamCodevalancheAgentProviderJoiningDeltas(provider.executeStreaming.bind(provider), request, createStreamEmitter(tool.toolCallId, request))
            : provider.execute(request)
          const binding = (currentEvents()[0]?.payload as CodevalancheAgentRunStartedPayload | undefined)?.nativeRunBinding
          result = await settleCodevalancheAgentOwnerStreamedAppendsAfter(deps.store, deps.withNativeProvider ? deps.withNativeProvider(binding, invoke) : invoke()) // N24: output durable off the loop before tool.resolved
        } catch (error) {
          result = {
            ok: false,
            error: {
              code: "provider_execution_failed",
              message: error instanceof Error ? error.message : "Provider execution failed.",
            },
          }
        }
        if (result.ok && result.interruption) {
          // Owner, 9 Oct 2026 (#31): a resumed turn's NEW question is shown like the first one.
          const followUp = readFollowUpUserQuestion(result, { answeredRequestId: pending.requestId, toolCallId: tool.toolCallId, providerId: tool.providerId, now: deps.now() })
          if (followUp) { append("user_question.requested", followUp); return replay() }
          result = { ok: false, error: { code: "ask_user_question_nested_resume_refused",
            message: "The resumed provider turn repeated the question it was answering, or asked one that cannot be shown." } }
        }
        appendResolvedOrFailedEvent(tool.toolCallId, request, result)
        if (settleRunTerminalIfNeeded()) return replay()
        continue
      }
      const actions = decideCodevalancheAgentNextActions(state, currentEvents())
      const action = actions[0]
      if (!action) return state
      // n10 I2 (Maintainer's native rule, decision A2, 15 Nov 2026): a used-up budget only
      // announces (its budget.updated event stays in the run); the turn is never refused.
      if (action.type === "reject_tool" || isToolOperationDeadlineExpired(action.toolCallId, deps.now())) {
        appendToolLifecycleEvent("tool.failed", {
          toolCallId: action.toolCallId,
          capabilityId: action.capabilityId,
          providerId: action.providerId,
          error: action.type === "reject_tool" ? action.error : {
            code: "operation_deadline_exceeded",
            message: "The tool operation deadline expired before provider dispatch.",
          },
        } satisfies CodevalancheAgentToolFailedPayload)
        if (settleRunTerminalIfNeeded() || action.type !== "reject_tool") return replay()
        continue
      }
      if (action.type === "request_approval") {
        for (const approvalAction of actions) {
          if (approvalAction.type !== "request_approval") continue
          if (replay().cancelRequested || findCodevalancheAgentTerminalEvent(currentEvents())) break
          const approvalId = deps.newId(`approval_${approvalAction.scope.replace(".", "_")}`)
          const policyApprovalRequestId = resolvePolicyApprovalRequestId(approvalId, approvalAction.scope)
          append("approval.requested", {
            approvalId,
            ...(policyApprovalRequestId ? { approvalRequestId: policyApprovalRequestId } : {}),
            scope: approvalAction.scope,
            grant: approvalAction.grant,
            boundary: normalizeCodevalancheAgentApprovalEventBoundary(approvalAction.scope, approvalAction.boundary),
            toolCallId: approvalAction.toolCallId,
            capabilityId: approvalAction.capabilityId,
            providerId: approvalAction.providerId,
            ...(approvalAction.riskKey ? { riskKey: approvalAction.riskKey } : {}),
          } satisfies CodevalancheAgentApprovalPayload)
        }
        return replay()
      }

      const provider = deps.providers[action.providerId]
      if (!provider) {
        appendToolLifecycleEvent("tool.failed", {
          toolCallId: action.toolCallId,
          capabilityId: action.capabilityId,
          providerId: action.providerId,
          error: { code: "provider_missing", message: "Provider is not registered." },
        })
        settleRunTerminalIfNeeded()
        return replay()
      }

      const currentState = replay()
      const permissionRequired = requiresCodevalancheAgentVerifiedPermissionMarker(action.capabilityId)
      const permissionMarker = permissionRequired
        ? buildCodevalancheAgentVerifiedPermissionMarker(currentState, action.capabilityId)
        : null
      if (permissionRequired && !permissionMarker) {
        const permissionCheck = assertCodevalancheAgentCapabilityPermitted(currentState, action.capabilityId)
        appendToolLifecycleEvent("tool.failed", {
          toolCallId: action.toolCallId,
          capabilityId: action.capabilityId,
          providerId: action.providerId,
          error: {
            code: "permission_not_granted",
            message: `Missing permission: ${permissionCheck.missingScopes.join(",") || action.capabilityId}.`,
          },
        })
        settleRunTerminalIfNeeded()
        return replay()
      }

      const request = {
        providerId: action.providerId,
        capabilityId: action.capabilityId,
        input: action.input,
        runId: currentState.runId || undefined,
        correlationId: currentState.correlationId || undefined,
        workspace: currentState.workspace || undefined,
        goal: currentState.goal || undefined,
        verifiedPermission: permissionMarker || undefined,
        ...buildCodevalancheAgentProviderPolicyContext({ state: currentState, action, events: currentEvents(), runtimeTruthMode: deps.runtimeTruth?.truthMode }),
      } satisfies CodevalancheAgentProviderRequest
      const policyContextFailure = evaluateCodevalancheAgentProviderPolicyContextForAction({ state: currentState, action, request })
      if (policyContextFailure) {
        appendResolvedOrFailedEvent(action.toolCallId, request, policyContextFailure)
        settleRunTerminalIfNeeded()
        return replay()
      }
      const authorizedRequest = authorizeCodevalancheAgentProviderRequestOrAppendDenied({
        state: currentState,
        action,
        request,
        events: currentEvents(),
        append: (kind, payload) => {
          if (kind === "tool.failed") {
            appendToolLifecycleEvent(kind, payload as CodevalancheAgentToolFailedPayload)
            return
          }
          append(kind, payload)
        },
      })
      if (!authorizedRequest) {
        settleRunTerminalIfNeeded()
        return replay()
      }
      let providerRequest = authorizedRequest
      const invokeProvider = async (requested: CodevalancheAgentProviderRequest): Promise<CodevalancheAgentProviderResult> => {
        if (
          requested.providerId !== authorizedRequest.providerId
          || requested.capabilityId !== authorizedRequest.capabilityId
        ) {
          throw new Error("provider_request_identity_mismatch")
        }
        const boundaryPreparation = prepareAiProviderInvocationBoundary()
        if (boundaryPreparation) await boundaryPreparation
        markAiProviderInvocationBoundaryEntered()
        appendToolStartedIfNeeded(action.toolCallId, requested)
        const startedOperation = findLatestToolOperationEnvelope(syncRunAppendFold(), action.toolCallId)
        providerRequest = {
          ...requested,
          ...(startedOperation ? { operation: startedOperation } : {}),
        }
        try {
          let harnessStarted = false // item 5: set once the harness's process exists
          const invoke = () => provider.executeStreaming
            ? streamCodevalancheAgentProviderJoiningDeltas(provider.executeStreaming.bind(provider), providerRequest, createStreamEmitter(action.toolCallId, providerRequest, () => { harnessStarted = true }))
            : provider.execute(providerRequest)
          const binding = (currentEvents()[0]?.payload as CodevalancheAgentRunStartedPayload | undefined)?.nativeRunBinding
          const turn = settleCodevalancheAgentOwnerStreamedAppendsAfter(deps.store, deps.withNativeProvider ? deps.withNativeProvider(binding, invoke) : invoke()) // N24: output durable off the loop before tool.resolved
          return await (requested.capabilityId !== CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id ? turn : endCodevalancheAgentTurnAtStopBeforeHarnessStarted({ turn, harnessStarted: () => harnessStarted, runId, readStop: deps.readRunStopRequest }))
        } catch (error) {
          const quotaResult = buildCodevalancheAgentSubscriptionQuotaResult(error)
          if (quotaResult) {
            appendResolvedOrFailedEvent(action.toolCallId, providerRequest, quotaResult)
            throw error
          }
          return {
            ok: false,
            error: {
              code: "provider_execution_failed",
              message: error instanceof Error ? error.message : "Provider execution failed.",
            },
          }
        }
      }
      const workerLiveness = action.capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id
        && currentState.runId
        && deps.runtimeIdentity
        ? deps.claimRunWorkerLiveness?.({
            runId: currentState.runId,
            runtimeIdentity: deps.runtimeIdentity,
          })
        : undefined
      try {
        let result: CodevalancheAgentProviderResult
        result = await invokeProvider(authorizedRequest)
        if (result.ok && result.interruption?.kind === "ask_user_question") {
          const requested = normalizeUserQuestionInterruption({
            result,
            toolCallId: action.toolCallId,
            providerId: providerRequest.providerId,
            now: deps.now(),
          })
          append("user_question.requested", requested)
          return replay()
        }
        // Lot F — F1 (Q104): after a confirmed restart, a turn the shell ended
        // at a close or a log-off is written as the kill's next start writes it.
        const restartInterruption = readConfirmedRestartInterruption(providerRequest, result)
        const hostShutdownInterruption = restartInterruption ? null : readHostShutdownInterruption(providerRequest, result)
        if (hostShutdownInterruption) expireNativeApprovalsOfToolCall(action.toolCallId, currentEvents())
        appendResolvedOrFailedEvent(
          action.toolCallId,
          providerRequest,
          restartInterruption ?? hostShutdownInterruption ?? result,
        )
        if (settleRunTerminalIfNeeded()) return replay()
      } finally {
        workerLiveness?.release()
      }
    }
  }

  function createStreamEmitter(toolCallId: string, request: CodevalancheAgentProviderRequest, onStarted?: () => void): CodevalancheAgentRunOwnerStreamEmitter & { flush(): void } {
    // A child process outlives the run's terminal event by a moment (Stop,
    // a recovery sweep, a failure raced with its last lines). Its late output
    // has nowhere to go: dropped here, never thrown into the socket handler
    // that delivered it, which was an uncaughtException on the whole sidecar.
    const dropAfterTerminal = (write: () => void) => {
      try {
        write()
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("run_terminal:")) return
        throw error
      }
    }
    const emitter: CodevalancheAgentRunOwnerStreamEmitter = {
      started() { onStarted?.(); appendToolStartedIfNeeded(toolCallId, request) },
      stdout(chunk) {
        // Lot E — E5-J: a browser screenshot the harness echoes is journaled as a placeholder.
        const safeChunk = redactSecretLikeJsonLines(omitCodevalancheBrowserScreenshotImageData(chunk))
        observeCodevalancheAgentRunLimits(deps, appendToolLifecycleEvent("tool.stdout", {
          toolCallId,
          capabilityId: request.capabilityId,
          providerId: request.providerId,
          chunk: safeChunk,
        } satisfies CodevalancheAgentToolOutputPayload, { authorityGrant: request.authorityGrant }), append, request)
      },
      stderr(chunk) {
        const safeChunk = redactSecretLikeJsonLines(chunk)
        appendToolLifecycleEvent("tool.stderr", {
          toolCallId,
          capabilityId: request.capabilityId,
          providerId: request.providerId,
          chunk: safeChunk,
        } satisfies CodevalancheAgentToolOutputPayload, { authorityGrant: request.authorityGrant })
      },
      evidence(input) {
        // Lot E — E5-J: the same placeholder in the evidence copy.
        const safeContent = redactSecretLikeJsonLines(omitCodevalancheBrowserScreenshotImageData(input.content))
        observeCodevalancheAgentRunLimits(deps, append("evidence.added", {
          toolCallId,
          capabilityId: request.capabilityId,
          providerId: request.providerId,
          kind: input.kind,
          content: safeContent,
          // `line` is NOT written any more (an unread copy of `content`, 30.6% of the owner's
          // 449 MB journal; history keeps it). #139: a line that is ALSO the tool's stdout says so.
          ...(input.stdoutLine === true ? { stdoutLine: true as const } : {}),
        } satisfies CodevalancheAgentEvidencePayload), append, request)
      },
      approvalRequested(input) {
        append("approval.requested", {
          approvalId: input.approvalId,
          scope: input.scope,
          grant: input.grant || "ask",
          boundary: normalizeCodevalancheAgentApprovalEventBoundary(
            input.scope,
            input.boundary || (input.scope === "fs.write" ? "workspace" : "provider"),
          ),
          reason: input.reason,
          toolCallId,
          capabilityId: request.capabilityId,
          providerId: request.providerId,
          nativeRequest: input.nativeRequest,
        } satisfies CodevalancheAgentApprovalPayload)
      },
      exited(exitCode) {
        appendToolLifecycleEvent("tool.exited", {
          toolCallId,
          capabilityId: request.capabilityId,
          providerId: request.providerId,
          exitCode,
        } satisfies CodevalancheAgentToolExitedPayload, { authorityGrant: request.authorityGrant })
      },
    }
    return coalesceCodevalancheAssistantDeltas({
      started: () => dropAfterTerminal(() => emitter.started()),
      stdout: (chunk) => dropAfterTerminal(() => emitter.stdout(chunk)),
      stderr: (chunk) => dropAfterTerminal(() => emitter.stderr(chunk)),
      evidence: (input) => dropAfterTerminal(() => emitter.evidence(input)),
      approvalRequested: (input) => dropAfterTerminal(() => emitter.approvalRequested(input)),
      approvalWithdrawn: (input) => dropAfterTerminal(() => expireNativeApprovalsOfToolCall(toolCallId, currentEvents(), { approvalId: input.approvalId, reason: "Native request withdrawn by its harness." })), // N1-01
      askUserQuestion: (question) => askCodevalancheAgentLiveUserQuestion({ runId, toolCallId, providerId: request.providerId, now: deps.now, question, pending: () => replay().pendingUserQuestion, append: (kind, payload) => dropAfterTerminal(() => append(kind, payload)) }), // #56: a question the turn holds for
      exited: (exitCode) => dropAfterTerminal(() => emitter.exited(exitCode)),
      settleOutput: () => settleCodevalancheAgentOwnerStreamedAppends(deps.store), // N24
    }, { backlog: () => deps.store.queuedStreamedAppendCount?.() ?? 0 })
  }

  function isToolOperationDeadlineExpired(toolCallId: string, now: string): boolean {
    const operation = findLatestToolOperationEnvelope(syncRunAppendFold(), toolCallId)
    return operation ? isCodevalancheAgentToolOperationDeadlineExpired(operation, now) : false
  }

  /**
   * Asks the injected policy binder for the canonical Studio approval request
   * id of this pause. Fail-soft on purpose: a policy-store failure must never
   * lose the pause — the event then simply carries no policy reference,
   * exactly the pre-binding behavior.
   */
  function resolvePolicyApprovalRequestId(
    approvalId: string,
    scope: CodevalancheAgentPermissionScope,
  ): string | null {
    if (!deps.bindPolicyApprovalRequest) return null
    const state = replay()
    try {
      return deps.bindPolicyApprovalRequest({
        approvalId,
        scope,
        runId: state.runId,
        workspaceId: state.workspace?.id?.trim() || null,
      }) ?? null
    } catch {
      return null
    }
  }
  /**
   * A failed result that follows a person's Stop is the Stop.
   *
   * RETIRED HERE: classifying the harness's abort by which write reached the
   * journal first. The cancel route aborts the harness, then pauses the queue,
   * then journals `run.cancel.requested`; an aborted harness that answered
   * inside that window (0.2.7793: 26 ms from exit to `tool.failed`) closed the
   * run as `run.failed`, and the cancel request then bounced off a closed run.
   * The cancel request is now journaled HERE, before the failure it caused, in
   * exactly the order a Stop that won the race leaves (Sonnet 5, 2026-09-22:
   * `tool.exited`, `run.cancel.requested`, `tool.failed`, `run.cancelled`), so
   * `settleRunTerminalIfNeeded` -- the one terminal classification -- reaches
   * `run.cancelled` by its existing rule. A failure with no Stop behind it
   * (a timeout, a signed-out CLI) is untouched.
   */
  function journalPersonStopBeforeFailure(result: CodevalancheAgentProviderResult): void {
    if (result.ok || !runId || !deps.readRunStopRequest) return
    const stop = deps.readRunStopRequest(runId)
    if (!stop) return
    const events = currentEvents()
    if (findCodevalancheAgentTerminalEvent(events)) return
    if (events.some((event) => event.kind === "run.cancel.requested")) return
    append("run.cancel.requested", { reason: stop.reason.trim() || "user" })
  }

  /**
   * A native harness turn that failed after the person confirmed a restart was
   * ended BY that restart (H104), and is written the way a restart that ended
   * it with this whole process is written on the next start: the action's
   * outcome needs verification and the run is `interrupted`, waiting for
   * Continue / Verify / Repeat / Stop -- which is what the restart question
   * promised ("you can pick it up again after the update").
   *
   * RETIRED HERE: reading the shutdown as the harness's own fault. Measured on
   * 0.2.7793 (23 Sep, Restart to update over a DeepSeek run via Claude Code):
   * `tool.exited`, `tool.failed claude_cli_external_agent_failed
   * (backend_process_io_unknown)`, `run.failed`, and after the update "The run
   * failed: The Claude CLI ended the run without explaining why... check the
   * CLI is signed in". A failure with no confirmed restart behind it, one that
   * is not a native harness turn, and a run the person already stopped keep
   * their own classification; a successful result is never touched.
   */
  function readConfirmedRestartInterruption(
    request: CodevalancheAgentProviderRequest,
    result: CodevalancheAgentProviderResult,
  ): CodevalancheAgentProviderResult | null {
    if (result.ok || !runId || !deps.readRunRestartIntent) return null
    if (
      request.capabilityId !== CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id
      || request.providerId !== "external-agent"
    ) return null
    const restart = deps.readRunRestartIntent(runId)
    if (!restart) return null
    // A Stop the person pressed is theirs, whatever else was happening -- still
    // in memory (lane H journals it next) or already journaled.
    if (deps.readRunStopRequest?.(runId)) return null
    const events = currentEvents()
    if (findCodevalancheAgentTerminalEvent(events)) return null
    if (events.some((event) => event.kind === "run.cancel.requested")) return null
    return {
      ...result,
      error: {
        code: "external_agent_interrupted_by_runtime_restart",
        message: restart.reason === "service"
          ? "Codevalanche restarted its background service while the agent was working, as you confirmed. What the agent finished was not assumed."
          : restart.reason === "rollback"
            ? "Codevalanche restarted into the previous version while the agent was working, as you confirmed. What the agent finished was not assumed."
            : "Codevalanche restarted to update while the agent was working, as you confirmed. What the agent finished was not assumed.",
      },
    }
  }

  /**
   * Lot F — F1 (Q104): A NATIVE HARNESS TURN THE SHELL ENDED IS INTERRUPTED,
   * EXACTLY AS THE NEXT START WRITES A KILL.
   *
   * Closing the Studio (File ▸ Exit, the ✕, Alt+F4 -- which the person
   * confirmed since Q87), logging off or shutting down stop the shell's backend
   * lifecycle authority, which ends the run's harness child, about 0.8 s before
   * the shell ends this process. The adapter then reports the lost child as its
   * own failure: measured by lane J1 on 0.2.7823, `tool.failed
   * claude_cli_external_agent_failed (backend_process_io_unknown)` and
   * `run.failed`, shown as "The Claude CLI ended the run without explaining
   * why... check the CLI is signed in". A kill of the shell leaves the same
   * turn with no outcome, and the next start writes it interrupted, with
   * Continue / Verify / Repeat.
   *
   * With the shell's own answer in hand (`deps.readRunHostShutdown`: it said it
   * stopped serving the run's processes), the failure is written as that kill:
   * the same code and words (`reconcileInterruptedExternalAgentRun`), the turn's
   * native requests expired with the same reason, no `run.failed`. A person's
   * Stop is still a Stop, a confirmed restart keeps its own words (checked
   * first), and a success or a turn that is not a native harness turn is never
   * touched. RETIRED HERE: the close read as the harness's fault.
   */
  function readHostShutdownInterruption(
    request: CodevalancheAgentProviderRequest,
    result: CodevalancheAgentProviderResult,
  ): CodevalancheAgentProviderResult | null {
    if (result.ok || !runId || !deps.readRunHostShutdown) return null
    if (
      request.capabilityId !== CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id
      || request.providerId !== "external-agent"
    ) return null
    if (!deps.readRunHostShutdown(runId)) return null
    if (deps.readRunStopRequest?.(runId)) return null
    const events = currentEvents()
    if (findCodevalancheAgentTerminalEvent(events)) return null
    if (events.some((event) => event.kind === "run.cancel.requested")) return null
    return { ok: false, error: { ...CODEVALANCHE_AGENT_RUNTIME_INTERRUPTION_ERROR } }
  }

  /**
   * The native requests of `toolCallId` still waiting for the person belonged to
   * a process that is gone (or, `only`, one its harness withdrew -- N1-01): each is
   * declined with its reason, granting nothing and leaving no card no waiter consumes.
   */
  function expireNativeApprovalsOfToolCall(toolCallId: string, events: readonly CodevalancheAgentEvent[], only?: { approvalId: string; reason: string }): void {
    for (const event of events) {
      if (event.kind !== "approval.requested") continue
      const approval = event.payload as CodevalancheAgentApprovalPayload
      if (!approval.nativeRequest || approval.toolCallId !== toolCallId || (only && approval.approvalId !== only.approvalId)
        || !replay().pendingApprovalIds.includes(approval.approvalId)) continue
      append("approval.rejected", {
        ...approval,
        grant: "deny",
        reason: only?.reason ?? CODEVALANCHE_AGENT_EXPIRED_NATIVE_REQUEST_REASON,
      } satisfies CodevalancheAgentApprovalPayload)
    }
  }

  function appendResolvedOrFailedEvent(toolCallId: string, request: CodevalancheAgentProviderRequest, result: CodevalancheAgentProviderResult) {
    assertRunMutable()
    if (!runId) throw new Error("run_not_started")
    journalPersonStopBeforeFailure(result)
    if (result.ok && request.capabilityId === CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.id) {
      append("plan.proposed", sanitizeCodevalancheAgentPlanProposal(result.output as CodevalancheAgentPlannerProposeOutput))
    }
    const timestamp = deps.now()
    const terminalPayload = result.ok
      ? {
          toolCallId,
          capabilityId: request.capabilityId,
          providerId: request.providerId,
          output: result.output,
        } satisfies CodevalancheAgentToolResolvedPayload
      : {
          toolCallId,
          capabilityId: request.capabilityId,
          providerId: request.providerId,
          output: result.output,
          error: result.error,
        } satisfies CodevalancheAgentToolFailedPayload
    const fold = syncRunAppendFold()
    const operation = buildToolOperationEnvelope(
      result.ok ? "tool.resolved" : "tool.failed",
      terminalPayload,
      timestamp,
      { authorityGrant: request.authorityGrant },
      fold,
    )
    const event = buildCodevalancheAgentToolResolvedEventFromProviderResult({
      baseEvent: {
        v: 1,
        runId,
        seq: nextSeq(fold),
        ts: timestamp,
      },
      toolCallId,
      request,
      result,
      operation,
    })
    deps.store.append(sanitizeCodevalancheAgentProviderResultEvent(event))
  }

  function appendToolStartedIfNeeded(toolCallId: string, request: CodevalancheAgentProviderRequest): void {
    const existing = replay().toolCalls.find((toolCall) => toolCall.toolCallId === toolCallId)
    if (existing?.status === "running" || existing?.status === "resolved" || existing?.status === "failed") return
    appendToolLifecycleEvent("tool.started", {
      toolCallId,
      capabilityId: request.capabilityId,
      providerId: request.providerId,
      startedAt: deps.now(),
    } satisfies CodevalancheAgentToolStartedPayload, { authorityGrant: request.authorityGrant })
  }

}

/**
 * What a turn cut off with its process is written as, whoever finds it: the
 * next start after a kill (`reconcileInterruptedExternalAgentRun`) and, since
 * Lot F — F1 (Q104), this process when the shell ends the turn at a close.
 */
const CODEVALANCHE_AGENT_RUNTIME_INTERRUPTION_ERROR = Object.freeze({
  code: "external_agent_interrupted_by_runtime_restart",
  message: "The external agent was interrupted when Codevalanche restarted; no completion was assumed.",
})
export const CODEVALANCHE_AGENT_EXPIRED_NATIVE_REQUEST_REASON = "Native request expired because its runtime restarted."

export {
  createFakeCodevalancheAgentFsWriteFileProvider,
  createFakeCodevalancheAgentFsReadFileProvider,
  buildCodevalancheAgentFsReadFileSerializedRequest,
  createFakeCodevalancheAgentFsListDirProvider,
  buildCodevalancheAgentFsListDirSerializedRequest,
  buildCodevalancheAgentFsWriteFileSerializedRequest,
  createFakeCodevalancheAgentGitStatusProvider,
  buildCodevalancheAgentGitStatusSerializedRequest,
  createFakeCodevalancheAgentGitDiffProvider,
  buildCodevalancheAgentGitDiffSerializedRequest,
  createFakeCodevalancheAgentTerminalExecProvider,
  buildCodevalancheAgentTerminalExecSerializedRequest,
  createFakeCodevalancheAgentModelInvokeProvider,
  buildCodevalancheAgentModelInvokeSerializedRequest,
  createFakeCodevalancheAgentPlannerProvider,
  buildCodevalancheAgentPlannerProposeSerializedRequest,
  buildCodevalancheAgentExternalAgentRunSerializedRequest,
} from "./codevalancheAgentRunOwnerFakeProviders.ts"
