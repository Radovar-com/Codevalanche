import type {
  CodevalancheAgentCancelPolicy,
  CodevalancheAgentExternalDiffDecisionProjection,
  CodevalancheAgentPermission,
  CodevalancheAgentPlanProposedPayload,
  CodevalancheAgentRunState,
  CodevalancheAgentToolCallProjection,
  CodevalancheAgentUserQuestionProjection,
} from "./codevalancheAgentPlatformKernel.ts"
import { cloneCodevalancheRunBudgetState, createEmptyCodevalancheRunBudgetState } from "./codevalancheAgentRunBudget.ts"

export const CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHUNKS = 128
export const CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHARS = 65_536
// Lot G — G3 (TR-09): exported, so a reader of the kept tail knows where it begins.
export const CODEVALANCHE_AGENT_TOOL_OUTPUT_TRUNCATION_MARKER = "[codevalanche-agent-output-truncated]\n"

/** A run before its first event. */
export function createEmptyCodevalancheChatKernelState(): CodevalancheAgentRunState {
  return {
    runId: null,
    parentRunId: null,
    correlationId: null,
    status: "idle",
    startedAt: null,
    actor: null,
    workspace: null,
    goal: null,
    engine: null,
    permissionMode: "ask",
    permissionSnapshot: [],
    fullAccessAuthority: null,
    retryOfRunId: null,
    effectivePermissions: [],
    toolCalls: [],
    planProposals: [],
    evidence: [],
    claimWaivers: [],
    budget: createEmptyCodevalancheRunBudgetState(),
    externalDiffDecisions: [],
    pendingUserQuestion: null,
    pendingApprovalIds: [],
    cancelRequested: false,
    finishedAt: null,
    failedReason: null,
    recovery: null,
    degradedEvents: [],
  }
}

export function cloneCodevalancheAgentRunState(state: CodevalancheAgentRunState): CodevalancheAgentRunState {
  return {
    ...state,
    permissionSnapshot: [...state.permissionSnapshot],
    fullAccessAuthority: state.fullAccessAuthority
      ? {
          ...state.fullAccessAuthority,
          derivation: {
            ...state.fullAccessAuthority.derivation,
            inputs: state.fullAccessAuthority.derivation.inputs.map((item) => ({ ...item })),
            ...(state.fullAccessAuthority.derivation.details
              ? { details: { ...state.fullAccessAuthority.derivation.details } }
              : {}),
          },
        }
      : null,
    effectivePermissions: [...state.effectivePermissions],
    toolCalls: state.toolCalls.map((toolCall) => ({
      ...toolCall,
      stdout: [...toolCall.stdout],
      stderr: [...toolCall.stderr],
    })),
    planProposals: state.planProposals.map(cloneCodevalancheAgentPlanProposal),
    evidence: state.evidence.map((item) => ({ ...item })),
    claimWaivers: state.claimWaivers.map((item) => ({
      ...item,
      actor: { ...item.actor },
    })),
    budget: cloneCodevalancheRunBudgetState(state.budget),
    externalDiffDecisions: state.externalDiffDecisions.map((item) => ({
      ...item,
      changedPaths: [...item.changedPaths],
    })),
    pendingUserQuestion: state.pendingUserQuestion ? cloneUserQuestion(state.pendingUserQuestion) : null,
    ...(state.queuedUserQuestions ? { queuedUserQuestions: state.queuedUserQuestions.map(cloneUserQuestion) } : {}),
    pendingApprovalIds: [...state.pendingApprovalIds],
    recovery: state.recovery ? { ...state.recovery } : null,
  }
}

function cloneUserQuestion(pending: CodevalancheAgentUserQuestionProjection): CodevalancheAgentUserQuestionProjection {
  return {
    ...pending,
    questions: pending.questions.map((question) => ({
      ...question,
      options: question.options.map((option) => ({ ...option })),
    })),
    // Journals carry both choice maps and elicitation replies with nullable content.
    answers: pending.answers ? structuredClone(pending.answers) : null,
  }
}

export function upsertExternalDiffDecision(
  decisions: CodevalancheAgentExternalDiffDecisionProjection[],
  next: CodevalancheAgentExternalDiffDecisionProjection,
): CodevalancheAgentExternalDiffDecisionProjection[] {
  const without = decisions.filter((item) => item.approvalId !== next.approvalId)
  return [...without, { ...next, changedPaths: [...next.changedPaths] }]
}

export function cloneCodevalancheAgentPlanProposal(plan: CodevalancheAgentPlanProposedPayload): CodevalancheAgentPlanProposedPayload {
  return {
    ...plan,
    steps: plan.steps.map((step) => ({ ...step })),
  }
}

export function mergeCodevalancheAgentPermission(
  permissions: readonly CodevalancheAgentPermission[],
  permission: CodevalancheAgentPermission,
): CodevalancheAgentPermission[] {
  return [
    ...permissions.filter((item) => item.scope !== permission.scope || item.boundary !== permission.boundary),
    permission,
  ]
}

export function upsertToolCall(
  toolCalls: readonly CodevalancheAgentToolCallProjection[],
  nextToolCall: CodevalancheAgentToolCallProjection,
): CodevalancheAgentToolCallProjection[] {
  const existing = toolCalls.find((toolCall) => toolCall.toolCallId === nextToolCall.toolCallId)
  if (!existing) return [...toolCalls, nextToolCall]
  return toolCalls.map((toolCall) =>
    toolCall.toolCallId === nextToolCall.toolCallId
      ? { ...toolCall, ...nextToolCall, input: nextToolCall.input ?? toolCall.input }
      : toolCall,
  )
}

export function existingOutputChunks(
  toolCalls: readonly CodevalancheAgentToolCallProjection[],
  toolCallId: string,
  channel: "stdout" | "stderr",
): string[] {
  return toolCalls.find((toolCall) => toolCall.toolCallId === toolCallId)?.[channel] || []
}

export function appendBoundedCodevalancheAgentToolOutputChunk(
  chunks: readonly string[],
  chunk: string,
): string[] {
  return boundCodevalancheAgentToolOutputChunks([...chunks, chunk])
}

function boundCodevalancheAgentToolOutputChunks(chunks: readonly string[]): string[] {
  let selected = chunks.map((chunk) => String(chunk))
  let truncated = false
  if (selected.length > CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHUNKS) {
    truncated = true
    selected = selected.slice(-(CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHUNKS - 1))
  }

  const combined = selected.join("")
  if (combined.length > CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHARS) {
    const tailLimit = Math.max(0, CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHARS - CODEVALANCHE_AGENT_TOOL_OUTPUT_TRUNCATION_MARKER.length)
    return [`${CODEVALANCHE_AGENT_TOOL_OUTPUT_TRUNCATION_MARKER}${combined.slice(-tailLimit)}`]
  }

  if (truncated) {
    return [CODEVALANCHE_AGENT_TOOL_OUTPUT_TRUNCATION_MARKER, ...selected]
  }
  return selected
}

export function existingCancelPolicy(
  toolCalls: readonly CodevalancheAgentToolCallProjection[],
  toolCallId: string,
): CodevalancheAgentCancelPolicy {
  return toolCalls.find((toolCall) => toolCall.toolCallId === toolCallId)?.cancelPolicy || "boundary_only"
}

export function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}
