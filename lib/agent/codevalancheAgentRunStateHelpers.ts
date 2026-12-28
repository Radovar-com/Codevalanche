import type { CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheRunBudgetState } from "./codevalancheAgentRunBudget.ts"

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

export function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}
