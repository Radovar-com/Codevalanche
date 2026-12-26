import type { CodevalancheAgentEvent } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import type { CodevalancheAgentStudioSendResult } from "../../../../lib/agent/codevalancheAgentStudioClient.ts"
import type { CodevalancheSubscriptionQuotaCheckpointProjection } from "../../../../lib/ai/subscriptionQuota.ts"
import type { CodevalancheAgentRunStreamHeartbeat } from "../../../../lib/agent/codevalancheAgentRunStreamHeartbeat.ts"
import type { CodevalancheProjectsActionChange } from "../../../../lib/projects/codevalancheProjectsActionChanges.ts"
import type { WorkspacePromptQueueRunBinding } from "../../../../lib/codevalanche/workspace/workspacePromptQueueRunBinding.ts"
import type { StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import type { AgentChatDesktopProtocolRunSelection } from "./agentChatDesktopProtocolRunSelection.ts"

/** What the lifecycle sends to start a run, and what the start answers. */
export type AgentChatDesktopProtocolRunResult = {
  runId?: string | null
  projection: CodevalancheAgentStudioProjection
  ok: boolean
  error?: string | null
  /** n10-NATIV T6: a start refused as busy names the run holding the conversation. */
  holdingRunId?: string
  retryAdmittedSend?: { runId: string }
  finalText?: string
  restoreSend?: CodevalancheAgentStudioSendResult["restoreSend"]
  sendLedger?: CodevalancheAgentStudioSendResult["sendLedger"]
  sendStream?: true
  assistantBodySha256?: string
  runHistoryItem?: CodevalancheAgentStudioSendResult["runHistoryItem"]
  quotaCheckpoint?: CodevalancheSubscriptionQuotaCheckpointProjection | null
  /** Lot G — G1 (TR-03): the connection to the run was lost; nothing is known about the run. */
  transportLost?: boolean
}

export type AgentChatDesktopProtocolRunStartInput = AgentChatDesktopProtocolRunSelection & {
  workspaceRoot: string
  workspaceId?: string | null
  admissionKey: string
  incidentId: string
  prompt: string
  displayPrompt?: string | null
  /** A hands-free turn: the harness also receives the hidden voice instruction. */
  voiceTurn?: boolean
  promptCreatedAt?: string | null
  promptWorkspaceRevision?: string | null
  conversationId: string
  goal?: import("../../../../lib/agent/codevalancheAgentWireTypes.ts").CodevalancheAgentRunStartedPayload["goal"] | null
  reasoningEffort: StudioChatPromptDraft["reasoningEffort"]
  mode: StudioChatPromptDraft["mode"]
  queuePayloadVersion?: 2
  nativePermission?: StudioChatPromptDraft["nativePermission"]
  nativeParameter?: StudioChatPromptDraft["nativeParameter"]
  executionContext?: StudioChatPromptDraft["executionContext"]
  attachmentBatchId?: string | null
  attachmentIds?: string[] | null
  fetchImpl: typeof fetch
  signal: AbortSignal
  /** Lets the stream go once the message is confirmed; the run is then followed. */
  park?: AbortSignal
  onEvent: (event: CodevalancheAgentEvent, skipApprovalWaitingLabel?: true) => void
  /** Liveness frames from the run stream; carry the run's server-derived age. */
  onHeartbeat?: (heartbeat: CodevalancheAgentRunStreamHeartbeat) => void
  /** Highest event seq the stream delivered, kept as the reattachment cursor. */
  onEventCursor?: (seq: number) => void
  onRunStarted?: (runId: string) => void | Promise<void>
  onProjection?: (projection: CodevalancheAgentStudioProjection) => void
  onProjectsAction?: (change: CodevalancheProjectsActionChange) => void
  onContextOccupancy?: (occupancy: CodevalancheAgentStudioProjection["contextOccupancy"]) => void
  queueClaim?: WorkspacePromptQueueRunBinding | null
  /** A Stop pressed before the engine named the run is waiting to be delivered (from `startGuards`). */
  hasPendingAuthorizedStop?: () => boolean
}
