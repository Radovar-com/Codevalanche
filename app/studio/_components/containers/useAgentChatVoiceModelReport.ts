"use client"

import { useEffect, useRef } from "react"
import type { StudioChatState } from "@/app/studio/_state/studioReducer"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"

/**
 * Reports the conversation's selected model to the voice owner (R2, chat split
 * A). Moved out of AgentChatContainer.tsx unchanged; called exactly where the
 * code stood, so the order of hooks and effects is the same.
 */
export function useAgentChatVoiceModelReport({
  input,
  chat,
  selectedChatModelId,
  isActiveConversationChatStateCurrent,
}: {
  readonly input: Pick<AgentChatContainerProps, "onSelectedVoiceModelChange" | "selectedWorkspace" | "conversationId">
  readonly chat: Pick<StudioChatState, "selectedChatModelId" | "chatModelsReadOnlyPresentation">
  readonly selectedChatModelId: string | null
  readonly isActiveConversationChatStateCurrent: boolean
}): void {
  const voiceSelectionIntent = useRef<string | null>(null)
  useEffect(() => {
    // Not from the previous conversation's chat state on a switch's first render.
    if (!isActiveConversationChatStateCurrent) return
    const intent = JSON.stringify([input.selectedWorkspace.id, input.conversationId, chat.selectedChatModelId])
    const changed = voiceSelectionIntent.current !== null && voiceSelectionIntent.current !== intent
    voiceSelectionIntent.current = intent
    if (chat.chatModelsReadOnlyPresentation && (!changed || !selectedChatModelId || selectedChatModelId !== chat.selectedChatModelId)) return
    input.onSelectedVoiceModelChange?.({ workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId, modelId: selectedChatModelId })
  }, [input.onSelectedVoiceModelChange, input.selectedWorkspace.id, input.conversationId, selectedChatModelId, isActiveConversationChatStateCurrent, chat.chatModelsReadOnlyPresentation, chat.selectedChatModelId])
}
