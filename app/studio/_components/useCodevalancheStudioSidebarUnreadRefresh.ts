"use client"

import { useEffect, useRef } from "react"

import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { useCodevalancheUnreadConversationItems } from "./CodevalancheAppIconBadge"
import { planCodevalancheStudioSidebarUnreadRefresh } from "./codevalancheStudioSidebarProjectUnread.ts"

/**
 * Keeps each project's list honest about unread replies (owner report 4).
 *
 * Reads the app-wide unread answer the icon badge already polls -- no request
 * or timer of its own -- and, when that answer names an activity a loaded
 * project list has not seen, re-reads that project once. Runs only when the
 * unread SET changes (the badge republishes nothing else).
 */
export function useCodevalancheStudioSidebarUnreadRefresh(input: {
  enabled: boolean
  conversationsByWorkspace: Readonly<Record<string, CodevalancheWorkspaceConversationSummary[] | undefined>>
  loadWorkspaceConversations: (ids: readonly string[], options?: { force?: boolean }) => void
}) {
  const items = useCodevalancheUnreadConversationItems()
  const requestedRef = useRef<ReadonlySet<string>>(new Set())
  const latestRef = useRef(input)
  latestRef.current = input
  const enabled = input.enabled
  useEffect(() => {
    if (!enabled || !items) return
    const plan = planCodevalancheStudioSidebarUnreadRefresh({
      items,
      conversationsByWorkspace: latestRef.current.conversationsByWorkspace,
      requested: requestedRef.current,
    })
    requestedRef.current = plan.requested
    if (plan.workspaceIds.length > 0) latestRef.current.loadWorkspaceConversations(plan.workspaceIds, { force: true })
  }, [enabled, items])
}
