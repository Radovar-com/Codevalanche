"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { markLocalFallback } from "../../../lib/client-runtime/codevalancheLocalFallback.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { ProjectsCoordinatorSummary } from "../../../lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { isCodevalancheAgentStudioRestoreDefinitive, restoreCodevalancheAgentStudioRun } from "../../../lib/agent/codevalancheAgentStudioClient.ts"
import { buildCodevalancheStudioDecisions, codevalancheStudioDecisionsCountOverview, type DecisionsCountOverview, type DecisionsRunningItem, type DecisionsRunProjection, type DecisionsView } from "./codevalancheStudioDecisionsModel.ts"
import { useCodevalancheRunningWork } from "./useCodevalancheRunningWork.ts"
import { codevalancheStudioOwnerApprovalCount } from "./codevalancheStudioOwnerApprovalsModel.ts"
import { refreshCodevalancheStudioOwnerApprovals, useCodevalancheStudioOwnerApprovals, useCodevalancheStudioWatchOwnerApprovals } from "./useCodevalancheStudioOwnerApprovals.ts"
import { useCodevalancheStudioProjectsAttention, useCodevalancheStudioProjectsAttentionDiscovery } from "./useCodevalancheStudioProjectsAttention.ts"
import { readStudioEngineProjectOverview } from "./codevalancheStudioEngineState.ts"
import { useCodevalancheStudioProjectsOverviewVersion, useCodevalancheStudioProjectsViews } from "./useCodevalancheStudioProjectsViews.ts"

const runningFields = ["runId", "workspaceId", "conversationId", "needsAttention", "attentionId", "attentionRevision", "attentionCount", "liveness", "startedAt", "currentStepTitle", "currentStepAt", "lastTs"] as const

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
  followedRef?: string | null
  active: boolean
}): DecisionsView & { refreshOverview: () => void; refreshDecision: (runId: string, conversationId: string) => void
  tasks: readonly ProjectsOverviewTask[]; running: readonly DecisionsRunningItem[] } {
  const workspaceId = input.project?.id ?? ""
  const running = useCodevalancheRunningWork({ enabled: !!workspaceId, fields: runningFields, pollMs: input.active ? CODEVALANCHE_STUDIO_DECISIONS_POLL_MS : undefined })
  const coordinatorId = input.project?.coordinatorSummary?.coordinatorConversationId ?? null
  const coordinator = useCodevalancheStudioProjectsAttentionDiscovery({ workspaceId, conversationId: coordinatorId })
  const discovery = useCodevalancheStudioProjectsAttention({ workspaceId, conversationId: coordinatorId, provided: coordinator.discovery ?? undefined,
    probeEnabled: false, onMaterialized: noAttentionChange })
  const { snapshot, refresh } = useCodevalancheStudioProjectsViews(discovery, discovery ? "overview" : null)
  const tasks = useMemo(() => snapshot?.phase === "ready" ? snapshot.overview?.tasks ?? [] : [], [snapshot])

  // Each waiting run of this project, read once per request it waits on.
  const waiting = useMemo(() => new Map(running.items
    .filter(item => item.workspaceId === workspaceId && item.needsAttention)
    .map(item => [item.runId, JSON.stringify([workspaceId, item.conversationId, item.needsAttention, item.attentionId, item.attentionRevision, item.attentionCount])])), [running.items, workspaceId])
  const waitingKey = JSON.stringify([...waiting])
  const checkDecision = useRef<((runId: string, conversationId: string, key: string) => void) | null>(null)
  const [projections, setProjections] = useState<ReadonlyMap<string, DecisionsRunProjection & { readKey: string }>>(new Map())
  /** Requests whose run the engine will not hand over: asking again changes nothing, so they are not "being read". */
  const [refusedReads, setRefusedReads] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    setProjections(current => {
      const kept = new Map([...current].filter(([runId, projection]) => waiting.get(runId) === projection.readKey))
      return kept.size === current.size ? current : kept
    })
    const retries = new Set<ReturnType<typeof setTimeout>>()
    // The request changes only when it is answered: a read that failed is asked again, or its card never comes.
    const readAgain = (runId: string, readKey: string) => {
      if (!alive) return
      const timer = setTimeout(() => { retries.delete(timer); read(runId, readKey) }, CODEVALANCHE_STUDIO_DECISIONS_POLL_MS)
      retries.add(timer)
    }
    const read = (runId: string, readKey: string) => {
      void restoreCodevalancheAgentStudioRun({ runId, signal: controller.signal }).then(restored => {
        if (!alive || restored.projection.runId !== runId) return
        if (restored.ok) setProjections(current => new Map(current).set(runId, { ...restored.projection, readKey }))
        else if (!isCodevalancheAgentStudioRestoreDefinitive(restored.restoreState)) readAgain(runId, readKey)
        else setRefusedReads(current => new Set(current).add(readKey))
      }).catch(() => readAgain(runId, readKey))
    }
    for (const [runId, readKey] of waiting) if (projections.get(runId)?.readKey !== readKey) read(runId, readKey)
    checkDecision.current = (runId, conversationId, readKey) => {
      if (!alive || waiting.get(runId) !== readKey) return
      void restoreCodevalancheAgentStudioRun({
        runId, signal: controller.signal, observeOnly: true, expectedScope: { workspaceId, conversationId },
        fetchImpl: async (route, init) => {
          const response = await requestCodevalancheRoute(route, { ...init, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
          return response.ok ? response : Response.error()
        },
      }).then(restored => {
        if (!alive || !restored.ok || restored.projection.runId !== runId) return
        setProjections(current => current.get(runId)?.readKey === readKey
          ? new Map(current).set(runId, { ...restored.projection, readKey }) : current)
      }).catch(() => {
        if (!alive || controller.signal.aborted || waiting.get(runId) !== readKey) return
        // An inconclusive observation cannot replace the last card or replay its action.
        markLocalFallback("decision.observe")
      })
    }
    return () => { alive = false; checkDecision.current = null; controller.abort(); for (const timer of retries) clearTimeout(timer) }
    // `waitingKey` stands for the waiting runs and the request each waits on.
  }, [waitingKey])

  // n10 U1a: S3's open requests and unknown actions, from the one shared copy the top tab reads too
  // (RV1 A2, B2): read when the approvals change, not on a clock, whichever tab of the left bar is open.
  useCodevalancheStudioWatchOwnerApprovals([workspaceId])
  const ownerApprovals = useCodevalancheStudioOwnerApprovals().get(workspaceId) ?? null

  const view = useMemo(() => buildCodevalancheStudioDecisions({ workspaceId, conversations: input.conversations, running: running.items,
    projections: new Map([...projections].filter(([runId, projection]) => waiting.get(runId) === projection.readKey)),
    tasks, hidden: input.hidden, splitApprovalKeys: input.splitApprovalKeys, followedRef: input.followedRef, overview: snapshot?.phase === "ready" ? snapshot.overview : null }),
    [workspaceId, input.conversations, running.items, projections, waiting, tasks, input.hidden, input.splitApprovalKeys, input.followedRef, snapshot])
  const approvalCards = codevalancheStudioOwnerApprovalCount(ownerApprovals)
  // A list nobody has read yet is not an empty one: each source answers once before the panel can say that nothing waits.
  const coordinatorUnread = !!coordinatorId && (discovery ? !snapshot || snapshot.phase === "loading" : !coordinator.unavailable || coordinator.retrying)
  const unread = !!workspaceId && (!running.loaded || !ownerApprovals || coordinatorUnread)
  const reading = unread || [...waiting].some(([runId, readKey]) => projections.get(runId)?.readKey !== readKey && !refusedReads.has(readKey))
  // One identity while the project is the same: the team context hands it on, and a new one per render drew it again without end.
  const refreshOverview = useCallback(() => { refresh(); refreshCodevalancheStudioOwnerApprovals(workspaceId) }, [refresh, workspaceId])
  const refreshDecision = (runId: string, conversationId: string) => {
    const key = projections.get(runId)?.readKey
    if (key) checkDecision.current?.(runId, conversationId, key)
  }
  return { ...view, ownerApprovals, reading, overviewFailed: snapshot?.phase === "error", count: view.count + approvalCards,
    tasks, running: running.items, refreshOverview, refreshDecision }
}
