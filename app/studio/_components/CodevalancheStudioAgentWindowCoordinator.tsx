"use client"
import { createContext, useContext, useMemo, type ReactNode } from "react"
import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import type { ProjectsCoordinatorSummary } from "../../../lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { useCodevalancheStudioProjectsAttention } from "./useCodevalancheStudioProjectsAttention.ts"
import { useCodevalancheStudioProjectsViews } from "./useCodevalancheStudioProjectsViews.ts"

/**
 * What an agent's own window knows of its coordinator (SPEC-SINCRONIZARE S2/S9):
 * the project, the coordinator's conversation and its task list, so the task
 * card, the steps that tick themselves and "the coordinator sees it" can be
 * drawn there. Only those read it; the full coordinator surface (header, model,
 * composer) stays the coordinator chat's own.
 *
 * Execuție 36 (Neon Coordonator 1, T11): the agent's own actions (its evidence,
 * Accept as is, Reopen, the merge card) read this too, so they are the same in
 * the coordinator's window and in the agent's own: the mission's state (`summary`)
 * and a way to read the list again after an action (`refresh`) come with it.
 */
export type CodevalancheStudioAgentWindowCoordinator = {
  workspaceId: string; workspaceName: string | null; conversationId: string
  overview: Pick<ProjectsOverviewView, "tasks"> | null
  /** The task list is still on its way (not yet read, not refused): whose a conversation is cannot be told yet. */
  tasksPending: boolean
  summary: ProjectsCoordinatorSummary | null
  refresh(): void
}
const AgentWindowCoordinatorContext = createContext<CodevalancheStudioAgentWindowCoordinator | null>(null)

const nothing = () => {}
export function CodevalancheStudioAgentWindowCoordinatorProvider(input: {
  workspaceId: string; workspaceName?: string | null; coordinatorConversationId: string; children: ReactNode
}) {
  const discovery = useCodevalancheStudioProjectsAttention({ workspaceId: input.workspaceId, conversationId: input.coordinatorConversationId,
    probeEnabled: true, onMaterialized: nothing })
  const { snapshot, refresh } = useCodevalancheStudioProjectsViews(discovery, discovery ? "overview" : null)
  const overview = snapshot?.phase === "ready" ? snapshot.overview : null
  const tasksPending = !overview && snapshot?.phase !== "error" && snapshot?.phase !== "denied"
  const value = useMemo(() => ({ workspaceId: input.workspaceId, workspaceName: input.workspaceName ?? null,
    conversationId: input.coordinatorConversationId, overview, tasksPending, summary: overview?.summary ?? null, refresh }),
  [input.workspaceId, input.workspaceName, input.coordinatorConversationId, overview, tasksPending, refresh])
  return <AgentWindowCoordinatorContext.Provider value={value}>{input.children}</AgentWindowCoordinatorContext.Provider>
}

/** The coordinator as the window sees it: its own chat's surface, or, in an agent's window, the light one above. */
export function useCodevalancheStudioAgentWindowCoordinator(): CodevalancheStudioAgentWindowCoordinator | null {
  const surface = useCodevalancheStudioCoordinator(), light = useContext(AgentWindowCoordinatorContext)
  return surface ? { workspaceId: surface.workspaceId, workspaceName: surface.workspaceName, conversationId: surface.conversationId,
    overview: surface.overview ?? null, tasksPending: !surface.overview && !surface.error, summary: surface.summary, refresh: surface.refresh } : light
}
