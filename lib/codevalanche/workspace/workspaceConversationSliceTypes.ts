import type { CodevalancheWorkspaceAgentLoopRun, CodevalancheWorkspaceConversationReport } from "./workspaceSchemas.ts"

export type CodevalancheWorkspaceConversationSlicePayload = {
  selectedConversationId: string
  selectedConversationArchived: boolean
  conversationReport: CodevalancheWorkspaceConversationReport
  agentLoopHistory: CodevalancheWorkspaceAgentLoopRun[]
  startProvenance: null
}

/** The revision this page was cut from. */
type CodevalancheWorkspaceConversationSliceRevision = string

export type { CodevalancheWorkspaceConversationSliceRevision }
