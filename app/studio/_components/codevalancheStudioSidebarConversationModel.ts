import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheStudioSidebarConversationEntry } from "./codevalancheStudioSidebarOrganizerModel"

/** The loaded list is authoritative, including an explicit empty list. Never mutate either input. */
export function buildSidebarConversationUniverse(input: {
  workspaces: readonly CodevalancheWorkspaceSummary[]
  conversationsByWorkspace: Readonly<Record<string, CodevalancheWorkspaceConversationSummary[]>>
  selectedWorkspaceId: string
  conversations: CodevalancheWorkspaceConversationSummary[]
}): CodevalancheStudioSidebarConversationEntry[] {
  return input.workspaces.flatMap((workspace) => {
    const conversations = input.conversationsByWorkspace[workspace.id]
      ?? (workspace.id === input.selectedWorkspaceId ? input.conversations : [])
    return conversations.map((conversation) => ({ workspace, conversation }))
  })
}
