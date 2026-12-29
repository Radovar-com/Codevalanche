import type { ConversationSliceRow } from "../../generated/contracts/workspace-routes/conversation-rows.ts"
import type { CodevalancheWorkspaceAgentLoopRun, CodevalancheWorkspaceConversationReport } from "./workspaceSchemas.ts"

export type CodevalancheWorkspaceConversationSlicePayload =
  ConversationSliceRow<CodevalancheWorkspaceConversationReport, CodevalancheWorkspaceAgentLoopRun>

/** The revision this page was cut from. */
type CodevalancheWorkspaceConversationSliceRevision = string

export type { CodevalancheWorkspaceConversationSliceRevision }
