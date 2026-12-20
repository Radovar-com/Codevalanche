"use client"
import { useEffect, useRef, useState } from "react"
import { CODEVALANCHE_PROJECT_WORKER_OPEN_EVENT, discardCodevalancheProjectWorkerOpen, takeCodevalancheProjectWorkerOpen, type CodevalancheProjectWorkerOpenRequest } from "./codevalancheStudioProjectWorkerOpenRequest.ts"
import type { CodevalancheStudioPanesController } from "./useCodevalancheStudioPanes"
export function useCodevalancheStudioProjectWorker(input: {
  tenantId: string; userId: string; workspaceId: string; coordinatorConversationId: string | null; conversationId: string
  panes: CodevalancheStudioPanesController
}): { target: CodevalancheProjectWorkerOpenRequest | null; active: boolean } {
  const scope = JSON.stringify([input.tenantId, input.userId, input.workspaceId, input.coordinatorConversationId])
  const [shown, setShown] = useState<{ scope: string; target: CodevalancheProjectWorkerOpenRequest | null }>({ scope, target: null })
  if (shown.scope !== scope) setShown({ scope, target: null })
  const target = shown.scope === scope && input.conversationId === input.coordinatorConversationId ? shown.target : null
  const latest = useRef(input); latest.current = input
  const entered = useRef({ scope, input })
  const opened = useRef<CodevalancheProjectWorkerOpenRequest | null>(null)
  useEffect(() => {
    if (entered.current.scope !== scope) {
      discardCodevalancheProjectWorkerOpen(entered.current.input)
      entered.current = { scope, input: latest.current }
    }
    const honour = () => {
      const current = latest.current
      if (!current.coordinatorConversationId) return
      const request = takeCodevalancheProjectWorkerOpen({ ...current, coordinatorConversationId: current.coordinatorConversationId })
      if (request) setShown({ scope: JSON.stringify([current.tenantId, current.userId, current.workspaceId, current.coordinatorConversationId]), target: request })
    }
    honour()
    window.addEventListener(CODEVALANCHE_PROJECT_WORKER_OPEN_EVENT, honour)
    return () => window.removeEventListener(CODEVALANCHE_PROJECT_WORKER_OPEN_EVENT, honour)
  }, [scope, input.conversationId])
  // SOL-24n 0025 (Sol's manual 1.1.75 verdict, Delete chat 2/2): a chat open in this pane lives beside the
  // Coordinator, not in the route, so deleting it left the pane, its title and its words on screen. The pane
  // closes with the chat it shows.
  const shownConversationId = target?.conversationId ?? null
  useEffect(() => {
    if (!shownConversationId) return
    const gone = (event: Event) => {
      const changed = (event as CustomEvent<{ conversation?: { id?: unknown; deletedAt?: unknown; archived?: unknown } }>).detail?.conversation
      if (changed?.id !== shownConversationId || !(changed.deletedAt || changed.archived === true)) return
      setShown(current => current.target?.conversationId === shownConversationId ? { ...current, target: null } : current)
    }
    window.addEventListener("codevalanche-conversations-changed", gone)
    return () => window.removeEventListener("codevalanche-conversations-changed", gone)
  }, [shownConversationId])
  const { open, close, restore, setActiveTab, setRegionRatio } = input.panes
  const paneOpen = input.panes.openKinds.includes("worker")
  useEffect(() => {
    if (target && opened.current !== target) {
      opened.current = target
      restore()
      setActiveTab("worker", target.conversationId)
      open("worker")
      setRegionRatio(0.62)
    } else if (!target && paneOpen) {
      void close("worker")
    }
  }, [target, paneOpen, open, close, restore, setActiveTab, setRegionRatio])
  return { target, active: !!target && paneOpen }
}
