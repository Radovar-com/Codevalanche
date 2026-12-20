export type CodevalancheCommandCapabilityOwnerId =
  | "workspace_status"
  | "run_planning"
  | "code_fix"
  | "review"
  | "verification"
  | "rollback"
  | "help"
  | "goals"
  | "testing"
  | "linting"
  | "scm"
  | "context"
  | "cost"
  | "compaction"
  | "run_changes"
  | "conversation_export"
  | "diagnostics"

export type CodevalancheCommandCapabilityOwner = {
  kind: "capability_owner"
  id: CodevalancheCommandCapabilityOwnerId
  contract: "command_descriptor_owner"
}

export type CodevalancheGoalStatus = "active" | "complete" | "blocked"
export type CodevalancheGoalControlState = "running" | "paused" | "stopped"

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

export type CodevalancheGoalCompletionAttestation = {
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

export function isCodevalancheGoalCompletionAttested(
  goal: Pick<
    CodevalancheGoalRecord,
    "status" | "objective" | "completedAt" | "evidenceRefs" | "completionAttestation"
  >,
): boolean {
  const attestation = goal.completionAttestation
  if (
    goal.status !== "complete"
    || !goal.completedAt
    || attestation?.kind !== "authenticated_principal_attestation"
    || attestation.reviewedAt !== goal.completedAt
    || attestation.objectiveSnapshot !== goal.objective
  ) return false
  const normalizeRefs = (refs: readonly string[]) => [
    ...new Set(refs.map((ref) => ref.trim()).filter(Boolean)),
  ]
  return JSON.stringify(normalizeRefs(attestation.evidenceRefs))
    === JSON.stringify(normalizeRefs(goal.evidenceRefs))
}

export type CodevalancheHookEventKind = "SessionStart" | "PreToolUse" | "PostToolUse" | "Stop"

export type CodevalancheAutomationTrigger =
  | { kind: "manual"; label: string }
  | {
      kind: "schedule"
      schedule: {
        timezone: string
        preset: "daily" | "weekly" | "monthly" | "custom"
        expression?: string
      }
    }
  | { kind: "hook"; hook: CodevalancheHookEventKind }

export type CodevalancheAutomationManifest = {
  kind: "automation"
  slug: string
  skillMarkdownPath: "SKILL.md" | `${string}/SKILL.md`
  automationJsonPath: "automation.json" | `${string}/automation.json`
  trigger: CodevalancheAutomationTrigger
  visibleRunRequired: true
  backgroundExecution: "contract_only_no_execution"
}

export type CodevalancheBackgroundRunStatus =
  | "running"
  | "waiting_approval"
  | "waiting_secret"
  | "failed"
  | "recoverable"
  | "completed"
  | "paused"

export type CodevalancheBackgroundRunDescriptor = {
  id: string
  kind: "automation" | "goal" | "command" | "subagent" | "tool"
  status: CodevalancheBackgroundRunStatus
  visibleInRegistry: true
  title: string
  workspaceId?: string
  conversationId?: string
  runId?: string
  startedAt: string
  updatedAt: string
  owner: CodevalancheCommandCapabilityOwner
}

export const CODEVALANCHE_GOAL_COMPLETION_RULE: CodevalancheGoalCompletionRule = {
  status: "complete",
  requiresObjectiveAchieved: true,
  requiresNoRequiredWorkRemaining: true,
  requiresEvidenceAudit: true,
}

export const CODEVALANCHE_GOAL_BLOCKED_RULE: CodevalancheGoalBlockedRule = {
  status: "blocked",
  consecutiveBlockedTurnsRequired: 3,
  requiresSameBlockingCondition: true,
  requiresNoMeaningfulProgressAvailable: true,
}

export const CODEVALANCHE_BACKGROUND_RUN_VISIBLE_STATUSES = [
  "running",
  "waiting_approval",
  "waiting_secret",
  "failed",
  "recoverable",
  "completed",
  "paused",
] as const satisfies readonly CodevalancheBackgroundRunStatus[]
