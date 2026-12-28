/** A conversation goal as the engine keeps it. */
type CodevalancheGoalStatus = "active" | "complete" | "blocked"

type CodevalancheGoalControlState = "running" | "paused" | "stopped"

type CodevalancheGoalCompletionAttestation = {
  kind: "authenticated_principal_attestation"
  actorId: string
  sourceUpdatedAt: string
  reviewedAt: string
  objectiveSnapshot: string
  objectiveAchieved: true
  noRequiredWorkRemaining: true
  evidenceReviewed: true
  evidenceRefs: string[]
  summary: string
}

export type CodevalancheGoalRecord = {
  id: string
  objective: string
  status: CodevalancheGoalStatus
  controlState?: CodevalancheGoalControlState
  /** Absent only on legacy/runtime records; the conversation ledger defaults to zero. */
  controlRevision?: number
  /** Bounded replay receipts, committed atomically with the control transition. */
  controlReceipts?: Array<{
    intentId: string
    actorId: string
    expectedControlRevision: number
    resultControlRevision: number
    controlState: CodevalancheGoalControlState
    reason: string | null
    runId: string | null
  }>
  createdAt: string
  updatedAt: string
  completedAt?: string | null
  blockedAt?: string | null
  blockedReason?: string | null
  pausedAt?: string | null
  stoppedAt?: string | null
  actorId: string
  workspaceId?: string
  conversationId?: string
  workspaceRootRef?: string | null
  runId?: string
  relatedRunIds?: string[]
  completionRule: CodevalancheGoalCompletionRule
  completionAttestation?: CodevalancheGoalCompletionAttestation | null
  blockedRule: CodevalancheGoalBlockedRule
  evidenceRefs: string[]
  latestProgressSummary?: string | null
  consecutiveBlockedTurnCount?: number
  blockingCondition?: string | null
}

export type CodevalancheGoalCompletionRule = {
  status: Extract<CodevalancheGoalStatus, "complete">
  requiresObjectiveAchieved: true
  requiresNoRequiredWorkRemaining: true
  requiresEvidenceAudit: true
}

export type CodevalancheGoalBlockedRule = {
  status: Extract<CodevalancheGoalStatus, "blocked">
  consecutiveBlockedTurnsRequired: 3
  requiresSameBlockingCondition: true
  requiresNoMeaningfulProgressAvailable: true
}
