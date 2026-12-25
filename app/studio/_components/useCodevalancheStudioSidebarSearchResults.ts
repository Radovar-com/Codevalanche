"use client"

import { useDeferredValue, useMemo } from "react"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { useListWindow } from "@/hooks/useListWindow"
import { useCodevalancheStudioSidebarSearch } from "./useCodevalancheStudioSidebarSearch"
import { buildSidebarConversationSearchResults } from "./codevalancheStudioSidebarSearchModel"
import { hideCodevalancheStudioUnusedSideChatConversation, readCodevalancheStudioSideChatConversationIds } from "./codevalancheStudioSideChatVisibility"

// Result rows include variable-height snippets and workspace headers.
const SIDEBAR_SEARCH_RESULT_ESTIMATED_ROW_HEIGHT_PX = 56
const SIDEBAR_SEARCH_RESULT_GAP_PX = 2
const SIDEBAR_SEARCH_RESULTS_VIEWPORT_HEIGHT_PX = 520


const CLOSED_MATCHING_INPUT: Parameters<typeof buildSidebarConversationSearchResults>[0] = {
  workspaceConversations: [], query: "", bodySearchHitsByWorkspaceId: {},
}

/** The input stays urgent; result matching and rendering may trail a keystroke. */
export function useCodevalancheStudioSidebarSearchResults({ workspaces, selectedWorkspaceId, conversations, searchOpen, searchQuery }: {
  workspaces: CodevalancheWorkspaceSummary[]
  selectedWorkspaceId: string
  conversations: CodevalancheWorkspaceConversationSummary[]
  searchOpen: boolean
  searchQuery: string
}) {

  const { retrySearch, bodySearchHits, isBodySearchLoading, crossWorkspaceConversations, isSearchLoading, searchLoadError, isSearchCoverageComplete, isSearchIncomplete, isSearchLimited, unauthorizedWorkspaceIds } = useCodevalancheStudioSidebarSearch(workspaces.map(workspace => workspace.id), selectedWorkspaceId, searchOpen, searchQuery)
  const allSearchConversations = useMemo(() => {
    const result: typeof CLOSED_MATCHING_INPUT.workspaceConversations = []
    for (const workspace of workspaces) {
      if (unauthorizedWorkspaceIds.includes(workspace.id)) continue
      if (workspace.id === selectedWorkspaceId) {
        result.push({ workspace, conversations })
      } else {
        const otherConversations = crossWorkspaceConversations[workspace.id]
        if (otherConversations) {
          // Unused side chats stay out of search until their first message.
          result.push({ workspace, conversations: hideCodevalancheStudioUnusedSideChatConversation(otherConversations, readCodevalancheStudioSideChatConversationIds(workspace.id)) })
        }
      }
    }
    return result
  }, [workspaces, selectedWorkspaceId, conversations, crossWorkspaceConversations, unauthorizedWorkspaceIds])
  const matchingInput = useMemo(() => !searchOpen ? CLOSED_MATCHING_INPUT : ({
    workspaceConversations: allSearchConversations,
    query: searchQuery,
    bodySearchHitsByWorkspaceId: bodySearchHits,
  }), [searchOpen, allSearchConversations, searchQuery, bodySearchHits])
  const deferredInput = useDeferredValue(matchingInput)
  const conversationSearchResults = useMemo(
    () => searchOpen ? buildSidebarConversationSearchResults(deferredInput) : [],
    [deferredInput, searchOpen],
  )
  // Measure mounted result rows; snippets and headers do not have a uniform height.
  const searchResultsWindow = useListWindow({
    items: conversationSearchResults,
    getKey: (result) =>
      `${result.workspace.id}-${result.conversation.id}-${result.matchedEntryId || "recent"}`,
    mode: "measured",
    rowHeightPx: SIDEBAR_SEARCH_RESULT_ESTIMATED_ROW_HEIGHT_PX,
    gapPx: SIDEBAR_SEARCH_RESULT_GAP_PX,
    initialViewportHeightPx: SIDEBAR_SEARCH_RESULTS_VIEWPORT_HEIGHT_PX,
  })

  return { retrySearch, searchResultsQuery: deferredInput.query, conversationSearchResults, searchResultsWindow, isSearchLoading, isBodySearchLoading,
    searchLoadError, isSearchCoverageComplete: isSearchCoverageComplete && matchingInput === deferredInput,
    isSearchIncomplete, isSearchLimited, isSearchPending: matchingInput !== deferredInput }
}
