"use client"
import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

export function CodevalancheStudioSidebarSearchEmptyState(input: {
  query: string
  loading: boolean
  incomplete: boolean
  complete: boolean
  inProject?: boolean
  onRetry: () => void
  onClear: () => void
}) {
  if (input.incomplete) return <ErrorState message={studioT("studio.search.incomplete")} retryLabel={studioT("studio.core.retry")} onRetry={input.onRetry} />
  if (input.loading || !input.complete) return <LoadingState label={studioT(input.query.trim() ? "studio.core.searchingChats" : "studio.core.loading")} />
  return <EmptyState message={studioT(input.query.trim() ? input.inProject ? "studio.boards.noConversations" : "studio.core.noMatchingChatsAcrossAnyProject" : "studio.core.noRecentChats")} actionLabel={studioT("studio.core.close")} onAction={input.onClear} />
}
