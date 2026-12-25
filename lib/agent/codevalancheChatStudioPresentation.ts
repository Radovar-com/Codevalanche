import type { createCodevalancheChatPresentationState } from "./codevalancheChatPresentationState.ts"
import { readQuotaPause } from "./codevalancheQuotaPause.ts"
type PresentationFacts = ReturnType<ReturnType<typeof createCodevalancheChatPresentationState>["snapshot"]>
import { readCodevalancheAgentRunStatusCapabilities } from "./codevalancheAgentRunStatusTable.ts"
import { readGithubTaskContext } from "../codevalanche/workspace/git/githubTaskInput.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentPlanProposedPayload,
  CodevalancheAgentRunState,
  CodevalancheAgentToolCallProjection,
  CodevalancheAgentToolRequestedPayload,
  CodevalancheAgentUserQuestionAnsweredPayload,
  CodevalancheAgentUserQuestionRequestedPayload,
} from "./codevalancheAgentPlatformKernel.ts"
import type { AgentMessageSendFrames } from "./codevalancheAgentMessage.generated.ts"
import { isCodevalancheProviderDriverId } from "../ai/providerIdentity.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../ai/codevalancheProviderContracts.ts"
import { findPendingRemoteApproval, projectHumanQuestionRequest, requestOccurrence } from "./codevalancheAgentHumanRequestOccurrence.ts"
import { findCodevalancheAgentStudioOlderPendingApprovals, findCodevalancheAgentStudioPendingApproval } from "./codevalancheAgentStudioPendingApproval.ts"
import { readCodevalancheAgentNativeFinalAnswer } from "./codevalancheAgentRunAnswerText.ts"
import {
  adaptCodexContextWindowToOccupancyReport,
  findLatestCodevalancheAgentContextOccupancyReport,
  withCodexAutoCompactTokenLimit,
  type CodevalancheAgentContextOccupancyReport,
} from "./codevalancheAgentContextOccupancy.ts"
import { buildCodevalancheAgentStudioChangeSetSummary } from "./codevalancheAgentStudioChangeSetSummary.ts"
import {
  buildCodexRunPreview,
  buildExternalAgentAssistantMessagePreview,
  buildExternalDiffPreview,
  buildRunFileSafetyPreview,
  buildWorkspaceMutationAuditPreviewWithOverlap,
  extractChangedPathsFromUnifiedDiff,
  findLatestExternalAgentToolCall,
  normalizeComparablePath,
} from "./codevalancheAgentStudioProjectionExternalPreview.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import type { CodevalancheRunProjectedMessagePart } from "../codevalanche/run-os/index.ts"
// Lot D — D3 (Q76): Codex subagents, read once for the steps and the panel.
import type {
  CodevalancheAgentStudioProjectionStatus,
  CodevalancheAgentStudioExternalDiffPreview,
  CodevalancheAgentStudioPlanProposal,
  CodevalancheAgentStudioExternalDiffDecision,
  CodevalancheAgentStudioCodexRun,
  CodevalancheAgentStudioContextOccupancy,
  CodevalancheAgentStudioCancellationState,
  CodevalancheAgentStudioProjection,
  BuildCodevalancheAgentStudioProjectionInput,
  CodevalancheAgentStudioCoreProjection,
} from "./codevalancheAgentStudioProjectionTypes.ts"
import {
  buildCodevalancheAgentStudioProofCard,
  findLatestExternalDiffDecision,
  buildExternalDiffDecisionPreview,
  readCodevalancheAgentToolCallExitCode,
  deriveCodevalancheAgentStudioNativeExternalDiffVerification,
} from "./codevalancheAgentStudioProofCard.ts"
import {
  projectStudioStatus,
  summarizeCodevalancheAgentStudioProjectionStatus,
  wasCodevalancheAgentRunStoppedWhenAppClosed,
} from "./codevalancheAgentStudioRunHistory.ts"
export {
  CODEVALANCHE_AGENT_STUDIO_RUN_HISTORY_ROW_VERSION,
  buildCodevalancheAgentStudioRunHistoryRow,
  matchesCodevalancheAgentStudioRunHistoryFilters,
  compareCodevalancheAgentStudioRunHistoryItems,
  buildCodevalancheAgentStudioRunHistory,
  CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_REASON,
  CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_SUMMARY,
  wasCodevalancheAgentRunStoppedWhenAppClosed,
  resolveCodevalancheAgentStudioWorkspaceRootFromRef,
  normalizeCodevalancheAgentStudioWorkspaceRoot,
} from "./codevalancheAgentStudioRunHistory.ts"
export type { CodevalancheAgentStudioRunHistoryRow } from "./codevalancheAgentStudioRunHistory.ts"
export { buildCodevalancheAgentStudioTimeline } from "./codevalancheAgentStudioTimeline.ts"
export { buildCodevalancheAgentStudioProofCard } from "./codevalancheAgentStudioProofCard.ts"
export type {
  CodevalancheAgentStudioProjectionStatus,
  CodevalancheAgentStudioExternalDiffPreview,
  CodevalancheAgentStudioRemoteApproval,
  CodevalancheAgentStudioPendingApproval,
  CodevalancheAgentStudioPlanProposal,
  CodevalancheAgentStudioExternalDiffDecision,
  CodevalancheAgentStudioCodexRun,
  CodevalancheAgentStudioContextOccupancy,
  CodevalancheAgentStudioRunFileSafetyEntry,
  CodevalancheAgentStudioWorkspaceMutationAudit,
  CodevalancheAgentStudioProofClaimStatus,
  CodevalancheAgentStudioProofClaim,
  CodevalancheAgentStudioProofCardStatus,
  CodevalancheAgentStudioProofCard,
  CodevalancheAgentStudioTimelineTone,
  CodevalancheAgentStudioTimelineItem,
  CodevalancheAgentStudioCancellationState,
  CodevalancheAgentStudioRunHistoryItem,
  CodevalancheAgentStudioProjection,
  BuildCodevalancheAgentStudioProjectionInput,
  CodevalancheAgentStudioCoreProjection,
} from "./codevalancheAgentStudioProjectionTypes.ts"
export { extractChangedPathsFromUnifiedDiff, redactCodevalancheAgentStudioProjectionText }

/** The neutral report in the Studio's shape; the threshold only when reported. */
export function projectCodevalancheAgentStudioContextOccupancy(
  report: CodevalancheAgentContextOccupancyReport | null,
): CodevalancheAgentStudioContextOccupancy | null {
  if (!report) return null
  return {
    kind: "retained_context",
    precision: report.precision,
    source: report.source,
    selectedModelId: report.selectedModelId,
    ...(report.modelChoice ? { modelChoice: report.modelChoice } : {}),
    connectionId: report.connectionId,
    activeContextTokens: report.activeContextTokens,
    effectiveWindowTokens: report.effectiveWindowTokens,
    ...(report.autoCompactThresholdTokens ? { autoCompactThresholdTokens: report.autoCompactThresholdTokens, ...(report.autoCompactThresholdSource === "learned" ? { autoCompactThresholdSource: "learned" as const } : {}) } : {}),
  }
}

/**
 * Retains the authoritative status, approval, proof, child and plan helpers.
 * It intentionally does not build transcript/messages or other display-only
 * previews. Proof remains here because the finished summary depends on it.
 */
export function presentCodevalancheAgentStudioCoreProjection(
  input: BuildCodevalancheAgentStudioProjectionInput,
  facts: PresentationFacts,
): CodevalancheAgentStudioCoreProjection {
  const state = input.state
  const externalTool = findLatestExternalAgentToolCall(state.toolCalls)
  const externalDiff = externalTool ? buildExternalDiffPreview(externalTool, state.evidence) : null
  const externalDiffDecision = externalDiff
    ? buildExternalDiffDecisionPreview(findLatestExternalDiffDecision(state.externalDiffDecisions, externalDiff))
    : null
  const { pendingRemoteApproval, pendingApproval } = facts
  const runningExternalToolCallId =
    externalTool && (externalTool.status === "requested" || externalTool.status === "running")
      ? externalTool.toolCallId
      : null
  const status = projectStudioStatus({
    state, pendingRemoteApproval, externalDiff, externalDiffDecision, runningExternalToolCallId,
  })
  const proofCard = buildCodevalancheAgentStudioProofCard({ state, externalDiff, externalDiffDecision })
  const { childActivities, agentPlan } = facts
  const cancellation = buildCodevalancheAgentStudioCancellationState({
    boundary: state.stopBoundary, cancelRequested: state.cancelRequested, activeTool: findLatestActiveToolCall(state.toolCalls), status, externalDiff, externalDiffDecision,
  })
  return {
    runId: state.runId,
    status,
    summary: summarizeCodevalancheAgentStudioProjectionStatus(status, externalDiff, proofCard, externalDiffDecision, {
      stoppedWhenCodevalancheClosed: status === "cancelled" && facts.stoppedWhenClosed,
    }),
    pendingRemoteApproval,
    pendingApproval,
    ...(facts.olderPendingApprovals.length ? { olderPendingApprovals: facts.olderPendingApprovals } : {}),
    pendingUserQuestion: projectHumanQuestionRequest(state.pendingUserQuestion, input.events || []),
    externalDiff,
    externalDiffDecision,
    proofCard,
    childActivities,
    agentPlan,
    cancellation,
    runningExternalToolCallId,
  }
}

type SendDecisions = AgentMessageSendFrames["run_decisions"]["decisions"]

function presentSendQuestion(question: NonNullable<SendDecisions>["question"], events: readonly CodevalancheAgentEvent[]) {
  if (!question) return null
  const matches = (payload: Partial<CodevalancheAgentUserQuestionRequestedPayload> | null) => payload?.requestId === question.requestId
    && payload.toolCallId === question.toolCallId && payload.providerId === question.providerId
  const request = events.findLast(event => event.kind === "user_question.requested"
    && matches(event.payload as CodevalancheAgentUserQuestionRequestedPayload))
  if (!request) return null
  const answer = events.findLast(event => event.seq > request.seq && event.kind === "user_question.answered"
    && matches(event.payload as CodevalancheAgentUserQuestionAnsweredPayload))
  return {
    ...(request.payload as CodevalancheAgentUserQuestionRequestedPayload),
    status: question.status, requestedAt: request.ts,
    answers: (answer?.payload as CodevalancheAgentUserQuestionAnsweredPayload | undefined)?.answers ?? null,
    ...requestOccurrence(request),
  }
}

/** Refresh decision presentation without replacing the rest of the live run projection. */
export function presentCodevalancheAgentStudioSendDecisions(
  previous: CodevalancheAgentStudioProjection,
  decisions: SendDecisions,
  events: readonly CodevalancheAgentEvent[],
  boundary?: CodevalancheAgentRunState["stopBoundary"],
): CodevalancheAgentStudioProjection {
  if (!decisions) {
    return { ...previous, pendingApproval: null, pendingRemoteApproval: null, pendingUserQuestion: null }
  }
  const requested = new Set(decisions.requestedApprovalToolIds)
  const approvalEvents = events.filter(event => event.kind === "approval.requested"
    || (event.kind === "tool.requested" && requested.has((event.payload as CodevalancheAgentToolRequestedPayload).toolCallId)))
  const toolCalls = approvalEvents.flatMap(event => event.kind === "tool.requested"
    ? [{ ...(event.payload as CodevalancheAgentToolRequestedPayload), status: "requested" as const }] : [])
  const approvalState = { pendingApprovalIds: decisions.pendingApprovalIds, toolCalls }
  const remote = findPendingRemoteApproval(approvalState, approvalEvents)
  const approval = findCodevalancheAgentStudioPendingApproval(approvalState, approvalEvents)
  const pendingRemoteApproval = remote?.expectedRequestRevision ? remote : null
  const pendingApproval = approval?.expectedRequestRevision ? approval : null
  const olderPendingApprovals = findCodevalancheAgentStudioOlderPendingApprovals(approvalState, approvalEvents)
  const { externalDiff, externalDiffDecision, proofCard } = previous
  const { runningExternalToolCallId } = decisions
  const status = projectStudioStatus({
    state: { runId: previous.runId, status: decisions.status },
    pendingRemoteApproval, runningExternalToolCallId, externalDiff, externalDiffDecision,
  })
  const plan = decisions.planId === null ? undefined : events.findLast(event => event.kind === "plan.proposed"
    && (event.payload as CodevalancheAgentPlanProposedPayload | null)?.planId === decisions.planId)
  return {
    ...previous, status, runningExternalToolCallId, pendingRemoteApproval, pendingApproval,
    ...(olderPendingApprovals.length || previous.olderPendingApprovals ? { olderPendingApprovals } : {}),
    pendingUserQuestion: presentSendQuestion(decisions.question, events),
    planProposal: buildCodevalancheAgentStudioPlanProposal((plan?.payload as CodevalancheAgentPlanProposedPayload | undefined) ?? null),
    summary: summarizeCodevalancheAgentStudioProjectionStatus(status, externalDiff, proofCard, externalDiffDecision, {
      stoppedWhenCodevalancheClosed: status === "cancelled" && wasCodevalancheAgentRunStoppedWhenAppClosed({ stopBoundary: boundary }),
    }),
    cancellation: buildCodevalancheAgentStudioCancellationState({
      boundary, cancelRequested: decisions.cancelRequested, activeTool: decisions.activeTool, status, externalDiff, externalDiffDecision,
    }),
  }
}

export function presentCodevalancheAgentStudioProjection(
  input: BuildCodevalancheAgentStudioProjectionInput,
  messageParts: CodevalancheRunProjectedMessagePart[],
  core: CodevalancheAgentStudioCoreProjection,
  facts: PresentationFacts,
): CodevalancheAgentStudioProjection {
  const { status, summary, externalDiff, externalDiffDecision, pendingRemoteApproval,
    pendingApproval, proofCard, childActivities, agentPlan, cancellation, runningExternalToolCallId,
  } = core
  const state = input.state
  const externalTool = findLatestExternalAgentToolCall(state.toolCalls)
  const assistantMessage = externalTool ? buildExternalAgentAssistantMessagePreview(externalTool) : null
  const nativeFinalAnswer = externalTool?.status === "resolved"
    ? readCodevalancheAgentNativeFinalAnswer(externalTool.output, externalTool.toolCallId) : undefined
  const githubTaskSource = readGithubTaskContext(String((externalTool?.input as { prompt?: unknown } | undefined)?.prompt ?? ""))?.target
  const codex = externalTool ? buildCodexRunPreview(externalTool, state) : null
  // Legacy Node reads have only the journal's engine field. A native null
  // is an explicit refusal to bind, including on reconnect.
  const turnModel = state.turnModel === undefined ? state.engine : state.turnModel
  const contextOccupancy = buildCodevalancheAgentStudioContextOccupancy({
    toolCalls: state.toolCalls,
    codex,
    selectedModelId: turnModel?.selectedModelId?.trim() || "",
    configuredAutoCompactTokenLimit: facts.configuredAutoCompactTokenLimit,
  })
  const harnessPermissionMode = facts.harnessPermissionMode
  const workspaceMutationAudit = externalTool
    ? buildWorkspaceMutationAuditPreviewWithOverlap(externalTool, state)
    : null
  const runFileSafety = externalTool ? buildRunFileSafetyPreview(externalTool) : null
  const boundChoice = turnModel?.modelChoice
  const boundModelId = turnModel?.selectedModelId
  const boundDriverId = boundChoice?.driverId
  const runProviderDriverId = isCodevalancheProviderDriverId(boundDriverId) ? boundDriverId : null
  const runFolder = readCodevalancheAgentRunFolder(state, externalTool?.input)
  const handoff = readCodevalancheAgentHandoff(externalTool, facts.answeredTools)
  const planProposal = buildCodevalancheAgentStudioPlanProposal(state.planProposals.at(-1) || null)
  const timeline = facts.timeline
  const quotaPause = readQuotaPause(input)

  return {
    runId: state.runId,
    ...(quotaPause ? { quotaPause } : {}),
    ...(state.finishedAt ? { finishedAt: state.finishedAt } : {}),
    status,
    summary,
    ...(boundModelId && boundChoice?.harnessId && boundChoice.modelId && !isCodevalancheAgentDefaultRunChoice(boundChoice)
      ? { runModelBinding: { selectedModelId: boundModelId, modelChoice: {
          harnessId: boundChoice.harnessId, driverId: boundChoice.driverId,
          connectionId: boundChoice.connectionId, modelId: boundChoice.modelId,
          ...(boundChoice.harnessConnectionId ? { harnessConnectionId: boundChoice.harnessConnectionId } : {}),
        } } }
      : {}),
    ...(isCodevalancheAgentDefaultRunChoice(boundChoice)
      ? { modelChoice: structuredClone(boundChoice), effectiveModelId: null }
      : {}),
    vercelResults: facts.vercelResults,
    assistantMessage,
    ...(nativeFinalAnswer ? { nativeFinalAnswer } : {}),
    ...(githubTaskSource ? { githubTaskSource } : {}),
    planProposal,
    pendingRemoteApproval,
    pendingApproval,
    ...(core.olderPendingApprovals ? { olderPendingApprovals: core.olderPendingApprovals } : {}),
    pendingUserQuestion: core.pendingUserQuestion,
    externalDiff,
    externalDiffDecision,
    changeSet: buildCodevalancheAgentStudioChangeSetSummary(externalDiff, externalDiffDecision),
    externalDiffVerified: externalDiff ? hasVerifiedCodevalancheAgentStudioExternalDiff(state, externalDiff) : false,
    proofCard,
    timeline,
    messageParts,
    childActivities,
    agentPlan,
    cancellation,
    budget: state.budget,
    runningExternalToolCallId,
    codex,
    contextOccupancy: facts.contextOccupancyInvalidated ? null : projectCodevalancheAgentStudioContextOccupancy(facts.contextOccupancy) ?? contextOccupancy,
    ...(facts.contextOccupancyInvalidated ? { contextOccupancyInvalidated: true as const } : {}),
    ...(harnessPermissionMode ? { harnessPermissionMode } : {}),
    ...(runProviderDriverId ? { runProviderDriverId } : {}),
    ...(runFolder ? { runFolder } : {}),
    ...(handoff ? { handoff } : {}),
    workspaceMutationAudit,
    ...(runFileSafety ? { runFileSafety } : {}),
    failedReason: state.failedReason,
    ...(state.failedDetail ? { failedDetail: state.failedDetail } : {}),
    recovery: redactCodevalancheAgentStudioRecovery(state.recovery),
    ...(state.status === "interrupted"
      ? { recoveryChoices: facts.recoveryChoices! }
      : {}),
  }
}

/** The Verify finding names a raw command or path; it is shown redacted, like the live plan's activity. */
function redactCodevalancheAgentStudioRecovery(
  recovery: CodevalancheAgentRunState["recovery"],
): CodevalancheAgentRunState["recovery"] {
  if (!recovery?.finding) return recovery
  const finding = recovery.finding
  return {
    ...recovery,
    finding: {
      ...finding,
      lastStepTarget: finding.lastStepTarget ? redactCodevalancheAgentStudioProjectionText(finding.lastStepTarget) : null,
      lastStepToolName: finding.lastStepToolName ? redactCodevalancheAgentStudioProjectionText(finding.lastStepToolName) : null,
    },
  }
}

/**
 * Retained-context occupancy for ANY driver.
 *
 * DEFECT THIS PREVENTS: this function used to take a `CodevalancheAgentStudioCodexRun`
 * and read `codex.contextWindow`, so its argument type made occupancy
 * structurally impossible for the other thirteen ids in
 * `CODEVALANCHE_PROVIDER_DRIVER_IDS`. It now reads the provider-neutral report first
 * (`codevalanche.agent.context_occupancy.v1`, any runtime may attach it to a resolved
 * tool call) and treats Codex as ONE producer behind an adapter — so Codex does
 * not regress and a second producer needs no change here.
 */
function buildCodevalancheAgentStudioContextOccupancy(input: {
  toolCalls: CodevalancheAgentToolCallProjection[]
  codex: CodevalancheAgentStudioCodexRun | null
  selectedModelId: string
  configuredAutoCompactTokenLimit: number | null
}): CodevalancheAgentStudioContextOccupancy | null {
  const report: CodevalancheAgentContextOccupancyReport | null = findLatestCodevalancheAgentContextOccupancyReport(input.toolCalls, {
    selectedModelId: input.selectedModelId,
  })
    ?? adaptCodexContextWindowToOccupancyReport(input.codex?.contextWindow ?? null)
  // F5: a Codex run's configured auto-compaction limit, sent once on its stdout.
  return projectCodevalancheAgentStudioContextOccupancy(report?.driverId === "codex"
    ? withCodexAutoCompactTokenLimit(report, input.configuredAutoCompactTokenLimit)
    : report)
}

export function redactCodevalancheAgentStudioMessagePart(part: CodevalancheRunProjectedMessagePart): CodevalancheRunProjectedMessagePart {
  return {
    ...part,
    title: redactCodevalancheAgentStudioProjectionText(part.title),
    body: part.body ? redactCodevalancheAgentStudioProjectionText(part.body) : null,
    relatedId: part.relatedId ? redactCodevalancheAgentStudioProjectionText(part.relatedId) : null,
    changedPaths: part.changedPaths.map(redactCodevalancheAgentStudioProjectionText),
    metadata: Object.fromEntries(Object.entries(part.metadata).map(([key, value]) => [
      key,
      typeof value === "string" ? redactCodevalancheAgentStudioProjectionText(value) : value,
    ])),
  }
}

function buildCodevalancheAgentStudioPlanProposal(
  plan: CodevalancheAgentPlanProposedPayload | null,
): CodevalancheAgentStudioPlanProposal | null {
  if (!plan) return null
  return {
    planId: redactCodevalancheAgentStudioProjectionText(plan.planId),
    providerId: redactCodevalancheAgentStudioProjectionText(plan.providerId),
    goal: redactCodevalancheAgentStudioProjectionText(plan.goal),
    summary: redactCodevalancheAgentStudioProjectionText(plan.summary),
    steps: plan.steps.map((step) => ({
      id: redactCodevalancheAgentStudioProjectionText(step.id),
      title: redactCodevalancheAgentStudioProjectionText(step.title),
      description: step.description ? redactCodevalancheAgentStudioProjectionText(step.description) : null,
      suggestedCapabilityId: step.suggestedCapabilityId
        ? redactCodevalancheAgentStudioProjectionText(step.suggestedCapabilityId)
        : null,
    })),
  }
}

function buildCodevalancheAgentStudioCancellationState(input: {
  boundary?: CodevalancheAgentRunState["stopBoundary"]
  cancelRequested: boolean
  activeTool: Pick<CodevalancheAgentToolCallProjection, "cancelPolicy" | "capabilityId"> | null
  status: CodevalancheAgentStudioProjectionStatus
  externalDiff: CodevalancheAgentStudioExternalDiffPreview | null
  externalDiffDecision: CodevalancheAgentStudioExternalDiffDecision | null
}): CodevalancheAgentStudioCancellationState {
  const phase = input.boundary?.phase
  // Only legacy states lack a native Stop boundary.
  // P09 P7: display only. `status` is the shown status of the engine's state
  // (`projectStudioStatus`), so its row is the engine's lifecycle: a run the
  // engine stopped shows "Cancelled", a run it ended otherwise shows no Stop
  // under way, whatever `cancelRequested` still says.
  const lifecycle = readCodevalancheAgentRunStatusCapabilities(input.status)
  if (phase ? phase === "cancelled" : lifecycle?.outcome === "stopped") {
    return {
      requested: false,
      phase: "cancelled",
      boundaryLabel: "Cancelled",
      detail: "Run stopped at a safe boundary.",
    }
  }

  if (phase ? phase === "none" : !lifecycle?.started || lifecycle.outcome !== null || (!input.cancelRequested && !lifecycle.stopLanded)) {
    return {
      requested: false,
      phase: "none",
      boundaryLabel: null,
      detail: null,
    }
  }

  if (phase ? phase === "diff_review_pending" : input.externalDiff && !input.externalDiffDecision?.result) {
    return {
      requested: true,
      phase: "diff_review_pending",
      boundaryLabel: "Diff review pending",
      detail: "Stop requested. Reject the proposed diff to discard the sandbox; the workspace is unchanged until Apply.",
    }
  }

  const activeTool = input.boundary ?? input.activeTool
  if (!activeTool?.capabilityId) {
    return {
      requested: true,
      phase: "requested",
      boundaryLabel: "Safe boundary",
      detail: "Stop requested. Codevalanche will stop before the next provider step.",
    }
  }

  if (phase ? phase === "waiting_non_cancelable_boundary" : input.activeTool?.cancelPolicy === "non_cancelable_after_start") {
    return {
      requested: true,
      phase: "waiting_non_cancelable_boundary",
      boundaryLabel: "Non-cancelable after start",
      detail: `${activeTool.capabilityId} is past its interrupt boundary. Codevalanche will stop at the next safe boundary.`,
    }
  }

  if (phase ? phase === "waiting_safe_boundary" : input.activeTool?.cancelPolicy === "boundary_only") {
    return {
      requested: true,
      phase: "waiting_safe_boundary",
      boundaryLabel: "Waiting for safe boundary",
      detail: `${activeTool.capabilityId} is running. Codevalanche will stop when the provider returns control.`,
    }
  }

  return {
    requested: true,
    phase: "requested",
    boundaryLabel: "Reversible step",
    detail: `${activeTool.capabilityId} can be abandoned before workspace changes are committed.`,
  }
}

function findLatestActiveToolCall(toolCalls: CodevalancheAgentToolCallProjection[]): CodevalancheAgentToolCallProjection | null {
  return [...toolCalls]
    .reverse()
    .find((toolCall) => toolCall.status === "requested" || toolCall.status === "running") || null
}

// Enriched approval view for the trust surface: pairs the pending approval
// with the terminal command it would unblock so the user approves a concrete
// command, not an opaque scope. Derived purely from existing events.

function hasVerifiedCodevalancheAgentStudioExternalDiff(
  state: CodevalancheAgentRunState,
  externalDiff: CodevalancheAgentStudioExternalDiffPreview,
): boolean {
  return state.toolCalls.some((toolCall) => isSuccessfulCodevalancheAgentStudioExternalDiffVerification(toolCall, externalDiff))
    || deriveCodevalancheAgentStudioNativeExternalDiffVerification(state, externalDiff).outcome === "verified"
}

function isSuccessfulCodevalancheAgentStudioExternalDiffVerification(
  toolCall: CodevalancheAgentToolCallProjection,
  externalDiff: CodevalancheAgentStudioExternalDiffPreview,
): boolean {
  if (toolCall.capabilityId !== "terminal.exec") return false
  if (toolCall.status !== "resolved") return false
  if (readCodevalancheAgentToolCallExitCode(toolCall) !== 0) return false
  const input = toolCall.input as {
    cwd?: unknown
    externalDiffVerification?: { approvalId?: unknown; artifactId?: unknown; diffSha256?: unknown; worktreePath?: unknown }
  } | undefined
  const cwd = typeof input?.cwd === "string" ? input.cwd : ""
  if (normalizeComparablePath(cwd) !== normalizeComparablePath(externalDiff.worktreePath)) return false
  const verification = input?.externalDiffVerification
  if (!verification || typeof verification !== "object") return false
  const verificationWorktreePath = typeof verification.worktreePath === "string" ? verification.worktreePath : ""
  if (normalizeComparablePath(verificationWorktreePath) !== normalizeComparablePath(externalDiff.worktreePath)) return false
  if (verification.approvalId !== externalDiff.approvalId) return false
  if (verification.artifactId !== externalDiff.artifactId) return false
  if (typeof verification.diffSha256 !== "string" || !verification.diffSha256.trim()) return false
  return true
}

/** The folder the run's agent starts in: what its launch request named, else the run's local workspace. */
export function readCodevalancheAgentRunFolder(state: Pick<CodevalancheAgentRunState, "workspace">, launchInput: unknown): string | null {
  const requested = (launchInput as { workspaceRoot?: unknown } | null | undefined)?.workspaceRoot
  if (typeof requested === "string" && requested.trim()) return requested.trim()
  const rootRef = state.workspace?.rootRef
  return rootRef?.startsWith("local:") ? rootRef.slice("local:".length).trim() || null : null
}

/** Tipar 3: the step the agent's launch reached, from its journal: recorded, process started, own output seen. */
export function readCodevalancheAgentHandoff(
  launch: Pick<CodevalancheAgentToolCallProjection, "toolCallId" | "status"> | null | undefined,
  answeredTools: ReadonlySet<string>,
): "received" | "handed" | "confirmed" | null {
  if (!launch) return null
  if (answeredTools.has(launch.toolCallId)) return "confirmed"
  return launch.status === "requested" ? "received" : "handed"
}
