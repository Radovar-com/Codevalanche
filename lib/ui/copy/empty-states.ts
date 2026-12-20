import type { CodevalancheStudioLocaleKey } from "../../localization/codevalancheStudioLocaleKeys.ts"

/**
 * The empty-state lines, as Studio keys (#194, 13 Oct 2026): they were English
 * sentences here, printed as-is in every language. A surface prints
 * `studioT(uiEmptyStateCopy.noMatches)`, so the line is the reader's.
 */
export const uiEmptyStateCopy = {
  noMatches: "studio.emptyState.noMatches",
  noNotifications: "studio.emptyState.noNotifications",
  noConversationsYet: "studio.sidebar.noConversationsYet",
  noArchivedChats: "studio.emptyState.noArchivedChats",
  noAutomationRunsYet: "studio.emptyState.noAutomationRuns",
} as const satisfies Readonly<Record<string, CodevalancheStudioLocaleKey>>
