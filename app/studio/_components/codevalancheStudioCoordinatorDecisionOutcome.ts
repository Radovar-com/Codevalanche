import type { ProjectsOwnerDecisions } from "../../../lib/projects/codevalancheProjectsView.ts"

/**
 * B3 (contract INTERFATA-B-C.md §1, T09/T16): after a worker's native approval succeeded, the engine is told what the
 * owner chose for that one decision (by its own identity and revision), so its trace says "Allowed · UI" instead of
 * "answered in the conversation". Only the decision of the card that was pressed: a request that replaced it is
 * another decision and stays open. Without the engine's decisions (older engine) nothing is sent.
 */
export function codevalancheStudioDecisionOutcomeBody(decisions: ProjectsOwnerDecisions | null | undefined,
  pressed: { runId: string; approvalId: string }, outcome: "approved" | "denied") {
  const decision = decisions?.items.find(item => item.kind === "worker_approval" && item.requestRef === pressed.approvalId
    && (item.destination.runId === null || item.destination.runId === pressed.runId))
  if (!decision || decision.state !== "open") return null
  return { action: "decision_outcome", decisionId: decision.decisionId, expectedDecisionRevision: decision.revision, outcome } as const
}
