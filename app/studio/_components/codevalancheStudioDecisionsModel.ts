import { missionWorkResult, type WorkResult } from "./runningWorkResult.ts"
import { listCodevalancheAgentStudioPendingApprovals } from "../../../lib/agent/codevalancheAgentStudioPendingApproval.ts"
import type { CodevalancheAgentStudioPendingApproval, CodevalancheAgentStudioProjection, CodevalancheAgentStudioRemoteApproval } from "../../../lib/agent/codevalancheAgentStudioProjectionTypes.ts"
import type { CodevalancheAgentUserQuestionProjection } from "../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { ProjectsOverviewTask, ProjectsOverviewView, ProjectsOwnerQuestion } from "../../../lib/projects/codevalancheProjectsView.ts"
import { codevalancheStudioRoutineProposalCards } from "./codevalancheStudioRoutineProposalModel.ts"
import { isCodevalancheStudioCheckFailed } from "./codevalancheStudioEvidenceModel.ts"
import { CODEVALANCHE_STUDIO_MERGE_OWNER_NEEDS } from "./codevalancheStudioMergeCardModel.ts"
import type { OwnerApprovals } from "./codevalancheStudioOwnerApprovalsModel.ts"

/**
 * DECISIONS, the second tab of a project's left bar (SPEC-DECISIONS §3, Maintainer 14 Nov 2026):
 * everything that waits on the owner, then what is working, then what can be closed.
 * Pure: the app's own state goes in (the running-work feed, each waiting run as the
 * server has it, the Coordinator's overview), never a model call.
 */

export type DecisionsRunningItem = {
  runId: string
  workspaceId: string | null
  conversationId: string | null
  needsAttention: "approval" | "question" | null
  liveness: "live" | "stale" | string
  summary?: string
  startedAt?: string | null
}
/** A waiting run as the server has it (`restoreCodevalancheAgentStudioRun`'s projection). */
export type DecisionsRunProjection = Pick<CodevalancheAgentStudioProjection, "runId">
  & Partial<Pick<CodevalancheAgentStudioProjection, "pendingApproval" | "olderPendingApprovals" | "pendingRemoteApproval" | "pendingUserQuestion">>

type Base = { key: string; conversationId: string; title: string; at: string | null; /** 1-based place among this conversation's requests. */ index: number; of: number }
export type DecisionApprovalCard = Base & { kind: "approval"; runId: string; projection: DecisionsRunProjection; approval: CodevalancheAgentStudioPendingApproval | CodevalancheAgentStudioRemoteApproval; requestRef: string | null }
export type DecisionQuestionCard = Base & { kind: "question"; runId: string; projection: DecisionsRunProjection; question: CodevalancheAgentUserQuestionProjection; requestRef: string | null }
/** F02: another agent does its work now, and the owner did not put this one to work again since. */
export function codevalancheStudioTakenOver(task: Pick<ProjectsOverviewTask, "takeover" | "state">): boolean {
  return task.takeover?.state === "started" && !["queued", "working", "waiting_on_you"].includes(task.state)
}
export function ownerDecisionNeed(task: ProjectsOverviewTask): DecisionOwnerNeed | null {
  const status = task.ownerStatus
  return !codevalancheStudioTakenOver(task) && status?.group === "needs_owner" && status.ownerNeed && OWNER_NEEDS.has(status.ownerNeed)
    ? status.ownerNeed as DecisionOwnerNeed : null
}

type DecisionOwnerNeed = "accept_or_send_back" | "stopped_answering" | (typeof CODEVALANCHE_STUDIO_MERGE_OWNER_NEEDS)[number]
export type DecisionOwnerCard = Base & { kind: "owner"; need: DecisionOwnerNeed; task: ProjectsOverviewTask }
/** n10 E2: a question of the Coordinator's to the owner, on its own conversation. */
export type DecisionCoordinatorQuestionCard = Base & { kind: "coordinator_question"; question: ProjectsOwnerQuestion }
/** The same low-risk command waiting at several agents: one card, never for a higher risk. */
type DecisionGroupCard = { kind: "group"; key: string; command: string; members: DecisionApprovalCard[] }
export type DecisionCard = DecisionApprovalCard | DecisionQuestionCard | DecisionOwnerCard | DecisionCoordinatorQuestionCard | DecisionGroupCard
type DecisionWorkingRow = { key: string; conversationId: string; title: string; line: "limit" | "queued" | "working" | "checking" | "checkFailed" | "paused" | "stopUnconfirmed"; modelId: string | null
  /** n10 I1: why a queued agent waits and for whom (the overview task's own fields). */
  queue?: Pick<ProjectsOverviewTask, "queueReason" | "after"> }
type DecisionCloseRow = { key: string; conversationId: string; title: string; assignmentId: string }
export type DecisionsView = {
  /** B3 (contract INTERFATA-B-C §1): the engine's decisions with their own identity, to record a native answer's outcome. */
  ownerDecisions?: ProjectsOverviewView["ownerDecisions"]
  waiting: DecisionCard[]
  working: DecisionWorkingRow[]
  canClose: DecisionCloseRow[]
  /** n10 U1a.2 (g), (l): the project's notices (they ask nothing, so they are not counted). */
  notices: NonNullable<ProjectsOverviewView["ownerNotices"]>
  /** n10 A1a: the database's update waits; shown above everything, never counted. */
  storeNotice: ProjectsOverviewView["storeNotice"] | null
  /** What the DECISIONS tab, the project's tab at the top and the project panel all show: the requests that wait on the owner. */
  count: number
  /** A counted request is still being read: its card is not here yet. */
  reading?: boolean
  /** The Coordinator's part could not be read: what it asks the owner is unknown, not absent. */
  overviewFailed?: boolean
  /** The conversations that wait on the owner, the ones whose request is still being read included. */
  waitingConversationIds: string[]
  /** How many requests `count` counts in each of them. */
  waitingCounts?: ReadonlyMap<string, number>
  /** n10 U1a.2 (a), (h): S3's open requests and actions nobody knows the outcome of (read-only route). */
  ownerApprovals?: OwnerApprovals | null
  /** n10 U1b.2: the check commands waiting for the owner's yes (only on "ask"); they count on the Coordinator's conversation. */
  checkRequests?: NonNullable<ProjectsOverviewView["checkRequests"]>
  /** n10 I3: the Coordinator's open scheduled-task proposals; they count on its conversation too. */
  routineProposals?: NonNullable<ProjectsOverviewView["routineProposals"]>
  /** F02: the plan the owner asked to see before anything starts. */
  startPlan?: ProjectsOverviewView["startPlan"]
}

const OWNER_NEEDS = new Set<string>(["accept_or_send_back", "stopped_answering", ...CODEVALANCHE_STUDIO_MERGE_OWNER_NEEDS])

/**
 * A request is grouped across agents only when it is a terminal command (the lowest risk the
 * app asks about), shown as the same text, with no "don't ask again" of its own. Files, remote
 * actions, plugins, services and Computer Use are never grouped.
 */
function isCodevalancheStudioDecisionGroupable(approval: DecisionApprovalCard["approval"]): boolean {
  if (approval.scope !== "terminal.exec") return false
  const full = approval as CodevalancheAgentStudioPendingApproval
  const command = full.commandPreview?.trim()
  return !!command && !full.previewStart && !full.vercel && !full.computerUse && !full.mcpToolName
    && !approval.approvalId.startsWith("native_supabase_") && !approval.approvalId.startsWith("native_service_")
}

export function buildCodevalancheStudioDecisions(input: {
  workspaceId: string
  conversations: readonly (Pick<CodevalancheWorkspaceConversationSummary, "id" | "title"> & {
    updatedAt?: CodevalancheWorkspaceConversationSummary["updatedAt"] | null
  })[]
  running: readonly DecisionsRunningItem[]
  projections: ReadonlyMap<string, DecisionsRunProjection>
  tasks?: readonly ProjectsOverviewTask[] | null
  /** Requests with an in-flight answer or a receipt. */
  hidden?: ReadonlySet<string>
  /** The request occurrences the owner chose to answer individually. */
  splitApprovalKeys?: ReadonlySet<string>
  /** The request the owner opened (`studioRunDecisionRef`): of the Coordinator's questions, that one stands on screen. */
  followedRef?: string | null
  /** The Coordinator's overview's notices (the overview the tasks come from). */
  overview?: (Pick<ProjectsOverviewView, "ownerNotices" | "storeNotice"> & Partial<Pick<ProjectsOverviewView, "ownerQuestions" | "coordinatorConversationId" | "checkRequests" | "routineProposals" | "startPlan" | "ownerDecisions">>) | null
}): DecisionsView {
  const titleOf = new Map(input.conversations.map(row => [row.id, row.title]))
  const order = new Map(input.conversations.map((row, index) => [row.id, index]))
  const hidden = input.hidden ?? new Set<string>()
  const running = input.running.filter(item => item.workspaceId === input.workspaceId && item.conversationId)
  const perConversation: Array<DecisionApprovalCard | DecisionQuestionCard | DecisionOwnerCard | DecisionCoordinatorQuestionCard> = []
  // One rule for every number: an agent whose run waits is one request, and so is each question, check, routine and plan of the Coordinator.
  const waitingCounts = new Map<string, number>()
  const count = (conversationId: string, requests = 1) => { if (requests) waitingCounts.set(conversationId, (waitingCounts.get(conversationId) ?? 0) + requests) }

  for (const item of running) {
    if (!item.needsAttention) continue
    const conversationId = item.conversationId!
    if (!waitingCounts.has(conversationId)) count(conversationId)
    const projection = input.projections.get(item.runId)
    if (!projection) continue // read on its way: counted, drawn once it arrives
    const title = titleOf.get(conversationId) ?? ""
    const requests: Array<Omit<DecisionApprovalCard, "index" | "of"> | Omit<DecisionQuestionCard, "index" | "of">> = []
    for (const approval of [...listCodevalancheAgentStudioPendingApprovals(projection), projection.pendingRemoteApproval]) {
      if (!approval || requests.some(r => r.kind === "approval" && r.approval.approvalId === approval.approvalId)) continue
      const occurrence = approval.expectedRequestRevision ?? approval.expectedRequestEventRef ?? null
      const key = `approval:${JSON.stringify([item.runId, approval.approvalId, occurrence])}`
      requests.push({ kind: "approval", key, conversationId, title, at: item.startedAt ?? null,
        runId: item.runId, projection, approval, requestRef: approval.expectedRequestEventRef ?? null })
    }
    const question = projection.pendingUserQuestion
    if (question && question.status !== "answered" && question.status !== "cancelled" && question.status !== "timed_out") {
      requests.push({ kind: "question", key: `question:${item.runId}:${question.requestId}`, conversationId, title, at: question.requestedAt ?? item.startedAt ?? null,
        runId: item.runId, projection, question, requestRef: question.expectedRequestEventRef ?? null })
    }
    const shown = requests.filter(request => !hidden.has(request.key))
    shown.forEach((request, index) => perConversation.push({ ...request, index: index + 1, of: shown.length } as DecisionApprovalCard | DecisionQuestionCard))
  }

  // n10 E2: the Coordinator's open questions, one at a time on its conversation ("1 of 2"), as an agent's requests.
  const coordinatorId = input.overview?.coordinatorConversationId
  if (coordinatorId) {
    const open = (input.overview?.ownerQuestions ?? []).filter(question => question.state === "open" && question.options.length >= 2
      && !hidden.has(`coordinator_question:${question.requestId}`))
    count(coordinatorId, open.length)
    open.forEach((question, index) => perConversation.push({ kind: "coordinator_question", key: `coordinator_question:${question.requestId}`, question,
      conversationId: coordinatorId, title: titleOf.get(coordinatorId) ?? "", at: typeof question.atMs === "number" ? new Date(question.atMs).toISOString() : null,
      index: index + 1, of: open.length }))
  }

  // n10 U1b.2: a check command waiting for the owner's yes is a decision on the Coordinator's conversation.
  const checkRequests = (input.overview?.checkRequests ?? []).filter(request => !hidden.has(`check:${request.id}`))
  if (coordinatorId) count(coordinatorId, checkRequests.length)
  const routineProposals = (input.overview?.routineProposals ?? []).filter(proposal => proposal.state === "open" && !hidden.has(`routine:${proposal.requestId}`))
  if (coordinatorId) count(coordinatorId, codevalancheStudioRoutineProposalCards(routineProposals).length)
  const startPlan = input.overview?.startPlan
  if (coordinatorId && startPlan) count(coordinatorId)

  const working: DecisionWorkingRow[] = []
  const canClose: DecisionCloseRow[] = []
  const missionConversations = new Set<string>()
  for (const task of input.tasks ?? []) {
    missionConversations.add(task.conversationId)
    const status = task.ownerStatus && codevalancheStudioTakenOver(task) && task.ownerStatus.group !== "closed" && task.ownerStatus.group !== "deleted"
      ? { group: "can_close" as const } : task.ownerStatus
    const title = titleOf.get(task.conversationId) ?? task.title
    const need = ownerDecisionNeed(task)
    // The engine may say that an agent waits (`approval_or_answer`) before the running-work feed does: the same request, once.
    if (status?.group === "needs_owner" && !waitingCounts.has(task.conversationId)) count(task.conversationId)
    if (need) {
      // A receipt for an old revision must not hide a new choice on the same task.
      const key = `owner:${task.assignmentId}:${need}:${task.assignmentRevision}`
      if (!hidden.has(key)) perConversation.push({ kind: "owner", key, need, task, conversationId: task.conversationId,
        title, at: task.updatedAt ?? null, index: 1, of: 1 })
    } else if (status?.group === "working" || status?.group === "to_check") {
      if (!running.some(item => item.conversationId === task.conversationId && item.needsAttention)) {
        working.push({ key: `task:${task.assignmentId}`, conversationId: task.conversationId, title, modelId: task.modelId ?? null,
          line: task.stopping && task.stopUnconfirmed ? "stopUnconfirmed" : task.waitingForLimit ? "limit" : task.pausedWithProject ? "paused" : task.state === "queued" ? "queued" : status.group === "to_check" ? isCodevalancheStudioCheckFailed(task.check) ? "checkFailed" : "checking" : "working",
          ...task.state === "queued" && task.queueReason ? { queue: { queueReason: task.queueReason, after: task.after ?? [] } } : {} })
      }
    } else if (status?.group === "can_close") {
      canClose.push({ key: `close:${task.assignmentId}`, conversationId: task.conversationId, title, assignmentId: task.assignmentId })
    }
  }
  // A conversation of no mission that is running for the owner works too.
  for (const item of running) {
    const conversationId = item.conversationId!
    if (item.needsAttention || item.liveness !== "live" || missionConversations.has(conversationId) || working.some(row => row.conversationId === conversationId)) continue
    working.push({ key: `run:${item.runId}`, conversationId, title: titleOf.get(conversationId) ?? "", line: "working", modelId: null })
  }

  const byOrder = (a: { conversationId: string }, b: { conversationId: string }) => (order.get(a.conversationId) ?? 1e9) - (order.get(b.conversationId) ?? 1e9)
  const followed = (card: typeof perConversation[number]) => card.kind === "coordinator_question" && input.followedRef === `run-decision:question:${card.question.requestId}` ? 0 : 1
  perConversation.sort((a, b) => byOrder(a, b) || followed(a) - followed(b) || a.index - b.index)
  working.sort(byOrder)
  canClose.sort(byOrder)

  // A read-only notice cannot be answered to advance to the next card.
  // Show every notice alongside the first actionable request for that conversation.
  const visibleRequests = new Set<string>()
  const firsts = perConversation.filter(card => {
    if (card.kind === "approval" && card.approval.scope === "unsupported") return true
    if (visibleRequests.has(card.conversationId)) return false
    visibleRequests.add(card.conversationId)
    return true
  })
  const waiting: DecisionCard[] = []
  const grouped = new Set<string>()
  for (const card of firsts) {
    if (grouped.has(card.key)) continue
    if (card.kind === "approval" && card.of === 1 && !input.splitApprovalKeys?.has(card.key) && isCodevalancheStudioDecisionGroupable(card.approval)) {
      const command = (card.approval as CodevalancheAgentStudioPendingApproval).commandPreview!.trim()
      const members = firsts.filter((other): other is DecisionApprovalCard => other.kind === "approval" && other.of === 1
        && other.conversationId !== card.conversationId && !input.splitApprovalKeys?.has(other.key) && isCodevalancheStudioDecisionGroupable(other.approval)
        && (other.approval as CodevalancheAgentStudioPendingApproval).commandPreview!.trim() === command)
      const groupKey = `group:${command}`
      if (members.length > 0) {
        const all = [card, ...members]
        for (const member of all) grouped.add(member.key)
        waiting.push({ kind: "group", key: groupKey, command, members: all })
        continue
      }
    }
    waiting.push(card)
  }
  const notices = (input.overview?.ownerNotices ?? []).filter(notice => !notice.past && !hidden.has(`notice:${notice.seq}`))
  return { waiting, working, canClose, notices, storeNotice: input.overview?.storeNotice ?? null, count: [...waitingCounts.values()].reduce((sum, requests) => sum + requests, 0), waitingConversationIds: [...waitingCounts.keys()], waitingCounts,
    ...checkRequests.length ? { checkRequests } : {}, ...routineProposals.length ? { routineProposals } : {}, ...startPlan ? { startPlan } : {},
    ...input.overview?.ownerDecisions ? { ownerDecisions: input.overview.ownerDecisions } : {} }
}

/**
 * n10 U-2 p3: what a project's tab needs from the Coordinator's overview to count what DECISIONS
 * counts: its tasks and its own decisions (E2 questions, check requests, routine proposals).
 */
export type DecisionsCountOverview = { tasks: readonly ProjectsOverviewTask[]; workResult?: WorkResult | null }
  & Partial<Pick<ProjectsOverviewView, "coordinatorConversationId" | "ownerQuestions" | "checkRequests" | "routineProposals" | "startPlan">>
export function codevalancheStudioDecisionsCountOverview(overview: ProjectsOverviewView | null | undefined): DecisionsCountOverview | null {
  if (!overview) return null
  return { tasks: overview.tasks ?? [], ...(overview.missionResult ? { workResult: missionWorkResult(overview) } : {}), coordinatorConversationId: overview.coordinatorConversationId, ownerQuestions: overview.ownerQuestions ?? [],
    checkRequests: overview.checkRequests ?? [], routineProposals: overview.routineProposals ?? [], startPlan: overview.startPlan ?? null }
}

/**
 * The number on the DECISIONS tab and on the project's tab at the top: the requests
 * that wait on the owner. With no overview (a project not open in the left bar) only
 * the running-work feed is known, and that is the same count the bar would draw from it.
 */
export function countCodevalancheStudioDecisions(input: { workspaceId: string; running: readonly DecisionsRunningItem[]; tasks?: readonly ProjectsOverviewTask[] | null
  /** n10 U-2 p3: the Coordinator's overview as last read for this project (tasks and its own decisions). */
  overview?: DecisionsCountOverview | null }): number {
  const { tasks, ...owner } = input.overview ?? { tasks: input.tasks ?? null }
  return buildCodevalancheStudioDecisions({ workspaceId: input.workspaceId, conversations: [], running: input.running, projections: new Map(), tasks: input.tasks ?? tasks,
    overview: input.overview ? { ownerNotices: [], storeNotice: null, ...owner } : null }).count
}

/**
 * The project tabs at the top count what DECISIONS counts (SPEC-DECISIONS §2): the requests
 * that wait on the owner, from the running-work feed and, for a project open in a left bar, the
 * Coordinator's owner groups, plus the project's approval cards. An unread reply is not a decision, so it no longer adds to the number.
 */
export function alignCodevalancheStudioProjectStatusesWithDecisions<S extends { waiting: number; errors: number; working: boolean }>(input: {
  statuses: ReadonlyMap<string, S>
  running: readonly DecisionsRunningItem[]
  overview: ReadonlyMap<string, DecisionsCountOverview>
  /** n10 U1a: the approval cards DECISIONS shows per project (open requests, unknown actions), as last read. */
  approvals?: ReadonlyMap<string, number>
  idle: S
}): ReadonlyMap<string, S> {
  const out = new Map<string, S>()
  const approvals = input.approvals ?? new Map<string, number>()
  for (const workspaceId of new Set([...input.statuses.keys(), ...input.overview.keys(), ...approvals.keys()])) {
    const status = input.statuses.get(workspaceId) ?? input.idle
    const waiting = countCodevalancheStudioDecisions({ workspaceId, running: input.running, overview: input.overview.get(workspaceId) ?? null })
      + (approvals.get(workspaceId) ?? 0)
    if (waiting || status.errors || status.working) out.set(workspaceId, { ...status, waiting })
  }
  return out
}

/** Stands for the Coordinator's conversation of a project whose overview is not read: its decisions are counted there. */
const UNREAD_COORDINATOR = "\u0000coordinator"

/**
 * n10 U-2 p5 (C-3 0007): a project never opened in a left bar has no overview read; its approvals read
 * (which every project tab keeps) carries the Coordinator's open questions, check requests and routine
 * proposals, so its tab counts them as DECISIONS would. An overview read for the project wins.
 */
export function codevalancheStudioDecisionsOverviewWithApprovals(overview: ReadonlyMap<string, DecisionsCountOverview>,
  approvals: ReadonlyMap<string, Pick<OwnerApprovals, "coordinator">>): ReadonlyMap<string, DecisionsCountOverview> {
  let out: Map<string, DecisionsCountOverview> | null = null
  for (const [workspaceId, copy] of approvals) {
    const coordinator = copy.coordinator
    if (overview.has(workspaceId) || !coordinator) continue
    if (!coordinator.ownerQuestions.length && !coordinator.checkRequests.length && !coordinator.routineProposals.length && !coordinator.startPlan) continue
    out ??= new Map(overview)
    out.set(workspaceId, { tasks: [], coordinatorConversationId: UNREAD_COORDINATOR, ...coordinator })
  }
  return out ?? overview
}
