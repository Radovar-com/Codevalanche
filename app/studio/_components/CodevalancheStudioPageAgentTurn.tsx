"use client"
import { createContext, useMemo, type ReactNode } from "react"

export type PageAgentTurn = { workspaceId: string; conversationId: string; activeId: string | null }
export const PageAgentTurnContext = createContext<PageAgentTurn | null>(null)

/** Project only the chat's current draft identity. Never broadcast streamed text or start a second poller. */
export function PageAgentTurnProvider({ workspaceId, conversationId, isRunning, pendingId, children }: {
  workspaceId: string; conversationId: string; isRunning: boolean; pendingId?: string; children: ReactNode
}) {
  const activeId = isRunning && pendingId ? pendingId : null
  const value = useMemo(() => ({ workspaceId, conversationId, activeId }), [workspaceId, conversationId, activeId])
  return <PageAgentTurnContext.Provider value={value}>{children}</PageAgentTurnContext.Provider>
}
