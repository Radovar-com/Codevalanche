"use client"

import { useEffect, useMemo, useReducer, useRef } from "react"
import { subscribeStudioEngineRun } from "./codevalancheStudioEngineState.ts"
import { awaitingChildren, readWorkerVerdicts } from "./runningWorkResultChildren.ts"
import { workResultLabel } from "./runningWorkResultLabels.ts"
import { Activity, StatusPending } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheRunningWorkItem } from "@/lib/agent/codevalancheAgentRunningWork.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/schemas/manifest.ts"
import { countCodevalancheStudioDecisions, ownerDecisionNeed, type DecisionsCountOverview } from "./codevalancheStudioDecisionsModel.ts"
import { followCodevalancheStudioRequestAnchor, studioRunDecisionRef, studioTaskDecisionRef } from "./codevalancheStudioRequestAnchor.ts"

type Project = Pick<CodevalancheWorkspaceSummary, "id" | "name" | "coordinatorSummary">
type Input = {
  projects: readonly Project[]
  running: readonly Pick<CodevalancheRunningWorkItem, "workspaceId" | "conversationId" | "needsAttention" | "attentionId"
    | "liveness" | "activeChildCount" | "cancelRequested" | "currentStepTitle" | "summary" | "engineLabel" | "runId">[]
  overview: ReadonlyMap<string, DecisionsCountOverview>
  approvals: ReadonlyMap<string, number>
}
const labels = {
  approval: "studio.steps.kind.approval",
  question: "studio.steps.kind.question",
  owner: "studio.decisions.waiting",
  failed: "studio.steps.status.failed",
  result: "studio.steps.subagent.result",
  stopping: "studio.core.agentPlanActivityStopping",
  working: "studio.projectTabs.cardWorking",
  stale: "studio.projects.resources.availability.stale",
} as const
type Row = {
  workspaceId: string
  key: string
  workspaceName: string
  conversationId: string
  conversationTitle: string
  status: keyof typeof labels
  result?: DecisionsCountOverview["workResult"]
  ref?: string
}
const urgent = (row: Row) => row.status === "approval" || row.status === "question" || row.status === "owner"
const rank = (row: Row) => urgent(row) ? 0 : row.status === "failed" ? 1 : row.status === "stale" ? 3 : 2

// Keep each actionable destination. Ordinary state (including an old failure)
// must never replace a request or a live retry.
function activityRows({ projects, running, overview, approvals }: Input, pending: Map<string, string>): Row[] {
  if (!running.length && !overview.size && !approvals.size) return []
  const known = new Map(projects.map(project => [project.id, project]))
  const rows = new Map<string, Row>()
  const waiting = new Set<string>()
  const put = (project: Project, conversationId: string, title: string, status: Row["status"], ref?: string, runId?: string) => {
    const target = JSON.stringify([project.id, conversationId])
    const decision = status === "approval" || status === "question" || status === "owner"
    if (decision) {
      waiting.add(target)
      rows.delete(target)
    } else if (waiting.has(target)) return
    const key = decision ? JSON.stringify([project.id, conversationId, status, ref ?? runId]) : target
    const row = { key, workspaceId: project.id, workspaceName: project.name, conversationId, conversationTitle: title.trim() || project.name, status, ref }
    const previous = rows.get(key)
    if (!previous || rank(row) < rank(previous)) rows.set(key, row)
  }
  for (const run of running) {
    const project = known.get(run.workspaceId?.trim() ?? "")
    const id = run.conversationId?.trim()
    if (!project || !id) continue
    const status = run.liveness !== "live" ? "stale" : run.cancelRequested ? "stopping" : run.needsAttention ?? "working"
    const ref = run.liveness === "live" && !run.cancelRequested && run.needsAttention && run.attentionId ? studioRunDecisionRef(run.needsAttention, run.attentionId) : undefined
    put(project, id, run.currentStepTitle || run.summary || run.engineLabel || project.name, status, ref, run.runId)
  }
  for (const project of projects) {
    const view = overview.get(project.id)
    const coordinator = project.coordinatorSummary?.coordinatorConversationId
    if (coordinator && (approvals.get(project.id) || (view && (view.ownerQuestions?.length || view.checkRequests?.length || view.routineProposals?.length) && countCodevalancheStudioDecisions({
      workspaceId: project.id, running: [], overview: { ...view, tasks: [], coordinatorConversationId: coordinator },
    })))) put(project, coordinator, project.name, "owner")
    const report = view?.workResult
    const verdict = report && coordinator && view?.coordinatorConversationId === coordinator && !approvals.get(project.id)
        && !running.some(item => item.workspaceId === project.id && item.conversationId &&
          report.conversations.has(item.conversationId) && (item.liveness === "live" || item.activeChildCount > 0))
      ? readWorkerVerdicts(project.id, report) : null
    if (verdict?.waiting) pending.set(verdict.waiting, project.id)
    const result = verdict?.waiting ? null : verdict?.totals
    if (result && coordinator) {
      const key = JSON.stringify([project.id, coordinator, "result"])
      rows.set(key, { key, workspaceId: project.id, workspaceName: project.name, conversationId: coordinator,
        conversationTitle: project.name, status: "result", result })
    }
    for (const task of view?.tasks ?? []) {
      if (!task.conversationId || task.stale || !task.activeAssignment) continue
      const need = ownerDecisionNeed(task)
      if (need) {
        put(project, task.conversationId, task.title, "owner", studioTaskDecisionRef(task.assignmentId, need))
      } else if (!result && task.nativeError?.outcome === "failed" && !task.nativeWorking && task.state !== "error_retrying"
          && !rows.has(JSON.stringify([project.id, task.conversationId]))) {
        put(project, task.conversationId, task.title, "failed")
      }
    }
  }
  return Array.from(rows.values()).sort((a,b) => rank(a) - rank(b))
}

export function AgentActivity(input: Input & { onOpen: (row: Row) => void }) {
  const { t } = useCodevalancheStudioLocalization()
  const { projects, running, overview, approvals } = input
  const [revision, refresh] = useReducer(value => value + 1, 0)
  const { rows, pending } = useMemo(() => {
    const pending = new Map<string, string>()
    return { rows: activityRows({ projects, running, overview, approvals }, pending), pending }
  }, [projects, running, overview, approvals, revision])
  useEffect(() => {
    const stops = Array.from(pending, ([runId, workspaceId]) => {
      const check = () => { if (!awaitingChildren(workspaceId, runId)) refresh() }
      const stop = subscribeStudioEngineRun(runId, check)
      check()
      return stop
    })
    return () => stops.forEach(stop => stop())
  }, [pending])
  const cancel = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => cancel.current?.(), [])
  if (!rows.length) return null
  const count = rows.filter(urgent).length
  const title = count ? t("studio.projectTabs.waiting", { count }) : t("studio.core.activity")
  const open = (row: Row) => {
    cancel.current?.()
    input.onOpen(row)
    cancel.current = row.ref ? followCodevalancheStudioRequestAnchor({workspaceId:row.workspaceId,conversationId:row.conversationId,requestEventRef:row.ref}) : undefined
  }
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="native" size="unstyled" type="button" className="cv-tabs-caption" title={title} aria-label={title} data-testid="agent-activity">
        {count ? <StatusPending aria-hidden className="text-[var(--cv-warning)]" /> : <Activity aria-hidden />}
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" sideOffset={4} collisionPadding={8} className="w-[min(390px,90vw)] max-h-[min(60vh,480px)] overflow-y-auto">
      <DropdownMenuLabel>{t("studio.core.activity")} · {rows.length}</DropdownMenuLabel>
      {rows.map(row => <DropdownMenuItem key={row.key}
        data-testid="agent-activity-row" data-status={row.status} textValue={row.workspaceName+" "+row.conversationTitle}
        className="flex items-center justify-between gap-3 py-2" onSelect={() => open(row)}>
        <span className="flex min-w-0 flex-col">
          <span className="truncate font-medium">{row.workspaceName}</span>
          {row.result && <span className="whitespace-normal text-platform-caption">
            {row.result.problem && <span className="block truncate text-[var(--cv-danger)]">{row.result.problem}</span>}
            {workResultLabel(t, row.result)}
          </span>}
          {row.conversationTitle !== row.workspaceName && <span className="truncate text-platform-caption" title={row.conversationTitle}>{row.conversationTitle}</span>}
        </span>
        <span className={urgent(row) ? "shrink-0 text-[var(--cv-warning)]" : "shrink-0"}>{t(labels[row.status])}</span>
      </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>
}
