import type { CodevalancheWorkspaceConversationSummary } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

export const CONVERSATION_LIST_REVISION_HEADER = "x-codevalanche-conversation-list-revision"
export const CONVERSATION_LIST_STORAGE_STAMP_HEADER = "x-codevalanche-conversation-list-storage-stamp"
export function parseConversationListRevision(headers: Headers, key = CONVERSATION_LIST_REVISION_HEADER): string | undefined {
  const revision = headers.get(key)
  return revision && /^[a-f0-9]{64}$/u.test(revision) ? revision : undefined
}

export type StudioConversationList = {
  workspaceId: string
  revision: string
  conversations: CodevalancheWorkspaceConversationSummary[]
}

export type VisibleReadConfirmation = {
  revision: string
  storageStamp: string
  conversation: CodevalancheWorkspaceConversationSummary
}

export type PrepareVisibleRead = (workspaceId: string, conversationId: string) => {
  revision?: string
  refresh(confirmation: VisibleReadConfirmation | undefined): void
}
