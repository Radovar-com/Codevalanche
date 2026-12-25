import { useSyncExternalStore } from "react"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import { useCodevalancheVoiceModeShowsChat } from "./codevalancheVoiceModeLive.ts"
import { readAgentChatLostFollowUps, subscribeAgentChatLostFollowUps } from "./containers/agentChatLostFollowUps"

type Shown = Pick<CodevalancheStudioChatPanelProps, "selectedWorkspace" | "conversationId">

/** Whether a message that did not get through stands in the conversation on screen. */
export function useCodevalancheStudioShowsLostMessage(input: Shown): boolean {
  return useSyncExternalStore(subscribeAgentChatLostFollowUps,
    () => readAgentChatLostFollowUps(input.selectedWorkspace?.id, input.conversationId).length > 0, () => false)
}

/**
 * What New task shows (layout only). Hands-free, the chat shows instead of the start page; a message
 * that could not start takes the start page's place, above the box.
 */
export function useCodevalancheStudioNewTaskScreen(input: Shown, isDraftConversation: boolean, voiceOwnerId: string | null) {
  const isNewConversationDraft = !useCodevalancheVoiceModeShowsChat(voiceOwnerId) && isDraftConversation
  return { isNewConversationDraft, showsStartPage: !useCodevalancheStudioShowsLostMessage(input) && isNewConversationDraft }
}
