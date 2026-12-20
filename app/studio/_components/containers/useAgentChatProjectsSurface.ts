"use client"

import { useCallback, useEffect, useMemo, useRef } from "react"
import type { CodevalancheWorkspaceConversationReport } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { useCodevalancheStudioCoordinator } from "../codevalancheStudioCoordinatorContext.tsx"
import { useCodevalancheStudioAgentWindowCoordinator } from "../CodevalancheStudioAgentWindowCoordinator.tsx"
import { useCodevalancheStudioProjectsAttention } from "../useCodevalancheStudioProjectsAttention.ts"
import { agentChatCoordinatorWorkerKey } from "./agentChatCoordinatorWorkerKey.ts"

/**
 * The chat container's Projects surface (sol/projects-multi-model): the action
 * refresh it hands its children, and the conversation with its Projects
 * attention discovery attached. `refresh` is the container's coalesced route refresh.
 */
export function useAgentChatProjectsSurface(input: {
  workspaceId: string
  conversationId: string | null
  conversation: CodevalancheWorkspaceConversationReport | null
  refresh: () => void
  onProjectsAttentionMaterialized?: () => void
  onProjectsActionChanged?: () => void
}) {
  const refreshRef = useRef(input.refresh)
  refreshRef.current = input.refresh
  const projectsActionChangedRef = useRef(input.onProjectsActionChanged)
  projectsActionChangedRef.current = input.onProjectsActionChanged
  const coordinator = useCodevalancheStudioCoordinator()
  const inCoordinator = coordinator?.workspaceId === input.workspaceId && coordinator.conversationId === input.conversationId
  // 1.1.73.4 (drum 4 on the built app): an agent's own window has only the light
  // coordinator (its task list), never the coordinator chat's full surface, so
  // reading the full one here never found the task: the window then never
  // followed the agent's live turn (no text, no Stop).
  const windowCoordinator = useCodevalancheStudioAgentWindowCoordinator()
  const workerTask = windowCoordinator?.workspaceId === input.workspaceId && !inCoordinator
    && windowCoordinator.conversationId !== input.conversationId
    ? windowCoordinator.overview?.tasks?.find(task => task.conversationId === input.conversationId) ?? null : null
  const observeCoordinatorWorkerRun = !!workerTask
  // 1.1.73.4: a turn the Coordinator starts in an open agent window changes
  // this key; the window then reads its runs again and shows the live turn
  // (its text and Stop) instead of waiting for the turn to end.
  const coordinatorWorkerKey = agentChatCoordinatorWorkerKey(workerTask)
  const reportDiscovery = input.conversation?.projectsAttentionDiscovery
  const coordinatorDiscovery = inCoordinator ? coordinator.discovery : null
  const coordinatorScope = coordinatorDiscovery?.scopeKey
  useEffect(() => {
    // Rows may have arrived before the active scope was discovered and its stream subscribed.
    if (coordinatorScope && !reportDiscovery?.scopeKey) refreshRef.current()
  }, [coordinatorScope, reportDiscovery?.scopeKey])
  const requestProjectsActionRefresh = useCallback(() => {
    // Display invalidation only. Do not consume this run's later terminal refresh.
    refreshRef.current()
    projectsActionChangedRef.current?.()
  }, [])
  const projectsAttentionDiscovery = useCodevalancheStudioProjectsAttention({ workspaceId: input.workspaceId,
    conversationId: input.conversationId, provided: reportDiscovery ?? coordinatorDiscovery ?? undefined, probeEnabled: !inCoordinator,
    onMaterialized: () => { if (input.onProjectsAttentionMaterialized) input.onProjectsAttentionMaterialized(); else refreshRef.current() } })
  const conversationWithAttention = useMemo(() => input.conversation && projectsAttentionDiscovery
    ? { ...input.conversation, projectsAttentionDiscovery } : input.conversation, [input.conversation, projectsAttentionDiscovery])
  return { requestProjectsActionRefresh, conversationWithAttention, observeCoordinatorWorkerRun, coordinatorWorkerKey }
}
