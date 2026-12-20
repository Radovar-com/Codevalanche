"use client"

import { useEffect, useState } from "react"

/**
 * Execuție 36 (Neon Coordonator 10, T11, B1): two agents of one project, each in
 * its own Git copy, can be open at once, one in the main pane and one in the
 * task pane beside it. The window has one Files / Changes / Git surface, and it
 * follows the copy of ONE conversation (`setCodevalancheStudioAgentCopyScope`).
 *
 * That conversation is the agent pane the owner is in: the main pane's, or the
 * task pane's once it is opened, clicked or focused. Clicking back in the main
 * pane, closing the task pane or opening another conversation gives it back to
 * the main pane. A pane that is neither (Files itself, a terminal) changes nothing.
 */
export function codevalancheStudioAgentPaneCopyConversation(input: {
  mainConversationId: string
  /** The task pane's conversation while that pane is open; null otherwise. */
  workerConversationId: string | null
  /** The agent pane last opened, clicked or focused. */
  active: string | null
}): string {
  return input.workerConversationId && input.active === input.workerConversationId ? input.workerConversationId : input.mainConversationId
}

/**
 * The latest review (Files' compare and the run it belongs to) as one agent pane
 * may show it: only in the pane whose conversation the Files read followed, only
 * once that read is the current one, and never when the review is a run of
 * another conversation. Anything else is null: the pane keeps its own turns'
 * changed files and diffs, and never shows another agent's.
 */
export function codevalancheStudioPaneLatestReview<Compare>(input: {
  paneConversationId: string
  copyConversationId: string
  /** The Files read for the current copy has not answered yet (its details are the previous copy's). */
  loading: boolean
  compare: Compare | null
  runId: string | null
  history: readonly { id: string }[]
}): { compare: Compare | null; runId: string | null } {
  if (!input.compare || input.loading || input.paneConversationId !== input.copyConversationId) return { compare: null, runId: null }
  if (input.runId && !input.history.some(run => run.id === input.runId)) return { compare: null, runId: null }
  return { compare: input.compare, runId: input.runId }
}

const AGENT_PANE = "section[data-codevalanche-chat-conversation]"

/**
 * The agent pane the owner is in, among the main conversation and the open task
 * pane: the conversation of the chat section a pointer went down in or focus
 * moved into. Opening a task pane makes it the active one.
 */
export function useCodevalancheStudioAgentPaneCopyConversation(input: {
  workspaceId: string
  mainConversationId: string
  workerConversationId: string | null
}): string {
  const { workspaceId, mainConversationId, workerConversationId } = input
  const [active, setActive] = useState<string | null>(workerConversationId)
  // A task pane opened (or another task in it) becomes the active pane; another main conversation takes it back.
  const mainKey = JSON.stringify([workspaceId, mainConversationId])
  const [seen, setSeen] = useState({ mainKey, workerConversationId })
  if (seen.mainKey !== mainKey || seen.workerConversationId !== workerConversationId) {
    setSeen({ mainKey, workerConversationId })
    setActive(seen.workerConversationId !== workerConversationId ? workerConversationId : null)
  }
  useEffect(() => {
    if (!workerConversationId) return
    const follow = (event: Event) => {
      const section = event.target instanceof Element ? event.target.closest(AGENT_PANE) : null
      if (!section || section.getAttribute("data-codevalanche-chat-workspace") !== workspaceId) return
      const conversationId = section.getAttribute("data-codevalanche-chat-conversation")
      if (conversationId === workerConversationId) setActive(workerConversationId)
      else if (conversationId === mainConversationId) setActive(null)
    }
    document.addEventListener("pointerdown", follow, true)
    document.addEventListener("focusin", follow, true)
    return () => {
      document.removeEventListener("pointerdown", follow, true)
      document.removeEventListener("focusin", follow, true)
    }
  }, [workspaceId, mainConversationId, workerConversationId])
  return codevalancheStudioAgentPaneCopyConversation({ mainConversationId, workerConversationId, active })
}
