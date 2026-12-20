import type { CodevalancheConversationCanonicalEvidence } from "./conversationContentProjection.ts"
import { readWorkspaceActivity } from "./workspaceActivity.ts"
import { readWorkspaceAgentLoopHistory } from "./workspaceAgentLoopHistory.ts"
import { readWorkspaceAssistantHistory } from "./workspaceAssistantHistory.ts"
import { readCodevalancheWorkspaceConversationCanonicalEvidence } from "./workspaceConversationContentEpoch.ts"
import {
  listWorkspaceConversationMessages,
  type CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage,
} from "./workspaceConversationMessages.ts"
import { DEFAULT_WORKSPACE_CONVERSATION_ID } from "./workspaceConversations.ts"
import { buildWorkspaceReadinessReport } from "./workspaceReadiness.ts"
import type {
  CodevalancheWorkspaceActivityEntry,
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAssistantTurn,
  CodevalancheWorkspaceManifest,
} from "./workspaceSchemas.ts"

/**
 * WHAT ONE THREAD'S ENTRIES ARE DERIVED FROM.
 *
 * `buildWorkspaceConversationReport` derives a thread's entry spine from these
 * sources and nothing else; this is the read of them, unchanged from when it
 * sat inside the report builder. Holding them as one value is what lets the
 * page route key a spine on the exact version of every one of them
 * (`workspaceConversationEntrySpineMemo.ts`).
 */
export type CodevalancheWorkspaceConversationEntrySpineInput = {
  workspace: CodevalancheWorkspaceManifest
  conversationId: string
  includeReadinessEntry: boolean
}

export type CodevalancheWorkspaceConversationEntrySources = {
  activity: { entries: CodevalancheWorkspaceActivityEntry[] }
  agentLoops: { runs: CodevalancheWorkspaceAgentLoopRun[] }
  assistantHistory: { turns: CodevalancheWorkspaceAssistantTurn[] }
  readiness: Awaited<ReturnType<typeof buildWorkspaceReadinessReport>> | null
  persistedMessages: CodevalancheWorkspaceConversationMessage[]
  canonicalEvidence: CodevalancheConversationCanonicalEvidence
}

export async function readWorkspaceConversationEntrySources(
  input: CodevalancheWorkspaceConversationEntrySpineInput,
): Promise<CodevalancheWorkspaceConversationEntrySources> {
  const { workspace, conversationId } = input
  const isDefaultConversation = conversationId === DEFAULT_WORKSPACE_CONVERSATION_ID
  const [activity, agentLoops, assistantHistory, readiness, persistedMessages] = await Promise.all([
    readWorkspaceActivity({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }),
    readWorkspaceAgentLoopHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    }),
    readWorkspaceAssistantHistory(workspace.id),
    input.includeReadinessEntry && isDefaultConversation ? buildWorkspaceReadinessReport(workspace.id) : Promise.resolve(null),
    listWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId,
    }),
  ])
  return {
    activity,
    agentLoops,
    assistantHistory,
    readiness,
    persistedMessages,
    canonicalEvidence: await readCodevalancheWorkspaceConversationCanonicalEvidence({
      tenantId: workspace.tenantId,
      workspaceId: workspace.id,
      conversationId,
    }),
  }
}
