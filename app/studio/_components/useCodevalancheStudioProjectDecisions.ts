"use client"

import { useEffect, useMemo, useState } from "react"
import type { ProjectsCoordinatorSummary } from "../../../lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { restoreCodevalancheAgentStudioRun } from "../../../lib/agent/codevalancheAgentStudioClient.ts"
import { buildCodevalancheStudioDecisions, codevalancheStudioDecisionsCountOverview, type DecisionsCountOverview, type DecisionsRunningItem, type DecisionsRunProjection, type DecisionsView } from "./codevalancheStudioDecisionsModel.ts"
import { useCodevalancheRunningWork } from "./useCodevalancheRunningWork.ts"
import { codevalancheStudioOwnerApprovalCount } from "./codevalancheStudioOwnerApprovalsModel.ts"
import { refreshCodevalancheStudioOwnerApprovals, useCodevalancheStudioOwnerApprovals, useCodevalancheStudioWatchOwnerApprovals } from "./useCodevalancheStudioOwnerApprovals.ts"
import { useCodevalancheStudioProjectsAttention } from "./useCodevalancheStudioProjectsAttention.ts"
import { readStudioEngineProjectOverview } from "./codevalancheStudioEngineState.ts"
import { useCodevalancheStudioProjectsOverviewVersion, useCodevalancheStudioProjectsViews } from "./useCodevalancheStudioProjectsViews.ts"

const runningFields = ["runId", "workspaceId", "conversationId", "needsAttention", "attentionId", "attentionRevision", "liveness", "startedAt"] as const

/** While DECISIONS is on screen the running-work feed is read as often as the running panel reads it. */
const CODEVALANCHE_STUDIO_DECISIONS_POLL_MS = 5_000
const noAttentionChange = () => {}

/** Count from the same authorized coordinator view the Projects panels read. */
export function useCodevalancheStudioDecisionsOverviewTasks(
  projects: readonly { id: string; coordinatorSummary?: ProjectsCoordinatorSummary | null }[],
) {
  const overviewVersion = useCodevalancheStudioProjectsOverviewVersion()
  return useMemo(() => {
    const counts = new Map<string, DecisionsCountOverview>()
    for (const { id, coordinatorSummary } of projects) {
      const conversationId = coordinatorSummary?.coordinatorConversationId
      if (!conversationId) continue
      const overview = codevalancheStudioDecisionsCountOverview(readStudioEngineProjectOverview(id, conversationId))
      if (overview) counts.set(id, overview)
    }
    return counts
  }, [projects, overviewVersion])
}

/**
 * Everything DECISIONS needs for one project, from the app's own state: the running-work
 * feed, each waiting run read as the server has it (the same read the chat uses), and the
 * Coordinator's overview (its owner groups). No model is asked anything.
 */
export function useCodevalancheStudioProjectDecisions(input: {
  project: { id: string; coordinatorSummary?: ProjectsCoordinatorSummary | null } | null
  conversations: Parameters<typeof buildCodevalancheStudioDecisions>[0]["conversations"]
  hidden?: ReadonlySet<string>
  splitApprovalKeys?: ReadonlySet<string>
  active: boolean
}): DecisionsView & { refreshOverview: () => void; tasks: readonly ProjectsOverviewTask[]; running: readonly DecisionsRunningItem[] } {
  const workspaceId = input.project?.id ?? ""
  const running = useCodevalancheRunningWork({ enabled: !!workspaceId, fields: runningFields, pollMs: input.active ? CODEVALANCHE_STUDIO_DECISIONS_POLL_MS : undefined })
  const discovery = useCodevalancheStudioProjectsAttention({ workspaceId, conversationId: input.project?.coordinatorSummary?.coordinatorConversationId ?? null,
    probeEnabled: !!input.project?.coordinatorSummary?.coordinatorConversationId, onMaterialized: noAttentionChange })
  const { snapshot, refresh } = useCodevalancheStudioProjectsViews(discovery, discovery ? "overview" : null)
  const tasks = useMemo(() => snapshot?.phase === "ready" ? snapshot.overview?.tasks ?? [] : [], [snapshot])

  // Each waiting run of this project, read once per request it waits on.
  const waiting = useMemo(() => new Map(running.items
    .filter(item => item.workspaceId === workspaceId && item.needsAttention)
    .map(item => [item.runId, JSON.stringify([item.needsAttention, item.attentionId, item.attentionRevision])])), [running.items, workspaceId])
  const waitingKey = JSON.stringify([...waiting])
  const [projections, setProjections] = useState<ReadonlyMap<string, DecisionsRunProjection & { readKey: string }>>(new Map())
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    setProjections(current => {
      const kept = new Map([...current].filter(([runId, projection]) => waiting.get(runId) === projection.readKey))
      return kept.size === current.size ? current : kept
    })
    for (const [runId, readKey] of waiting) {
      if (projections.get(runId)?.readKey === readKey) continue
      void restoreCodevalancheAgentStudioRun({ runId, signal: controller.signal }).then(restored => {
        if (!alive || !restored.ok || restored.projection.runId !== runId) return
        setProjections(current => new Map(current).set(runId, { ...restored.projection, readKey }))
      }).catch(() => {})
    }
    return () => { alive = false; controller.abort() }
    // `waitingKey` stands for the waiting runs and the request each waits on.
  }, [waitingKey])

  // n10 U1a: S3's open requests and unknown actions, from the one shared copy the top tab reads too
  // (RV1 A2, B2): read when the approvals change, not on a clock, whichever tab of the left bar is open.
  useCodevalancheStudioWatchOwnerApprovals([workspaceId])
  const ownerApprovals = useCodevalancheStudioOwnerApprovals().get(workspaceId) ?? null

  const view = useMemo(() => buildCodevalancheStudioDecisions({ workspaceId, conversations: input.conversations, running: running.items,
    projections: new Map([...projections].filter(([runId, projection]) => waiting.get(runId) === projection.readKey)),
    tasks, hidden: input.hidden, splitApprovalKeys: input.splitApprovalKeys, overview: snapshot?.phase === "ready" ? snapshot.overview : null }),
    [workspaceId, input.conversations, running.items, projections, waiting, tasks, input.hidden, input.splitApprovalKeys, snapshot])
  const approvalCards = codevalancheStudioOwnerApprovalCount(ownerApprovals)
  return { ...view, ownerApprovals, count: view.count + approvalCards, tasks, running: running.items,
    refreshOverview: () => { refresh(); refreshCodevalancheStudioOwnerApprovals(workspaceId) } }
}
