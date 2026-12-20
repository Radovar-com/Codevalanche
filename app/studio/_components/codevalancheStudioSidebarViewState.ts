/** Reload continuity for the sidebar viewport. Route selection remains owned by the URL. */
export type SidebarViewState = {
  version: 1
  scrollTop: number
  rovingConversationId: string | null
  selectedConversationId: string
  expandedConversationProjectIds: Record<string, true>
  allProjectsVisible: boolean
  isArchivedOpen: boolean
}

export function parseSidebarViewState(raw: string | null): SidebarViewState | null {
  if (!raw || raw.length > 100_000) return null
  try {
    const value = JSON.parse(raw)
    if (!value || value.version !== 1 || !Number.isFinite(value.scrollTop)
      || value.scrollTop < 0 || value.scrollTop > 10_000_000) return null
    const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200
    const expanded = value.expandedConversationProjectIds
    return {
      version: 1, scrollTop: value.scrollTop,
      rovingConversationId: id(value.rovingConversationId) ? value.rovingConversationId : null,
      selectedConversationId: id(value.selectedConversationId) ? value.selectedConversationId : "",
      expandedConversationProjectIds: expanded && typeof expanded === "object" && !Array.isArray(expanded)
        ? Object.fromEntries(Object.entries(expanded).filter(([key, value]) => id(key) && value === true).slice(0, 200)) as Record<string, true>
        : {},
      allProjectsVisible: value.allProjectsVisible === true,
      isArchivedOpen: value.isArchivedOpen === true,
    }
  } catch { return null }
}
