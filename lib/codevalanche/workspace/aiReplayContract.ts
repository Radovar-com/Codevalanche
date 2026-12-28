/** What a run kept so it can be read again; it never re-runs by itself. */
export type CodevalancheWorkspaceAiReplayContract = {
  version: 1
  replayId: string
  runId: string
  workspaceId: string
  conversationId: string
  prompt: string
  model: { modelId: string; reasoningEffort: string | null }
  contextBundle: {
    sourceAuthority: "tier2_workspace_filesystem"
    attachmentIds: string[]
    attachmentNames: string[]
    truncations: CodevalancheWorkspacePromptTruncation[]
    omittedInventory: CodevalancheWorkspacePromptOmission[]
  }
  operations: {
    invocationId: string
    toolName: string
    status: "success" | "error"
    changedPaths: string[]
    durationMs: number
  }[]
  changedFiles: string[]
  usage: { startedAt: string; completedAt: string; durationMs: number }
  degradedState: {
    fallbackUsed: boolean
    status: "completed" | "completed_with_warnings" | "failed"
    limitations: string[]
  }
  deterministicReplay: { supported: false; reason: string }
}

/** A part of the prompt that was cut to fit its budget. */
export type CodevalancheWorkspacePromptTruncation = {
  section: string
  removedCount: number
  totalTokens: number
  budgetTokens: number
}

/** A file the prompt did not take, and why. */
export type CodevalancheWorkspacePromptOmission = {
  path: string
  score: number
  reason: "file_skipped" | "low_relevance" | "budget_exhausted"
  estimatedTokens: number
}
