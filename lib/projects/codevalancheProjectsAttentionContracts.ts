import type { ProjectScope } from "./codevalancheProjectsContracts.ts"

type ProjectsAttentionRequestLocator = Readonly<{
  threadId: string; runId: string; requestEventRef: string; requestRevision: number
}>
type ProjectsAttentionMembership = Readonly<{
  itemId: string; requestRevision: number; requestReceiptRef: string
}>
type ProjectsAttentionOrigin = Readonly<{ kind: "coordinator" }>
  | Readonly<{ kind: "worker"; assignmentId: string; assignmentRevision: number }>
/** Selected native request readback. Labels are redacted; no answer or native session belongs here. */
type ProjectsAttentionRequestFact = ProjectsAttentionRequestLocator & Readonly<{
  scope: ProjectScope; conversationId: string; generation: number; origin: ProjectsAttentionOrigin
  nativeRequestId: string; requestKind: "native_approval" | "user_question" | "policy_approval"
  expectedHumanActorId: string; label: string; createdAt: string
}>
type ProjectsAttentionResponseCandidate = ProjectsAttentionMembership & Readonly<{
  intentRef: string; decisionEventRef: string
}>
/** Produced only by a server-owned canonical human-response verifier, never by parsing model metadata. */
type ProjectsAttentionHumanResponseFact = ProjectsAttentionResponseCandidate & Readonly<{
  scope: ProjectScope; actorId: string; responseHash: string; decisionSeq: number; respondedAt: string
  classification: "approved" | "answered" | "answered_declined"
}>
type ProjectsAttentionSupersessionCandidate = ProjectsAttentionMembership & Readonly<{
  sourceEventRef: string; supersededByItemId?: string
}>
type ProjectsAttentionSupersessionFact = ProjectsAttentionSupersessionCandidate & Readonly<{
  scope: ProjectScope; occurredAt: string
  reason: "native_withdrawal" | "replacement" | "assignment_superseded" | "lifecycle_closed"
}>
export type ProjectsAttentionStatus = "unresolved" | ProjectsAttentionHumanResponseFact["classification"] | "superseded"
export type ProjectsAttentionItem = ProjectsAttentionRequestFact & ProjectsAttentionMembership & Readonly<{
  kind: "permission" | "missing_information" | "decision"; itemRevision: number; updatedAt: string
  status: ProjectsAttentionStatus; responseReceiptRef?: string; supersededByItemId?: string
  response?: ProjectsAttentionHumanResponseFact; supersession?: ProjectsAttentionSupersessionFact
}>
