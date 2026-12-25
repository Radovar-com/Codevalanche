"use client"

import { useEffect, useRef } from "react"

import { subscribeCodevalancheRunningWorkAnswers } from "./useCodevalancheRunningWork"

/**
 * An automation opens its conversation by itself, so nothing in this window
 * asks for the list again. When the running-work answer the sidebar already
 * follows gains or loses an automation's run, that project's list is read once:
 * the row shows while the run works or waits, and carries its answer after.
 */
export function useCodevalancheStudioSidebarAutomationRefresh(input: {
  enabled: boolean
  loadWorkspaceConversations: (ids: readonly string[], options?: { force?: boolean }) => void
}) {
  const loadRef = useRef(input.loadWorkspaceConversations)
  loadRef.current = input.loadWorkspaceConversations
  const { enabled } = input
  useEffect(() => {
    if (!enabled) return
    let known: ReadonlyMap<string, string> | null = null
    return subscribeCodevalancheRunningWorkAnswers((items) => {
      const live = new Map<string, string>()
      for (const item of items) {
        if (item.liveness === "live" && item.workspaceId && item.runId?.startsWith("run_automation_")) live.set(item.runId, item.workspaceId)
      }
      const previous = known
      known = live
      if (!previous) return
      const changed = new Set<string>()
      for (const [runId, workspaceId] of live) if (!previous.has(runId)) changed.add(workspaceId)
      for (const [runId, workspaceId] of previous) if (!live.has(runId)) changed.add(workspaceId)
      if (changed.size > 0) loadRef.current([...changed], { force: true })
    })
  }, [enabled])
}
