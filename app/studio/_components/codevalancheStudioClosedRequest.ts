import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import { buildCodevalancheStudioDecisionTrace, type DecisionTraceLine } from "./codevalancheStudioCoordinatorDecisionTrace.ts"
import { ownerDecisionNeed } from "./codevalancheStudioDecisionsModel.ts"
import type { FollowedRequest } from "./codevalancheStudioMissingRequest.ts"

type ClosedRequestOverview = Pick<ProjectsOverviewView, "tasks">
  & Partial<Pick<ProjectsOverviewView, "ownerDecisions" | "ownerQuestions" | "checkRequests" | "coordinatorConversationId">>

/** The attempt that asked, where its record says it: the place of a request whose card is gone. */
export function readCodevalancheStudioRequestRun(request: FollowedRequest, overview: ClosedRequestOverview): string | null {
  const asked = /^run-decision:(?:approval|question):(.+)$/.exec(request.ref)?.[1]
  return overview.ownerDecisions?.items.findLast(item => item.requestRef === asked && item.destination.conversationId === request.conversationId)?.destination.runId ?? null
}

/**
 * How the followed request ended, or null while nothing says that it did: a card that is only late, or a
 * conversation that still waits for an answer the link cannot be matched to, is not called closed.
 */
export function readCodevalancheStudioClosedRequest(request: FollowedRequest, overview: ClosedRequestOverview): { outcome: DecisionTraceLine["outcome"] | null } | null {
  // A link to an attempt asks nothing: one that is not on the screen is no question that closed.
  if (request.ref.startsWith("run:")) return null
  const task = /^task-decision:(.+):([a-z_]+)$/.exec(request.ref)
  if (task) {
    const current = overview.tasks?.find(row => row.assignmentId === task[1])
    return current && ownerDecisionNeed(current) === task[2] ? null : { outcome: null }
  }
  const run = /^run-decision:(?:approval|question):(.+)$/.exec(request.ref)
  const decisions = run ? (overview.ownerDecisions?.items ?? []).filter(item =>
    item.requestRef === run[1] && item.destination.conversationId === request.conversationId) : []
  if (decisions.some(item => item.state === "open")) return null
  // The agent still waits on this very request: its record may have been closed by mistake, the request was not.
  if (run && overview.tasks?.some(row => row.conversationId === request.conversationId && row.attentionItems?.some(item =>
    item.status === "unresolved" && (item.request?.kind === "approval" ? item.request.approvalId : item.request?.requestId) === run[1]))) return null
  if (decisions.length) {
    const last = decisions.reduce((a, b) => (b.endedAtMs ?? 0) > (a.endedAtMs ?? 0) ? b : a)
    const [line] = buildCodevalancheStudioDecisionTrace({ open: 0, items: [last] }, { nowMs: last.endedAtMs ?? last.outcome?.atMs ?? 0 })
    return { outcome: line?.outcome ?? null }
  }
  // A thread started by hand, or one the project does not list: nothing recorded says that anything ended.
  if (request.conversationId !== overview.coordinatorConversationId && !overview.tasks?.some(row => row.conversationId === request.conversationId)) return null
  const waits = request.conversationId === overview.coordinatorConversationId
    ? overview.ownerQuestions?.some(question => question.state === "open") || !!overview.checkRequests?.length
    : overview.tasks?.some(row => row.conversationId === request.conversationId
      && (row.ownerStatus?.group === "needs_owner" || row.attentionItems?.some(item => item.status === "unresolved")))
  return waits ? null : { outcome: null }
}
