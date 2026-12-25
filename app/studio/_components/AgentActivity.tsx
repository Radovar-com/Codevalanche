"use client"

import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react"
import { subscribeStudioEngineRun } from "./codevalancheStudioEngineState.ts"
import { awaitingChildren, readWorkerVerdicts } from "./runningWorkResultChildren.ts"
import { workResultLabel } from "./runningWorkResultLabels.ts"
import { Activity, StatusPending } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheRunningWorkItem } from "@/lib/agent/codevalancheAgentRunningWork.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/schemas/manifest.ts"
import { nameCodevalancheStudioSameNamedProjects } from "./codevalancheStudioProjectTabsModel.ts"
import { countCodevalancheStudioDecisions, ownerDecisionNeed, type DecisionsCountOverview } from "./codevalancheStudioDecisionsModel.ts"
import { codevalancheStudioOwnerCardWaitsForOwner } from "./codevalancheStudioWakeGaveUpCardModel"
import { CodevalancheStudioSidebarDecisions } from "./CodevalancheStudioSidebarDecisions"
import { buildStudioConversationHref, fetchWorkspaceConversationList } from "./codevalancheStudioConversationData"
import { holdCodevalancheStudioDecisionOrder } from "./codevalancheStudioCoordinatorWorkerDockModel.ts"
import { foldsCodevalancheStudioDecisionCard, useCodevalancheStudioDecisionSends } from "./codevalancheStudioDecisionSends.ts"
import { useCodevalancheStudioProjectDecisions } from "./useCodevalancheStudioProjectDecisions.ts"
import { CODEVALANCHE_COORDINATOR_DECISION_OPEN_EVENT, showCodevalancheCoordinatorDecision, type CoordinatorDecisionOpen } from "./codevalancheStudioCoordinatorDecisionOpen.ts"
import { followCodevalancheStudioRequestAnchor, offerCodevalancheStudioRequestList, studioRunDecisionRef, studioTaskDecisionRef } from "./codevalancheStudioRequestAnchor.ts"

type Project = Pick<CodevalancheWorkspaceSummary, "id" | "name" | "coordinatorSummary"> & Partial<Pick<CodevalancheWorkspaceSummary, "rootDir">>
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
    if (coordinator && (approvals.get(project.id) || (view && (view.ownerQuestions?.length || view.checkRequests?.length || view.routineProposals?.length || view.startPlan) && countCodevalancheStudioDecisions({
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

/** Does the Coordinator of this project hold the request, on a card of this list? */
function holdsRequest(view: DecisionsCountOverview | undefined, ref: string) {
  const id = /^run-decision:(?:approval|question):(.+)$/.exec(ref)?.[1]
  return !!view && !!id && (!!view.ownerQuestions?.some(question => question.requestId === id && question.state === "open" && question.options.length >= 2)
    || !!view.checkRequests?.some(request => request.id === id) || !!view.routineProposals?.some(proposal => proposal.requestId === id && proposal.state === "open")
    || view.startPlan?.planId === id)
}

/** One project's requests, answered here with the same cards as in its Coordinator's panel. */
function ProjectAnswers({ project, followedRef, rows, renderRow, onOpen }: {
  project: Project; /** The request a link or a row led here: its card takes the focus once it is drawn. */ followedRef: string | null; rows: readonly Row[]; renderRow: (row: Row) => ReactNode; onOpen: (row: Pick<Row, "workspaceId" | "workspaceName" | "conversationId" | "conversationTitle" | "ref">) => void
}) {
  const [split, setSplit] = useState<ReadonlySet<string>>(() => new Set())
  const sends = useCodevalancheStudioDecisionSends()
  const prefix = `${project.id}|`
  const own = useMemo(() => sends.filter(send => send.key.startsWith(prefix)), [sends, prefix])
  const hidden = useMemo(() => new Set(own.filter(foldsCodevalancheStudioDecisionCard).map(send => send.key.slice(prefix.length))), [own, prefix])
  const [named, setNamed] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    const controller = new AbortController()
    // The feed only says that an agent waits; the conversation's own name says which one.
    void fetchWorkspaceConversationList({ workspaceId: project.id, signal: controller.signal })
      .then(list => { if (!controller.signal.aborted) setNamed(new Map(list.map(item => [item.id, item.title]))) }).catch(() => {})
    return () => controller.abort()
  }, [project.id])
  const titles = new Map(rows.map(row => [row.conversationId, named.get(row.conversationId)?.trim() || row.conversationTitle]))
  const titlesKey = JSON.stringify([...titles])
  const conversations = useMemo(() => (JSON.parse(titlesKey) as [string, string][]).map(([id, title]) => ({ id, title })), [titlesKey])
  const view = useCodevalancheStudioProjectDecisions({ project, conversations, hidden, splitApprovalKeys: split, followedRef, active: true })
  const coordinatorId = project.coordinatorSummary?.coordinatorConversationId ?? null
  const section = useRef<HTMLElement>(null), reached = useRef<string | null>(null)
  useEffect(() => {
    if (!followedRef || reached.current === followedRef) return
    const title = section.current?.querySelector<HTMLElement>(`[data-run-decision-ref="${CSS.escape(followedRef)}"] [data-testid="decision-request-title"]`)
    if (!title) return
    reached.current = followedRef
    title.scrollIntoView({ block: "center" }); title.focus({ preventScroll: true })
  })
  // A request whose card is not here (still being read, or unreadable) keeps the row that opens it.
  const answered = new Set([...own.map(send => send.conversationId),
    ...view.waiting.flatMap(card => card.kind === "group" ? card.members.map(member => member.conversationId) : [card.conversationId])])
  if (coordinatorId && (view.checkRequests?.length || view.routineProposals?.length || view.startPlan || view.ownerApprovals?.openActions.length || view.ownerApprovals?.ownerCards?.some(codevalancheStudioOwnerCardWaitsForOwner))) answered.add(coordinatorId)
  const open = (conversationId: string, ref: string | null) => onOpen({ workspaceId: project.id, workspaceName: project.name,
    conversationId, conversationTitle: titles.get(conversationId) ?? project.name, ref: ref ?? undefined })
  return <section ref={section} aria-label={project.name} data-testid="agent-activity-project" data-workspace-id={project.id} className="grid gap-2">
    <h3 className="truncate px-1 text-platform-caption font-medium text-[var(--cv-fg-muted)]">{project.name}</h3>
    <CodevalancheStudioSidebarDecisions answersOnly workspaceId={project.id} view={view} elsewhere={[]} onOpenProject={() => {}}
      hrefOf={conversationId => buildStudioConversationHref(project.id, conversationId)}
      onOpenConversation={(event, conversationId, ref) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button !== 0) return
        // The Coordinator's own card is this one: its title opens the conversation, not this list again.
        event.preventDefault(); open(conversationId, conversationId === coordinatorId ? null : ref)
      }}
      expandGroup={keys => setSplit(current => new Set([...current, ...keys]))}
      refreshOverview={view.refreshOverview} coordinatorConversationId={coordinatorId} />
    {rows.filter(row => !answered.has(row.conversationId)).map(row => renderRow({ ...row, conversationTitle: titles.get(row.conversationId)! }))}
  </section>
}

export function AgentActivity(input: Input & { onOpen: (row: Pick<Row, "workspaceId" | "workspaceName" | "conversationId" | "conversationTitle" | "ref">) => void }) {
  const { t } = useCodevalancheStudioLocalization()
  const { running, overview, approvals } = input
  const projects = useMemo(() => nameCodevalancheStudioSameNamedProjects(input.projects), [input.projects])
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
  const [panel, setPanel] = useState<"open" | "closed">("closed")
  const [followed, setFollowed] = useState<{ workspaceId: string; ref: string } | null>(null)
  useEffect(() => offerCodevalancheStudioRequestList(({ workspaceId, conversationId, requestEventRef }) => {
    if (projects.find(project => project.id === workspaceId)?.coordinatorSummary?.coordinatorConversationId !== conversationId
      || !holdsRequest(overview.get(workspaceId), requestEventRef)) return false
    setFollowed({ workspaceId, ref: requestEventRef }); setPanel("open")
    return true
  }), [projects, overview])
  const shown = panel === "open"
  const heading = useRef<HTMLHeadingElement>(null)
  // A link to one request (the summary of what changed) opens the list at its card.
  const [wanted, setWanted] = useState<CoordinatorDecisionOpen | null>(null)
  useEffect(() => {
    const onWanted = (event: Event) => {
      const { detail } = event as CustomEvent<CoordinatorDecisionOpen>
      if (!rows.some(row => urgent(row) && row.workspaceId === detail.workspaceId)) return
      event.preventDefault(); setWanted({ ...detail }); setPanel("open")
    }
    window.addEventListener(CODEVALANCHE_COORDINATOR_DECISION_OPEN_EVENT, onWanted)
    return () => window.removeEventListener(CODEVALANCHE_COORDINATOR_DECISION_OPEN_EVENT, onWanted)
  }, [rows])
  const sends = useCodevalancheStudioDecisionSends()
  // An answer just given keeps its line (and Undo) while the panel is open, even when nothing else waits.
  // The most pressing project leads when the panel opens; after that nothing moves under the pointer.
  const order = useRef<string[]>([])
  const first = (id: string) => { const at = rows.findIndex(row => row.workspaceId === id); return at < 0 ? rows.length : at }
  const answering = holdCodevalancheStudioDecisionOrder(shown ? order.current : [], projects
    .filter(project => rows.some(row => urgent(row) && row.workspaceId === project.id) || shown && sends.some(send => send.key.startsWith(`${project.id}|`)))
    .map(project => ({ key: project.id, project })).sort((a, b) => first(a.key) - first(b.key))).map(item => item.project)
  useEffect(() => { order.current = answering.map(project => project.id) })
  const visible = rows.length > 0 || shown && answering.length > 0
  useEffect(() => { if (!visible) setPanel("closed") }, [visible])
  useEffect(() => {
    if (!shown) { setFollowed(null); return }
    if (followed) return
    const frame = requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [shown, followed])
  useEffect(() => {
    if (!shown) { setWanted(null); return }
    if (!wanted) return
    let stop = () => {}
    // After the list's own title took the focus.
    const frame = requestAnimationFrame(() => { stop = showCodevalancheCoordinatorDecision(wanted) })
    return () => { cancelAnimationFrame(frame); stop() }
  }, [shown, wanted])
  if (!visible) return null
  const count = rows.filter(urgent).length
  const title = count ? t("studio.projectTabs.waiting", { count }) : t("studio.core.activity")
  const open = (row: Parameters<typeof input.onOpen>[0]) => {
    setPanel("closed")
    cancel.current?.()
    input.onOpen(row)
    cancel.current = row.ref ? followCodevalancheStudioRequestAnchor({workspaceId:row.workspaceId,conversationId:row.conversationId,requestEventRef:row.ref}) : undefined
  }
  // Under its project's heading a row does not repeat the project's name.
  const renderRow = (row: Row) => <Button key={row.key} variant="native" size="unstyled" type="button"
    data-testid="agent-activity-row" data-status={row.status}
    className={"flex w-full items-center justify-between gap-3 rounded-[var(--cv-radius-control)] px-2 py-2 text-start ui-hover-surface " + PLATFORM_FOCUS_RING_INSET_CLASS}
    onClick={() => open(row)}>
    <span className="flex min-w-0 flex-col">
      {(!urgent(row) || row.conversationTitle === row.workspaceName) && <span className="truncate font-medium">{row.workspaceName}</span>}
      {row.result && <span className="whitespace-normal text-platform-caption">
        {row.result.problem && <span className="block truncate text-[var(--cv-danger)]">{row.result.problem}</span>}
        {workResultLabel(t, row.result)}
      </span>}
      {row.conversationTitle !== row.workspaceName && <span className="truncate text-platform-caption" title={row.conversationTitle}>{row.conversationTitle}</span>}
    </span>
    <span className={urgent(row) ? "shrink-0 text-[var(--cv-warning)]" : "shrink-0"}>{t(labels[row.status])}</span>
  </Button>
  const others = rows.filter(row => !urgent(row))
  return <AnchoredPopover label={t("studio.core.activity")} open={shown} onOpenChange={open => setPanel(open ? "open" : "closed")} openOnHover={false} side="bottom" align="end"
    testId="agent-activity-panel" className="cv-activity-panel flex flex-col overflow-hidden p-0"
    content={<>
      <h2 ref={heading} tabIndex={-1} className={"shrink-0 px-3 py-2 text-platform-body font-semibold " + PLATFORM_FOCUS_RING_INSET_CLASS}>{t("studio.core.activity")}</h2>
      <div className="grid min-h-0 gap-3 overflow-y-auto overscroll-contain px-2 pb-2">
        {answering.map(project => <ProjectAnswers key={project.id} project={project} followedRef={followed?.workspaceId === project.id ? followed.ref : null} renderRow={renderRow} onOpen={open}
          rows={rows.filter(row => urgent(row) && row.workspaceId === project.id)} />)}
        {others.length ? <div className="grid">{others.map(renderRow)}</div> : null}
      </div>
    </>}>
    <Button variant="native" size="unstyled" type="button" className="cv-tabs-caption" title={title} aria-label={title} data-testid="agent-activity">
      {count ? <StatusPending aria-hidden className="text-[var(--cv-warning)]" /> : <Activity aria-hidden />}
    </Button>
  </AnchoredPopover>
}
