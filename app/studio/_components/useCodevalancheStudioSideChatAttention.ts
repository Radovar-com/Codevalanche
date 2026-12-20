"use client"

import { useEffect, useMemo, type Dispatch, type SetStateAction } from "react"

import { buildStudioChatConversationKey } from "./containers/studioConversationChatState.ts"
import {
  clearReadStudioConversationTransientState,
  type StudioConversationTransientState,
} from "./containers/studioConversationProjectionState.ts"

export type CodevalancheStudioSideChatAttention = {
  /** Side chats that answered while they were not on screen. */
  readonly unread: ReadonlySet<string>
  /** A side chat is still working (its content stays mounted while its pane is closed). */
  readonly running: boolean
}

/**
 * What the side chats ask of the person (owner, 14 Oct 2026: the Side chat
 * button carries a dot when a side chat has an unread reply). Read from the
 * same run states the conversation list shows; `visibleTab` is the side chat
 * on screen, which is read by being seen.
 */
export function resolveCodevalancheStudioSideChatAttention(input: {
  workspaceId: string | null
  tabs: readonly string[]
  visibleTab: string | null
  states: Readonly<Record<string, StudioConversationTransientState>>
}): CodevalancheStudioSideChatAttention {
  const unread = new Set<string>()
  let running = false
  if (!input.workspaceId) return { unread, running }
  for (const conversationId of input.tabs) {
    const state = input.states[buildStudioChatConversationKey(input.workspaceId, conversationId)]
    if (state === "running" || state === "awaiting_approval") running = true
    if (state === "completed" && conversationId !== input.visibleTab) unread.add(conversationId)
  }
  return { unread, running }
}

export function useCodevalancheStudioSideChatAttention(input: {
  workspaceId: string | null
  tabs: readonly string[]
  visibleTab: string | null
  states: Readonly<Record<string, StudioConversationTransientState>>
  setStates: Dispatch<SetStateAction<Record<string, StudioConversationTransientState>>>
}): CodevalancheStudioSideChatAttention {
  const { workspaceId, tabs, visibleTab, states, setStates } = input
  const attention = useMemo(
    () => resolveCodevalancheStudioSideChatAttention({ workspaceId, tabs, visibleTab, states }),
    [workspaceId, tabs, visibleTab, states],
  )
  const visibleKey = workspaceId && visibleTab ? buildStudioChatConversationKey(workspaceId, visibleTab) : null
  const visibleCompleted = visibleKey !== null && states[visibleKey] === "completed"
  useEffect(() => {
    if (!visibleKey || !visibleCompleted) return
    setStates((current) => clearReadStudioConversationTransientState(current, visibleKey))
  }, [setStates, visibleCompleted, visibleKey])
  return attention
}
