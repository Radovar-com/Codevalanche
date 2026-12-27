"use client"

import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/schemas/manifest.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { ProjectsCoordinatorSummary } from "@/lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import { CodevalancheStudioSidebarDecisions } from "./CodevalancheStudioSidebarDecisions"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { codevalancheStudioDecisionsOverviewWithApprovals, countCodevalancheStudioDecisions } from "./codevalancheStudioDecisionsModel.ts"
import { foldsCodevalancheStudioDecisionCard, useCodevalancheStudioDecisionSends } from "./codevalancheStudioDecisionSends.ts"
import { followCodevalancheStudioRequestAnchor, studioRequestAnchorId } from "./codevalancheStudioRequestAnchor.ts"
import { publishCodevalancheStudioTaskOrder } from "./codevalancheStudioTaskOrder.ts"
import { useCodevalancheStudioDecisionsOverviewTasks, useCodevalancheStudioProjectDecisions } from "./useCodevalancheStudioProjectDecisions.ts"
import { useCodevalancheStudioOwnerApprovalCounts, useCodevalancheStudioOwnerApprovals } from "./useCodevalancheStudioOwnerApprovals.ts"

type Conversation = CodevalancheWorkspaceConversationSummary
type Project = CodevalancheWorkspaceSummary & { coordinatorSummary?: ProjectsCoordinatorSummary | null }

/**
 * Decisions from the app's own state and the task pane's conversation order
 * (the Coordinator first, then Tasks order).
 */
export function useCodevalancheStudioSidebarDecisions<Options>(input: {
  project: Project | null
  rows: readonly Conversation[] | null
  sort: (rows: Conversation[], options: Options) => Conversation[]
  options: Options
  active: boolean
}) {
  const projectId = input.project?.id ?? ""
  const [split, setSplit] = useState<ReadonlySet<string>>(() => new Set())
  const sends = useCodevalancheStudioDecisionSends()
  const hidden = useMemo(() => {
    const prefix = `${projectId}|`
    return new Set(sends.filter(send => send.key.startsWith(prefix) && foldsCodevalancheStudioDecisionCard(send)).map(send => send.key.slice(prefix.length)))
  }, [sends, projectId])
  const coordinatorId = input.project?.coordinatorSummary?.coordinatorConversationId ?? null
  // In TASKS order, the Coordinator first (its own requests wait here too: the way back to it).
  const conversations = useMemo(() => [
    ...(coordinatorId ? [{ id: coordinatorId, title: studioT("studio.coordinator.title"), updatedAt: null }] : []),
    ...input.sort((input.rows ?? []).filter(conversation => conversation.id !== coordinatorId && !conversation.coordinatorIntent), input.options)
      .map(conversation => ({ id: conversation.id, title: conversation.title, updatedAt: conversation.updatedAt })),
  ], [input.rows, input.options, coordinatorId])
  useEffect(() => {
    if (projectId) publishCodevalancheStudioTaskOrder(projectId, conversations.map(row => ({ id: row.id, title: row.title })))
  }, [projectId, conversations])
  const view = useCodevalancheStudioProjectDecisions({ project: input.project, conversations, hidden, splitApprovalKeys: split, active: input.active })
  const approvalCounts = useCodevalancheStudioOwnerApprovalCounts()
  return { view, approvalCounts, expandGroup: (keys: readonly string[]) => setSplit(current => new Set([...current, ...keys])) }
}

/** DECISIONS for the project on screen. The request opens in its own conversation. */
export function CodevalancheStudioSidebarProjectDecisions(input: {
  workspace: Project
  rows: readonly Conversation[] | null
  coordinatorId: string | null
  coordinator: Conversation | null
  decisions: ReturnType<typeof useCodevalancheStudioSidebarDecisions>
  otherProjects: readonly CodevalancheWorkspaceSummary[]
  onOpenProjectTask?: (input: { workspaceId: string; coordinatorConversationId: string; conversation: Conversation; requestEventRef?: string }) => unknown
  onOpenCoordinatorConversation: (workspace: Project, conversationId: string, requestEventRef?: string) => void
  onOpenProject?: (workspaceId: string) => void
}) {
  const { workspace, coordinatorId, decisions } = input
  const cancelPreviousAnchor = useRef<(() => void) | undefined>(undefined)
  const byId = new Map([...(input.rows ?? []), ...(input.coordinator ? [input.coordinator] : [])].map(conversation => [conversation.id, conversation]))
  const hrefOf = (conversationId: string, requestRef: string | null) =>
    `${buildStudioConversationHref(workspace.id, conversationId)}${requestRef ? `#${encodeURIComponent(studioRequestAnchorId(requestRef))}` : ""}`
  const open = (event: MouseEvent<HTMLAnchorElement>, conversationId: string, requestRef: string | null) => {
    const conversation = byId.get(conversationId)
    if (!conversation && conversationId !== coordinatorId || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button !== 0) return
    event.preventDefault()
    if (conversation && coordinatorId && conversationId !== coordinatorId && !conversation.archived && input.onOpenProjectTask) {
      input.onOpenProjectTask({ workspaceId: workspace.id, coordinatorConversationId: coordinatorId, conversation, requestEventRef: requestRef ?? undefined })
    } else input.onOpenCoordinatorConversation(workspace, conversationId, requestRef ?? undefined)
    cancelPreviousAnchor.current?.()
    cancelPreviousAnchor.current = requestRef ? followCodevalancheStudioRequestAnchor({ workspaceId: workspace.id, conversationId, requestEventRef: requestRef }) : undefined
  }
  const overviews = useCodevalancheStudioDecisionsOverviewTasks(input.otherProjects)
  const approvalCopies = useCodevalancheStudioOwnerApprovals()
  const overview = useMemo(() => codevalancheStudioDecisionsOverviewWithApprovals(overviews, approvalCopies), [overviews, approvalCopies])
  const elsewhere = input.otherProjects.filter(project => project.id !== workspace.id).map(project => ({ workspaceId: project.id, name: project.name,
    count: countCodevalancheStudioDecisions({ workspaceId: project.id, running: decisions.view.running, overview: overview.get(project.id) })
      + (decisions.approvalCounts.get(project.id) ?? 0) }))
  return <CodevalancheStudioSidebarDecisions workspaceId={workspace.id} view={decisions.view} hrefOf={hrefOf} onOpenConversation={open}
    expandGroup={decisions.expandGroup} refreshOverview={decisions.view.refreshOverview} elsewhere={elsewhere} onOpenProject={projectId => input.onOpenProject?.(projectId)} coordinatorConversationId={coordinatorId} />
}
