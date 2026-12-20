import type { CodevalancheWorkspaceConversationSummary } from "./workspaceConversationTypes.ts"

export function sortWorkspaceConversations(conversations: CodevalancheWorkspaceConversationSummary[]) {
  return conversations.slice().sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
    return right.updatedAt.localeCompare(left.updatedAt)
  })
}
