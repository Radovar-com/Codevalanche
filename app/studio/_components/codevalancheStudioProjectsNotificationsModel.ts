import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"

/** At most this many project notifications wait unseen; the next ones wait for the person to look (rule of 9 Nov 2026). */
const CODEVALANCHE_PROJECTS_UNSEEN_NOTIFICATION_LIMIT = 2

export type CodevalancheProjectsNotification = {
  event: "approval"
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
 * only something that waits for the person (an agent asks or asks permission).
 * Completing a request leaves the project active. Each occurrence once;
 * at most two waiting unseen.
 */
export function nextCodevalancheProjectsNotifications(input: {
  state: CodevalancheProjectsNotificationState
  overview: Pick<ProjectsOverviewView, "tasks" | "ownerQuestions"> & { finishedAt?: string | null } | null
  workspaceId: string
  coordinatorConversationId: string
}): { state: CodevalancheProjectsNotificationState; send: CodevalancheProjectsNotification[] } {
  if (!input.overview) return { state: input.state, send: [] }
  const now: CodevalancheProjectsNotification[] = []
  for (const task of input.overview.tasks ?? []) {
    if (task.stale || task.activeAssignment === false) continue
    const waiting = (task.attentionItems ?? []).filter(item => item.status === "unresolved")
    for (const item of waiting) {
      if (item.conversationId && item.conversationId !== task.conversationId) continue
      // The item id identifies a worker run. Several native requests can
      // succeed one another on that same run. Match the desktop's dedup key.
      const request = item.request
      const id = request?.kind === "approval" ? request.approvalId : request?.requestId
      const occurrence = item.requestEventRef ?? item.itemId
      const native = id && /^[A-Za-z0-9_.:-]{1,160}$/.test(id)
      now.push({
        event: "approval", conversationId: task.conversationId,
        eventId: native
          ? `codevalanche-${request?.kind === "approval" ? "approval" : "question"}:${id}`
          : `projects-waiting:${input.workspaceId}:${occurrence}`,
        ...(native && request?.kind === "approval" ? { approvalId: id } : {}),
      })
    }
    if (!waiting.length && task.state === "waiting_on_you") {
      now.push({ event: "approval", eventId: `projects-waiting:${input.workspaceId}:${task.assignmentId}:${task.assignmentRevision}`, conversationId: task.conversationId })
    }
  }
  for (const question of input.overview.ownerQuestions ?? []) {
    if (question.state !== "open" || !question.requestId) continue
    now.push({ event: "approval", eventId: `projects-question:${input.workspaceId}:${question.requestId}`,
      conversationId: input.coordinatorConversationId })
  }
  const ids = new Set(now.map(item => item.eventId))
  if (!input.state.seen) return { state: { seen: ids, unseen: input.state.unseen }, send: [] }
  const seen = new Set(input.state.seen)
  const send: CodevalancheProjectsNotification[] = []
  let unseen = input.state.unseen
  for (const item of now) {
    if (seen.has(item.eventId)) continue
    if (unseen >= CODEVALANCHE_PROJECTS_UNSEEN_NOTIFICATION_LIMIT) break
    seen.add(item.eventId); send.push(item); unseen += 1
  }
  // Gone from the view (answered, reopened): forgotten, so a new occurrence is announced again.
  for (const id of seen) if (!ids.has(id)) seen.delete(id)
  return { state: { seen, unseen }, send }
}
