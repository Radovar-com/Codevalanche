"use client"
import { useCallback, useEffect, useRef, useState } from "react"
import { CODEVALANCHE_PROJECT_WORKER_OPEN_EVENT, discardCodevalancheProjectWorkerOpen, takeCodevalancheProjectWorkerOpen, type CodevalancheProjectWorkerOpenRequest } from "./codevalancheStudioProjectWorkerOpenRequest.ts"
import type { CodevalancheStudioPanesController } from "./useCodevalancheStudioPanes"
import { fetchWorkspaceConversationList } from "./codevalancheStudioConversationData.ts"
import { readCodevalancheStudioTeamThread, writeCodevalancheStudioTeamThread } from "./codevalancheStudioTeamPlace.ts"

/** The thread that was open in this project's panel, without the request it was opened for: that was one click's. */
function kept({ tenantId, userId, workspaceId, coordinatorConversationId }: Omit<Parameters<typeof useCodevalancheStudioProjectWorker>[0], "conversationId" | "panes">): CodevalancheProjectWorkerOpenRequest | null {
  const thread = coordinatorConversationId ? readCodevalancheStudioTeamThread(workspaceId) : null
  return thread && coordinatorConversationId && thread.conversationId !== coordinatorConversationId ? { tenantId, userId, workspaceId, coordinatorConversationId, ...thread } : null
}

export function useCodevalancheStudioProjectWorker(input: {
  tenantId: string; userId: string; workspaceId: string; coordinatorConversationId: string | null; conversationId: string
  panes: CodevalancheStudioPanesController
}): { target: CodevalancheProjectWorkerOpenRequest | null; active: boolean; gone: string | null; back(): void; openPanel(): void } {
  const scope = JSON.stringify([input.tenantId, input.userId, input.workspaceId, input.coordinatorConversationId])
  const [shown, setShown] = useState<{ scope: string; target: CodevalancheProjectWorkerOpenRequest | null; gone?: string }>(() => ({ scope, target: kept(input) }))
  // A project comes back at the thread that was open in it.
  if (shown.scope !== scope) setShown({ scope, target: kept(input) })
  const target = shown.scope === scope && input.conversationId === input.coordinatorConversationId ? shown.target : null
  const { workspaceId } = input
  const latest = useRef(input); latest.current = input
  const entered = useRef({ scope, input })
  /** The request a click made: only that opens the pane; a thread that comes back shows in the pane as it was left. */
  const asked = useRef<CodevalancheProjectWorkerOpenRequest | null>(null)
  useEffect(() => {
    if (entered.current.scope !== scope) {
      discardCodevalancheProjectWorkerOpen(entered.current.input)
      entered.current = { scope, input: latest.current }
    }
    const honour = () => {
      const current = latest.current
      if (!current.coordinatorConversationId) return
      const request = takeCodevalancheProjectWorkerOpen({ ...current, coordinatorConversationId: current.coordinatorConversationId })
      if (!request) return
      asked.current = request
      setShown({ scope: JSON.stringify([current.tenantId, current.userId, current.workspaceId, current.coordinatorConversationId]), target: request })
    }
    honour()
    window.addEventListener(CODEVALANCHE_PROJECT_WORKER_OPEN_EVENT, honour)
    return () => window.removeEventListener(CODEVALANCHE_PROJECT_WORKER_OPEN_EVENT, honour)
  }, [scope, input.conversationId])
  // SOL-24n 0025 (Sol's manual 1.1.75 verdict, Delete chat 2/2): a chat open in this pane lives beside the
  // Coordinator, not in the route, so deleting it left the pane, its title and its words on screen. The pane
  // leaves the chat with it, back to the project's list.
  const shownThread = shown.scope === scope ? shown.target : null
  useEffect(() => {
    if (input.coordinatorConversationId) writeCodevalancheStudioTeamThread(input.workspaceId, shownThread)
  }, [input.workspaceId, input.coordinatorConversationId, shownThread])
  const shownConversationId = target?.conversationId ?? null
  const paneOpen = input.panes.openKinds.includes("worker")
  useEffect(() => {
    if (!shownConversationId) return
    const leave = () => setShown(current => current.target?.conversationId === shownConversationId ? { ...current, target: null, gone: current.target.title } : current)
    let reading: AbortController | null = null
    // Another window only says that something changed in the project: its list says whether this thread is still there.
    // A list that could not be read says nothing, and the thread stays.
    const check = () => {
      reading?.abort()
      const { signal } = reading = new AbortController()
      void fetchWorkspaceConversationList({ workspaceId, signal, includeArchived: true, expecting: shownConversationId }).then(rows => {
        const row = rows.find(row => row.id === shownConversationId)
        if (!signal.aborted && (!row || row.archived)) leave()
      }, () => {})
    }
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ remoteWorkspaceId?: string; conversation?: { id?: unknown; deletedAt?: unknown; archived?: unknown } }>).detail
      if (detail?.remoteWorkspaceId === workspaceId) check()
      else if (detail?.conversation?.id === shownConversationId && (detail.conversation.deletedAt || detail.conversation.archived === true)) leave()
    }
    // One that comes back from an earlier visit may have been deleted meanwhile.
    if (paneOpen && asked.current !== target) check()
    window.addEventListener("codevalanche-conversations-changed", changed)
    return () => { reading?.abort(); window.removeEventListener("codevalanche-conversations-changed", changed) }
  }, [shownConversationId, workspaceId, paneOpen])
  const back = useCallback(() => setShown(current => current.target || current.gone ? { scope: current.scope, target: null } : current), [])
  const { open, close, restore, setActiveTab } = input.panes
  const beside = !!input.coordinatorConversationId && input.conversationId === input.coordinatorConversationId
  const requested = useRef<CodevalancheProjectWorkerOpenRequest | null>(null)
  useEffect(() => {
    if (target && asked.current === target && requested.current !== target) {
      requested.current = target
      restore()
      setActiveTab("worker", target.conversationId)
      open("worker")
    } else if (!target) {
      // F01: with no thread open the pane shows the project's list; the pane only belongs beside its Coordinator.
      if (paneOpen && !beside) void close("worker")
    }
  }, [target, paneOpen, beside, open, close, restore, setActiveTab])
  const openPanel = useCallback(() => { back(); restore(); open("worker") }, [back, restore, open])
  return { target, active: !!target && paneOpen, gone: shown.scope === scope && !target ? shown.gone ?? null : null, back, openPanel }
}
