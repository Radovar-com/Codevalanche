import type { searchCodevalancheWorkspaceCodebase } from "./workspaceCodeSearch.ts"
import type { CodevalancheAgentDefaultChoice } from "../../ai/codevalancheProviderContracts.ts"

type HarnessConversationMessageSelection =
  | { modelId: string }
  | { modelId?: never; modelChoice: CodevalancheAgentDefaultChoice; effectiveModelId: string | null }
import type { runCodevalancheWorkspaceChecks } from "./workspaceChecks.ts"
import type { CodevalancheOperationInverse, OperationResult } from "./operations/types.ts"
/** Preview and browser tools run in the desktop shell; this runtime only ever refuses them. */
type RetiredPreviewToolPayload = { readonly [key: string]: unknown }
import type { CodevalancheWorkspaceAssistantFileChange } from "./workspaceSchemas.ts"
import type { CodevalancheWorkspaceMutationReceipt } from "./workspaceStore.ts"
import type { CodevalancheWorkspacePeerRun } from "./workspaceAgentCoordinationPeerRegistry.ts"
import type {
  AgentConversationCoordinationEntry,
  AgentConversationHarnessOperation,
} from "./workspaceAgentConversationCoordination.ts"
import type { CodevalancheWorkspaceConversationSummary } from "./workspaceConversations.ts"
import type {
  CodevalancheDesktopAutomation,
  CodevalancheDesktopAutomationRun,
} from "../../desktop/codevalancheDesktopAutomationTypes.ts"

type CodevalancheAgentAutomationProjection = {
  id: string
  slug: string
  name: string
  description: string
  enabled: boolean
  trigger: CodevalancheDesktopAutomation["trigger"]
  modelId: string
  connectionId: string | null
  harnessId: string | null
  reasoningEffort: string | null
  runMode: CodevalancheDesktopAutomation["runMode"]
  executionLocality: CodevalancheDesktopAutomation["executionLocality"]
  retryPolicy: CodevalancheDesktopAutomation["retryPolicy"]
  misfirePolicy: CodevalancheDesktopAutomation["misfirePolicy"]
  cooldown: CodevalancheDesktopAutomation["cooldown"]
  revision: number
  createdAt: string
  updatedAt: string
}

type CodevalancheAgentAutomationRunProjection = {
  runId: string
  automationId: string
  conversationId: string | null
  triggerFired: CodevalancheDesktopAutomationRun["triggerFired"]
  startedAt: string
  finishedAt: string | null
  outcome: CodevalancheDesktopAutomationRun["outcome"]
  skipReason: CodevalancheDesktopAutomationRun["skipReason"] | null
  mode: CodevalancheDesktopAutomationRun["mode"]
  attempt: number | null
  rootRunId: string | null
  retryOfRunId: string | null
  retryScheduledFor: string | null
  retryAttemptsExhausted: boolean
  cancelRequestedAt: string | null
  canceledAt: string | null
  interruptedByRestart: boolean
  agentRunId: string | null
  changedPathCount: number
  findingCount: number
  definitionRevision: number | null
  definitionDigest: string | null
  resolvedModelId: string | null
  summary: string | null
  error: string | null
}

export type ToolInputRecord = Record<string, unknown>

type ToolFileChangePayload = {
  fileChanges: CodevalancheWorkspaceAssistantFileChange[]
  updatedAt: string
  mutationReceipt?: CodevalancheWorkspaceMutationReceipt | null
}

export type CodevalancheAgentToolPayloads = {
  list_files: {
    fileCount: number
    files: Array<{
      path: string
      lineCount: number
      sizeBytes: number
      preview: string | null
    }>
  }
  read_file: {
    path: string
    content: string
    lineCount: number
    sizeBytes: number
  }
  write_file: ToolFileChangePayload
  edit_file: ToolFileChangePayload
  apply_operations: {
    ok: boolean
    operationRunId: string
    summary: string
    changedPaths: string[]
    operationResults: OperationResult[]
    inverseOperations: CodevalancheOperationInverse[]
    fileChanges: CodevalancheWorkspaceAssistantFileChange[]
    createdAt: string
    mutationReceipt?: CodevalancheWorkspaceMutationReceipt | null
  }
  run_checks: Awaited<ReturnType<typeof runCodevalancheWorkspaceChecks>>
  run_command: {
    command: string
    cwd: string
    backend: "local"
    sandboxId: null
    exitCode: number | null
    stdoutTail: string
    stderrTail: string
    durationMs: number
    reason: string
  }
  run_preview: RetiredPreviewToolPayload
  get_preview: RetiredPreviewToolPayload
  browser_observe: RetiredPreviewToolPayload
  browser_screenshot: RetiredPreviewToolPayload
  browser_click: RetiredPreviewToolPayload
  browser_hover: RetiredPreviewToolPayload
  browser_scroll: RetiredPreviewToolPayload
  browser_drag: RetiredPreviewToolPayload
  browser_type: RetiredPreviewToolPayload
  browser_press: RetiredPreviewToolPayload
  browser_navigate: RetiredPreviewToolPayload
  browser_history: RetiredPreviewToolPayload
  search_codebase: {
    query: string
    results: Awaited<ReturnType<typeof searchCodevalancheWorkspaceCodebase>>["results"]
  }
  codevalanche_get_active_goal: {
    source: "codevalanche.workspace.conversation-goal.v1"
    conversationId: string
    activeGoal: {
      id: string
      objective: string
      status: "active"
      controlState: "running" | "paused" | "stopped"
      createdAt: string
      updatedAt: string
      runId: string | null
      relatedRunIds: string[]
      relatedRunIdTotal: number
      relatedRunIdsTruncated: boolean
      latestProgressSummary: string | null
      evidenceRefs: string[]
      evidenceRefTotal: number
      evidenceRefsTruncated: boolean
    } | null
  }
  codevalanche_context: {
    source: "codevalanche.native-mcp-harness.v1"
    workspaceId: string
    conversationId: string
    runId: string
    retryOfRunId: string | null
    modelId: string
  }
  codevalanche_capabilities: {
    source: "codevalanche.native-mcp-harness.v1"
    childInheritance: {
      provider: "exact_parent"
      model: "exact_parent"
      reasoningEffort: "exact_parent"
      access: "exact_parent_full"
      overridesAllowed: false
    }
    communication: {
      delivery: "durable_passive"
      liveSteering: false
      inboxPullRequired: true
    }
    limits: {
      maxChildrenPerOperation: 8
      maxPlanPromptChars: 200000
      maxWaitMs: 45000
      maxConversationMessagesPerPage: 20
      maxReturnedMessageChars: 50000
    }
  }
  codevalanche_list_conversations: {
    conversations: CodevalancheWorkspaceConversationSummary[]
    conversationPage: {
      total: null
      returned: number
      truncated: null
      retentionLimit: number
      historicalCompleteness: "unknown"
    }
    peerRegistry: {
      coverage: "codevalanche_known_runs_partial"
      attribution: "workspace_observed_not_exclusive"
      concurrentMutationPossible: "unknown"
      runs: CodevalancheWorkspacePeerRun[]
      page: { total: number; returned: number; truncated: boolean }
    }
  }
  codevalanche_read_conversation: {
    conversation: CodevalancheWorkspaceConversationSummary
    messages: Array<HarnessConversationMessageSelection & {
      id: string
      role: "user" | "assistant"
      title: string
      body: string
      bodyTruncated: boolean
      createdAt: string
      runId: string | null
      runStatus: "completed" | "completed_with_warnings" | "failed" | "cancelled" | null
    }>
    finalAssistant: (HarnessConversationMessageSelection & {
      id: string
      role: "assistant"
      title: string
      body: string
      bodyTruncated: boolean
      createdAt: string
      runId: string | null
      runStatus: "completed" | "completed_with_warnings" | "failed" | "cancelled" | null
    }) | null
    page: {
      total: number
      returned: number
      hasMore: boolean
      nextCursor: string | null
    }
  }
  codevalanche_read_inbox: {
    conversationId: string
    messages: AgentConversationCoordinationEntry[]
    page: {
      total: number
      returned: number
      truncated: null
      retentionLimit: number
      historicalCompleteness: "unknown"
    }
  }
  codevalanche_send_message: {
    message: AgentConversationCoordinationEntry
    delivery: {
      kind: "durable_passive"
      liveSteering: false
    }
  }
  codevalanche_create_conversation: {
    conversation: CodevalancheWorkspaceConversationSummary
    initialMessage: AgentConversationCoordinationEntry | null
    activeTurn: {
      runId: string
      status: "running" | "finished"
      toolCallId: string
    } | null
  }
  codevalanche_create_conversations: {
    operation: AgentConversationHarnessOperation
  }
  codevalanche_wait_for_conversations: {
    waitStatus: "pending" | "terminal"
    operation: AgentConversationHarnessOperation
  }
  codevalanche_interrupt_conversation: {
    operation: AgentConversationHarnessOperation
    child: AgentConversationHarnessOperation["children"][number]
  }
  codevalanche_diagnose_run: {
    operation: AgentConversationHarnessOperation
    observedChildren: Array<{
      childId: string
      conversationId: string | null
      runId: string | null
      storedStatus: AgentConversationHarnessOperation["children"][number]["status"]
      observedStatus: "not_started" | "running" | "finished" | "failed" | "cancelled" | "unavailable"
      error: string | null
    }>
  }
  codevalanche_list_automations: {
    source: "codevalanche.native-mcp-harness.automations.v1"
    automations: CodevalancheAgentAutomationProjection[]
    page: { total: number; returned: number; truncated: boolean }
  }
  codevalanche_read_automation: {
    source: "codevalanche.native-mcp-harness.automations.v1"
    automation: CodevalancheAgentAutomationProjection & { instructions: string }
    recentRuns: CodevalancheAgentAutomationRunProjection[]
  }
  codevalanche_list_automation_runs: {
    source: "codevalanche.native-mcp-harness.automations.v1"
    automationId: string | null
    runs: CodevalancheAgentAutomationRunProjection[]
    page: { total: number; returned: number; truncated: boolean }
  }
  codevalanche_set_automation_enabled: {
    source: "codevalanche.native-mcp-harness.automations.v1"
    automation: CodevalancheAgentAutomationProjection
    previousEnabled: boolean
  }
}
