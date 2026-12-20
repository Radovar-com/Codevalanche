import type { ProjectsOwnerDecision, ProjectsOwnerDecisions } from "../../../lib/projects/codevalancheProjectsView.ts"

/**
 * B3 round 2 (mandat „ordinea mesajelor”, 5 Dec 2026): the Worker Dock's decision cards name their author (the worker,
 * or the Coordinator) from the engine's own decision, and a decision that ended shows its outcome from the engine
 * (approved / denied / answered / replaced / stopped / withdrawn / expired), also when another window or a Stop ended
 * it. Pure. A request its CLI withdrew or that ran out of time was never answered, and never reads "answered" (COR-Z).
 */
type DecisionTraceOutcome = "approved" | "denied" | "answered" | "replaced" | "stopped" | "withdrawn" | "expired"
export type DecisionTraceLine = { decisionId: string; outcome: DecisionTraceOutcome; author: string | null; conversationId: string; endedAtMs: number }

/** The engine's decision of a request on a card: a worker's approval (approvalId) or question (requestId) in its run. */
export function findCodevalancheStudioOwnerDecision(decisions: ProjectsOwnerDecisions | null | undefined,
  request: { runId: string; requestRef: string; kind: "approval" | "question" }): ProjectsOwnerDecision | null {
  const kind = request.kind === "approval" ? "worker_approval" : "worker_question"
  return decisions?.items.find(item => item.kind === kind && item.requestRef === request.requestRef
    && (item.destination.runId === null || item.destination.runId === request.runId)) ?? null
}

/** The author's name, never an id: the worker's title, or null for the Coordinator (the caller says "Coordinator"). */
export function codevalancheStudioDecisionAuthor(decision: Pick<ProjectsOwnerDecision, "author">): string | null {
  return decision.author.kind === "worker" ? decision.author.title.trim() || null : null
}

function outcomeOf(decision: ProjectsOwnerDecision): DecisionTraceOutcome | null {
  if (decision.state === "open") return null
  if (decision.state === "replaced") return "replaced"
  if (decision.state === "stopped") return "stopped"
  if (decision.state === "withdrawn" || decision.state === "expired") return decision.state
  const action = decision.outcome?.action
  return action === "approved" || action === "denied" || action === "replaced" || action === "stopped" || action === "withdrawn" || action === "expired"
    ? action : "answered"
}

/** How long an ended decision keeps its line in the dock, and how many lines at most (the rest is history). */
const DECISION_TRACE_WINDOW_MS = 60 * 60_000
const DECISION_TRACE_MAX = 5

/**
 * The ended decisions worth a line: ended within the last hour, newest first, at most five, and not one the owner
 * just answered here (that answer already has its own line, with Undo while it waits).
 */
export function buildCodevalancheStudioDecisionTrace(decisions: ProjectsOwnerDecisions | null | undefined, input: {
  nowMs: number; answeredHere?: (decision: ProjectsOwnerDecision) => boolean }): DecisionTraceLine[] {
  const lines: DecisionTraceLine[] = []
  for (const decision of decisions?.items ?? []) {
    const outcome = outcomeOf(decision)
    const endedAtMs = decision.endedAtMs ?? decision.outcome?.atMs ?? null
    if (!outcome || endedAtMs === null || input.nowMs - endedAtMs > DECISION_TRACE_WINDOW_MS || input.answeredHere?.(decision)) continue
    lines.push({ decisionId: decision.decisionId, outcome, author: codevalancheStudioDecisionAuthor(decision), conversationId: decision.destination.conversationId, endedAtMs })
  }
  return lines.sort((a, b) => b.endedAtMs - a.endedAtMs).slice(0, DECISION_TRACE_MAX)
}

/** The panel's own key of the card a decision was on (its answer's line uses it): approval, question or the Coordinator's. */
export function codevalancheStudioDecisionCardKeyPrefix(decision: Pick<ProjectsOwnerDecision, "kind" | "requestRef" | "destination">): string {
  if (decision.kind === "coordinator_question") return `coordinator_question:${decision.requestRef}`
  if (decision.kind === "worker_question") return `question:${decision.destination.runId ?? ""}:${decision.requestRef}`
  return `approval:${JSON.stringify([decision.destination.runId ?? "", decision.requestRef]).slice(0, -1)},`
}
