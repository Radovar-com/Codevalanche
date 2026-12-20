import {
  buildCrossWorkspaceSearchResults,
  mergeConversationSearchResults,
  normalizeSearchNeedle,
  type CodevalancheConversationSearchResult,
  type CodevalancheWorkspaceConversationSearchHit,
} from "./codevalancheStudioConversationData"

type WorkspaceConversations = Parameters<typeof buildCrossWorkspaceSearchResults>[0]["workspaceConversations"]

/**
 * The sidebar's cross-project search, as one pure composition:
 *
 *   1. Title/workspace-name matches (plus the no-query "recent chats" list)
 *      come from the client-side summaries via buildCrossWorkspaceSearchResults.
 *      The historical report map is gone — bodies are never searched client-side
 *      anymore, so the reports argument is permanently empty.
 *   2. Message-body matches come from the SERVER search
 *      (fetchWorkspaceConversationBodySearch), which covers every conversation
 *      in every workspace instead of the first 80 fetched reports.
 *   3. mergeConversationSearchResults folds the two together: title hits win,
 *      body hits add each remaining conversation once, unresolvable hits drop.
 *
 * Body hits arrive keyed by workspace id so a workspace whose summaries have
 * not loaded yet simply contributes nothing until they do.
 */
export function buildSidebarConversationSearchResults(input: {
  workspaceConversations: WorkspaceConversations
  bodySearchHitsByWorkspaceId: Readonly<Record<string, readonly CodevalancheWorkspaceConversationSearchHit[]>>
  query: string
}): CodevalancheConversationSearchResult[] {
  const titleResults = buildCrossWorkspaceSearchResults({
    workspaceConversations: normalizeSearchNeedle(input.query) ? input.workspaceConversations : selectSidebarRecentConversations(input.workspaceConversations),
    query: input.query,
    reports: {},
  })
  // No query: the "recent chats" list is already complete and already ordered.
  if (!normalizeSearchNeedle(input.query)) return titleResults
  return mergeConversationSearchResults({
    titleResults,
    bodyHitsByWorkspace: input.workspaceConversations.map(({ workspace, conversations }) => ({
      workspace,
      conversations,
      hits: input.bodySearchHitsByWorkspaceId[workspace.id] || [],
    })),
  })
}


/** Choose summaries before formatting dates: a recent palette presents at most thirty rows. */
export function selectSidebarRecentConversations(input: WorkspaceConversations): WorkspaceConversations {
  const candidates = input.flatMap(({ conversations }, workspaceIndex) => conversations.map((conversation, index) => ({ conversation, workspaceIndex, index })))
  candidates.sort((left, right) => right.conversation.updatedAt.localeCompare(left.conversation.updatedAt))
  const selected = new Set(candidates.slice(0, 30).map(({ workspaceIndex, index }) => `${workspaceIndex}:${index}`))
  return input.map(({ workspace, conversations }, workspaceIndex) => ({ workspace,
    conversations: conversations.filter((_, index) => selected.has(`${workspaceIndex}:${index}`)),
  }))
}
