"use client"

import { useMemo } from "react"
import type { ProjectsCoordinatorSummary } from "../../../lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import type { ProjectSidebarAgentStatusFacts } from "./codevalancheStudioProjectSidebarGroupsModel.ts"
import { useCodevalancheStudioProjectsAttention } from "./useCodevalancheStudioProjectsAttention.ts"
import { useCodevalancheStudioProjectsViews } from "./useCodevalancheStudioProjectsViews.ts"

export type ProjectSidebarAgent = ProjectSidebarAgentStatusFacts & { fast: boolean; worktreePath: string | null; stoppedWithCoordinator: boolean
  /** Names the agent's task to the engine (closed, renamed... reach the coordinator). */
  assignmentId: string; revision: number
  /** n10 D2-1: the title of the agent this one verifies, when it is a verifier. */
  verifierOf: string | null }

const noAttentionChange = () => {}

/**
 * The coordinator's agents in a project's left bar (SPEC-BARA-STANGA), by
 * conversation: their task's state, a failed run, Fast mode and their own
 * checkout. Read from the same overview store the coordinator's screen uses.
 */
export function useCodevalancheStudioProjectSidebarAgents(project: { id: string; coordinatorSummary?: ProjectsCoordinatorSummary | null } | null): ReadonlyMap<string, ProjectSidebarAgent> {
  const discovery = useCodevalancheStudioProjectsAttention({ workspaceId: project?.id ?? "", conversationId: project?.coordinatorSummary?.coordinatorConversationId ?? null,
    probeEnabled: !!project?.coordinatorSummary?.coordinatorConversationId, onMaterialized: noAttentionChange })
  const { snapshot } = useCodevalancheStudioProjectsViews(discovery, discovery ? "overview" : null)
  return useMemo(() => new Map<string, ProjectSidebarAgent>((snapshot?.phase === "ready" ? snapshot.overview?.tasks ?? [] : [])
    .map(task => [task.conversationId, { state: task.state, nativeWorking: task.nativeWorking,
      closedBy: task.closedBy, activeAssignment: task.activeAssignment,
      failed: !!task.nativeError && (task.nativeError.outcome === "failed" || task.nativeError.outcome === "lost"),
      fast: task.fastMode === true, worktreePath: task.worktreePath ?? null,
      stoppedWithCoordinator: task.stoppedWithCoordinator === true, verifierOf: task.verifierOf?.title?.trim() || null, assignmentId: task.assignmentId, revision: task.taskRevision ?? task.assignmentRevision }])), [snapshot])
}
