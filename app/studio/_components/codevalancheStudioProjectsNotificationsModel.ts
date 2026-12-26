import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import type { CodevalancheRunningWorkItem } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import { ownerDecisionNeed } from "./codevalancheStudioDecisionsModel.ts"

const NATIVE_REQUEST_ID = /^[A-Za-z0-9_.:-]{1,160}$/
type Overview = Pick<ProjectsOverviewView, "tasks" | "ownerQuestions"> & Partial<Pick<ProjectsOverviewView, "checkRequests" | "routineProposals" | "startPlan">>

/** At most this many project notifications wait unseen; the next ones wait for the person to look (rule of 9 Nov 2026). */
const CODEVALANCHE_PROJECTS_UNSEEN_NOTIFICATION_LIMIT = 2

export type CodevalancheProjectsNotification = {
  event: "approval" | "question"
  /** Stable for the occurrence: the bridge never shows the same one twice. */
  eventId: string
  approvalId?: string
  conversationId: string
}

export type CodevalancheProjectsNotificationState = {
  /** Null until the first overview: what is already there when the project opens is never announced. */
  seen: ReadonlySet<string> | null
  /** Sent since the person last looked at the app. */
  unseen: number
}

export const CODEVALANCHE_PROJECTS_NOTIFICATION_START: CodevalancheProjectsNotificationState = { seen: null, unseen: 0 }

/**
 * Which Windows notifications a new overview brings (SPEC-SINCRONIZARE S10):
 * only something that waits for the person: an agent asks or asks permission, a result
 * to accept, a merge to choose, a question or a proposal of the Coordinator.
 * Completing a request leaves the project active. Each occurrence once;
 * at most two waiting unseen.
 */
export function nextCodevalancheProjectsNotifications(input: {
  state: CodevalancheProjectsNotificationState
  overview: Overview & { finishedAt?: string | null } | null
  workspaceId: string
  coordinatorConversationId: string
  /** Already sent from the other source (the overview or the running work list). */
  announced?: ReadonlySet<string>
}): { state: CodevalancheProjectsNotificationState; send: CodevalancheProjectsNotification[] } {
  if (!input.overview) return { state: input.state, send: [] }
  const now: CodevalancheProjectsNotification[] = []
  /** The names a request already told goes by once it is answered and its agent is still shown waiting, until the next look at it. */
  const answered: string[] = []
  for (const task of input.overview.tasks ?? []) {
    if (task.stale) continue
    // One occurrence per verdict or merge state, also when its agent has no work left.
    const need = ownerDecisionNeed(task)
    if (need && need !== "stopped_answering") {
      now.push({ event: "approval", conversationId: task.conversationId,
        eventId: `projects-waiting:${input.workspaceId}:${task.assignmentId}:${need}:${(need === "accept_or_send_back" ? task.check?.atMs : task.merge?.atMs) ?? ""}` })
      continue
    }
    if (task.activeAssignment === false) continue
    const waiting = (task.attentionItems ?? []).filter(item => item.status === "unresolved")
    for (const item of waiting) {
      if (item.conversationId && item.conversationId !== task.conversationId) continue
      // The item id identifies a worker run. Several native requests can
      // succeed one another on that same run. Match the desktop's dedup key.
      const request = item.request
      const id = request?.kind === "approval" ? request.approvalId : request?.requestId
      const occurrence = item.requestEventRef ?? item.itemId
      const native = id && NATIVE_REQUEST_ID.test(id)
      const kind = request && request.kind !== "approval" ? "question" : "approval"
      if (native) answered.push(`projects-waiting:${input.workspaceId}:${item.itemId}`)
      now.push({
        event: kind, conversationId: task.conversationId,
        eventId: native
          ? `codevalanche-${kind}:${id}`
          : `projects-waiting:${input.workspaceId}:${occurrence}`,
        ...(native && request?.kind === "approval" ? { approvalId: id } : {}),
      })
    }
    if (!waiting.length && task.state === "waiting_on_you") {
      now.push({ event: "approval", eventId: `projects-waiting:${input.workspaceId}:${task.assignmentId}:${task.assignmentRevision}`, conversationId: task.conversationId })
    }
  }
  // What the Coordinator holds: the desktop reads the request from the key, so a tap opens its card in Activity.
  // A command or a plan asked again has the same id: its time makes it another occurrence.
  const asks = (kind: "approval" | "question", id: string, atMs?: number) => {
    if (id) now.push({ event: kind, conversationId: input.coordinatorConversationId, eventId: `codevalanche-${kind}:${id}${atMs ? `::${atMs}` : ""}` })
  }
  for (const question of input.overview.ownerQuestions ?? []) if (question.state === "open") asks("question", question.requestId)
  for (const request of input.overview.checkRequests ?? []) asks("approval", request.id, request.atMs)
  for (const proposal of input.overview.routineProposals ?? []) if (proposal.state === "open") asks("approval", proposal.requestId)
  const plan = input.overview.startPlan
  if (plan?.state === "open") asks("approval", plan.planId, plan.atMs)
  return announce(input.state, now, input.announced, answered)
}

/**
 * The requests of one project in the running work list, which covers every project, also the ones not open:
 * the same occurrences as in the project's overview, under the same keys.
 */
export function nextCodevalancheRunningWorkNotifications(input: {
  state: CodevalancheProjectsNotificationState
  items: readonly Pick<CodevalancheRunningWorkItem, "conversationId" | "needsAttention" | "attentionId">[]
  announced?: ReadonlySet<string>
}) {
  return announce(input.state, input.items.flatMap(({ conversationId, needsAttention: event, attentionId: id }): CodevalancheProjectsNotification[] =>
    conversationId && event && id && NATIVE_REQUEST_ID.test(id)
      ? [{ event, conversationId, eventId: `codevalanche-${event}:${id}`, ...(event === "approval" ? { approvalId: id } : {}) }] : []), input.announced)
}

function announce(state: CodevalancheProjectsNotificationState, now: readonly CodevalancheProjectsNotification[], announced?: ReadonlySet<string>, known: readonly string[] = []) {
  const ids = new Set([...now.map(item => item.eventId), ...known])
  if (!state.seen) return { state: { seen: ids, unseen: state.unseen }, send: [] }
  const seen = new Set([...state.seen, ...known])
  const send: CodevalancheProjectsNotification[] = []
  let unseen = state.unseen
  for (const item of now) {
    if (seen.has(item.eventId)) continue
    if (announced?.has(item.eventId)) { seen.add(item.eventId); continue }
    if (unseen >= CODEVALANCHE_PROJECTS_UNSEEN_NOTIFICATION_LIMIT) break
    seen.add(item.eventId); send.push(item); unseen += 1
  }
  // Gone from the view (answered, reopened): forgotten, so a new occurrence is announced again.
  for (const id of seen) if (!ids.has(id)) seen.delete(id)
  return { state: { seen, unseen }, send }
}
