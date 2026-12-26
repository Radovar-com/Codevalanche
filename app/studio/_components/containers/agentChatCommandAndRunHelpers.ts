import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { truncateCodevalancheText } from "../../../../lib/codevalanche/text/codevalancheTextBoundary.ts"
import type { StudioChatPromptDraft } from "@/app/studio/_state/studioReducer"
import type { StudioActiveRunKind } from "./useStudioRunController"
import { isCodevalancheDesktopAgentRunLiveStatus } from "./codevalancheDesktopAgentRunStorage.ts"
import type { CodevalancheAgentExternalRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"

export function resolveStudioSubmittedDraftActiveRunKind(
  routeKind: "desktop-protocol" | "blocked",
  mode: StudioChatPromptDraft["mode"],
  input: CodevalancheAgentExternalRunSelection,
): StudioActiveRunKind {
  void routeKind
  void mode
  void input
  return "exclusive"
}

export function formatStudioActiveRunConflictMessage(_kind: StudioActiveRunKind): string {
  return studioT("studio.queue.conversationBusy")
}

export function buildGoalConversationTitle(objective: string) {
  const cleaned = objective
    .replace(/\s+/g, " ")
    .replace(/^[-*#>\s]+/, "")
    .trim()
  if (!cleaned) return "Goal"
  const words = cleaned.split(/\s+/).slice(0, 8).join(" ")
  const title = words.length > 70 ? `${truncateCodevalancheText(words, 67).trim()}...` : words
  return `Goal: ${title}`.slice(0, 120)
}

/**
 * Audit CT-10 (26 Sep 2026): the Studio's one live rule. The goal's own list
 * left out `waiting_user_input` and `cancel_requested`, so Pause or Stop on a
 * goal whose run waited on a question said "Goal paused" and left it parked.
 */
export function canRequestGoalRunCancel(status: string | null | undefined) {
  return isCodevalancheDesktopAgentRunLiveStatus(status)
}
