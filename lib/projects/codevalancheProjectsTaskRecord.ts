import type { TargetExecutionSnapshot } from "./codevalancheProjectsContracts.ts"

/** Task presentation and decisions, separate from native run/transport states. */
export type ProjectsTaskState = "queued" | "working" | "waiting_on_you" | "checking" | "verified"
  | "done_not_verified" | "reopened" | "rechecking" | "accepted_by_you" | "stopped" | "error_retrying"
type ProjectsTaskOwner = {
  threadId: string; conversationId: string; modelId?: string
  modelChoice?: TargetExecutionSnapshot["modelChoice"]; effort?: TargetExecutionSnapshot["effort"]
}
export type ProjectsTaskChangedFile = { path: string; additions?: number; deletions?: number; version?: string }
export type ProjectsTaskCheck = {
  id: string; assignmentRevision: number; criterion: string; verdict: "passed" | "failed" | "unavailable"
  summary: string; outcomeRefs: readonly string[]
}
export type ProjectsTaskRecord = {
  revision: number; state: ProjectsTaskState; title: string; owner: ProjectsTaskOwner; criterion: string
  summary: string; roundCount: number; automaticReopenCount: number; changedFiles: readonly ProjectsTaskChangedFile[]
  unreadByUser: Readonly<Record<string, boolean>>; checks: readonly ProjectsTaskCheck[]; updatedAt: string
  reopenNote?: string; reopenedBy?: { kind: "coordinator" | "human"; id?: string }
  acceptedBy?: { kind: "human"; id: string }; stoppedBy?: { kind: "human" | "coordinator"; id?: string }
  pendingHumanDecision?: { decisionId: string; assignmentRevision: number; reason: string; options: readonly ["try_other_model", "stop"] }
}
