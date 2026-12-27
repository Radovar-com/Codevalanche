import type { CodevalancheAgentStudioProjectionStatus } from "../generated/contracts/agent-message/index.ts"
import type { CodevalancheConversationTask } from "./codevalancheConversationTasks.ts"
import type { GithubTaskTarget } from "../codevalanche/workspace/git/githubTaskInput.ts"
export type { GithubTaskTarget }
import type { CodevalancheNativeFinalAnswer } from "./codevalancheAgentRunAnswerText.ts"
import type { VercelResultView } from "../desktop/codevalancheDesktopVercelViewTypes.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentExternalDiffDecisionProjection,
  CodevalancheAgentNativeTerminalOutcome,
  CodevalancheAgentPlanProposedPayload,
  CodevalancheAgentPlanStep,
  CodevalancheAgentRecoveryDecision,
  CodevalancheAgentRunState,
  CodevalancheAgentUserQuestionProjection,
} from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentClaimWaiverGrant } from "./codevalancheAgentClaimWaiverTypes.ts"
import type { CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"
import type { CodevalancheProviderDriverId } from "../ai/providerIdentity.ts"
import type { CodevalancheHarnessPermissionModeReport } from "./codevalancheHarnessPermissionModeReport.ts"
import type {
  CodevalancheAgentExternalAgentCodexContextWindow,
  CodevalancheAgentExternalAgentCodexUsage,
  CodevalancheAgentExternalAgentCodexUsageProjection,
} from "./codevalancheAgentExternalAgentRun.ts"
import type { CodevalancheAgentStudioChangeSetSummary } from "./codevalancheAgentStudioChangeSetSummary.ts"
import type { CodevalancheAgentStudioAllowAlways } from "./codevalancheAgentStudioAllowAlways.ts"
import type { CodevalancheRunProjectedMessagePart } from "../codevalanche/run-os/index.ts"
import type { CodevalancheRunBudgetState } from "./codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentChildActivity } from "./codevalancheAgentChildActivityEnvelope.ts"
import type { CodevalancheAgentPlan } from "./codevalancheAgentPlanEnvelope.ts"
import type { CodevalancheAgentHumanResponseExpectedRequest, findPendingRemoteApproval } from "./codevalancheAgentHumanRequestOccurrence.ts"
import type { CodevalancheAgentDefaultChoice } from "../ai/codevalancheProviderContracts.ts"
import type { CodevalancheModelChoice } from "../ai/codevalancheProviderContracts.ts"

/** P04: generated from the engine's `StudioStatus` (`kernel_run_status.rs`); never a hand-kept list. */
/** Persisted JSON retains the legacy plain-string connection representation. */
export type CodevalancheAgentExactRunModelChoice = Omit<CodevalancheModelChoice, "connectionId" | "harnessConnectionId" | "driverId"> & {
  readonly connectionId: string
  readonly driverId: string
  readonly harnessConnectionId?: string
}

/** Immutable descriptive run intent. Legacy exact runs may lack a choice; no arm grants authority. */
export type CodevalancheAgentRunSelection =
  | { selectedModelId: string; modelChoice?: CodevalancheAgentExactRunModelChoice }
  | { selectedModelId?: never; modelChoice: CodevalancheAgentDefaultChoice }

export type { CodevalancheAgentStudioProjectionStatus } from "../generated/contracts/agent-message/index.ts"

export type CodevalancheAgentStudioExternalDiffPreview = {
  approvalId: string
  toolCallId: string
  artifactId: string
  worktreePath: string
  changedPaths: string[]
  unifiedDiff: string
  unifiedDiffPreview: string
  previewTruncated: boolean
  addedLineCount: number
  deletedLineCount: number
  evidenceCount: number
  /**
   * Always the external agent run. The retired "internal_edit" value named
   * `fs.write_file`/`fs.edit_file`, which never declared a diff artifact and so
   * never produced a preview — see
   * `lib/agent/codevalancheAgentStudioProjectionExternalPreview.ts`.
   */
  source: "external_agent"
}

export type CodevalancheAgentStudioRemoteApproval = NonNullable<ReturnType<typeof findPendingRemoteApproval>>

export type CodevalancheAgentStudioPendingApproval = CodevalancheAgentHumanResponseExpectedRequest & {
  vercel?: import("../desktop/codevalancheDesktopVercelView.ts").VercelConfirmationView
  approvalId: string
  scope: import("../generated/contracts/agent-actions/index.ts").ApprovalScope | "unsupported"
  commandPreview: string | null
  cwd: string | null
  timeoutMs: number | null
  capabilityId?: "mcp.call"
  riskKey?: string
  mcpServerId?: string
  mcpToolName?: string
  /** A Computer Use app question: which app, and what its category allows. */
  computerUse?: {
    application: string
    controlTier: "full" | "view_only" | "click_only"
  }
  /** #56: the harness's own "don't ask again" answer, only when it offered one. */
  allowAlways?: CodevalancheAgentStudioAllowAlways
  /** The agent receives words given with a "Deny" (SPEC-DECISIONS, 14 Nov 2026); absent: a plain Deny. */
  denyReason?: true
  /** RV1 N3: part of the card's text is hidden because it looks like a secret; the action runs as written. */
  maskedText?: true
  /** Review A3-01: the request starts the project's preview server (its own code, on this computer). */
  previewStart?: true
  /** The app restarted before an answer: the answer starts a new turn, and the agent asks again before acting. */
  asksAgain?: true
}

export type CodevalancheAgentStudioPlanProposal = Pick<
  CodevalancheAgentPlanProposedPayload,
  "planId" | "providerId" | "goal" | "summary"
> & {
  steps: Array<Pick<CodevalancheAgentPlanStep, "id" | "title"> & {
    description: Exclude<CodevalancheAgentPlanStep["description"], undefined> | null
    suggestedCapabilityId: Exclude<CodevalancheAgentPlanStep["suggestedCapabilityId"], undefined> | null
  }>
}

type StudioExternalDiffReview = Pick<
  CodevalancheAgentExternalDiffDecisionProjection,
  | "approvalId"
  | "toolCallId"
  | "artifactId"
  | "decision"
  | "result"
  | "applied"
  | "disposedSandbox"
  | "worktreePath"
  | "changedPaths"
  | "diffSha256"
  | "requestedAt"
  | "decidedAt"
  | "error"
>
export type { StudioExternalDiffReview as CodevalancheAgentStudioExternalDiffDecision }

export type CodevalancheAgentStudioCodexRun = {
  format: "codevalanche.codex_cli.run_telemetry.v1"
  threadId: string | null
  usage: CodevalancheAgentExternalAgentCodexUsage | null
  usageProjection: CodevalancheAgentExternalAgentCodexUsageProjection | null
  contextWindow: CodevalancheAgentExternalAgentCodexContextWindow | null
  eventCounts: Record<string, number>
  itemCounts: Record<string, number>
}

/**
 * Provider-neutral retained-context occupancy for generic Codevalanche surfaces.
 * Provider adapters may populate this only after their own wire evidence has
 * established retained active context; request/billing usage is not enough.
 */
export type CodevalancheAgentStudioContextOccupancy = {
  kind: "retained_context"
  precision: "exact"
  source: "provider_reported"
  selectedModelId: string
  modelChoice?: CodevalancheAgentDefaultChoice
  connectionId: string
  activeContextTokens: number
  effectiveWindowTokens: number | null
  /** F5: where the harness's own automatic compaction starts; absent = not reported. #141: `learned` = learned from its own compactions. */
  autoCompactThresholdTokens?: number; autoCompactThresholdSource?: "learned"
}

/**
 * Live defect 3: one file the write-safety guard saw THIS run delete or leave
 * empty, as data. It used to be an English section appended to the model's
 * answer; it is now drawn in the run's changes card, in the reader's language.
 */
export type CodevalancheAgentStudioRunFileSafetyEntry =
  | { kind: "deleted_tracked"; path: string }
  | { kind: "deleted_untracked"; path: string }
  | { kind: "emptied_restored"; path: string; restoredBytes: number }
  | { kind: "emptied_unrestored"; path: string; reason: "unsaved_changes_before_run" | "never_committed" | "left_to_git" }

export type CodevalancheAgentStudioWorkspaceMutationAudit = {
  format:
    | "codevalanche.native_full.mutation_audit.v1"
    | "codevalanche.direct_workspace.mutation_audit.v1"
    | "codevalanche.native_workspace_observation.v1"
  artifactId: string
  workspaceId?: string
  executionMode?: CodevalancheNativePermission
  diffSha256: string | null
  changedPaths: string[]
  status: "captured" | "no_changes"
  unifiedDiffPreview?: string
  previewTruncated?: boolean
  addedLineCount?: number
  deletedLineCount?: number
  overlap?:
    | {
        concurrent: true
        peerRunIds: string[]
        peerRunIdTotal: number
        peerRunIdReturned: number
        peerRunIdsTruncated: boolean
        attribution: "workspace_observed_not_exclusive"
      }
    | {
        concurrent: "possible"
        peerRunIds: []
        peerRunIdTotal: 0
        peerRunIdReturned: 0
        peerRunIdsTruncated: false
        attribution: "workspace_observed_not_exclusive"
      }
}

export type CodevalancheAgentStudioProofClaimStatus = "verified" | "unverified" | "unknown" | "failed"

export type CodevalancheAgentStudioProofClaim = {
  id: string
  claim: string
  status: CodevalancheAgentStudioProofClaimStatus
  evidenceRefs: string[]
  note: string | null
  waiver?: CodevalancheAgentClaimWaiverGrant | null
}

export type CodevalancheAgentStudioProofCardStatus = "empty" | "verified" | "verified-with-waiver" | "partial" | "failed"

export type CodevalancheAgentStudioProofCard = {
  runId: string | null
  status: CodevalancheAgentStudioProofCardStatus
  claims: CodevalancheAgentStudioProofClaim[]
}

export type CodevalancheAgentStudioTimelineTone = "info" | "running" | "waiting" | "success" | "warning" | "error"

export type CodevalancheAgentStudioTimelineItem = {
  id: string
  seq: number
  ts: string
  kind: CodevalancheAgentEvent["kind"]
  label: string
  detail: string | null
  tone: CodevalancheAgentStudioTimelineTone
}

export type CodevalancheAgentStudioCancellationState = {
  requested: boolean
  phase:
    | "none"
    | "requested"
    | "waiting_safe_boundary"
    | "waiting_non_cancelable_boundary"
    | "diff_review_pending"
    | "cancelled"
  boundaryLabel: string | null
  detail: string | null
}

export type CodevalancheAgentStudioRunHistoryItem = {
  runId: string
  confirmedAttachments?: readonly { id: string; batchId: string }[]
  status: CodevalancheAgentStudioProjectionStatus
  nativeRunStatus?: CodevalancheAgentRunState["status"]
  summary: string
  durationMs: number | null
  workspaceId: string | null
  conversationId: string | null
  workspaceRoot: string | null
  workspaceRootRef: string | null
  engineLabel: string | null
  proofCardStatus: CodevalancheAgentStudioProofCardStatus
  proofVerified: boolean
  proofClaimCounts: {
    verified: number
    unverified: number
    unknown: number
    failed: number
    waived: number
  }
  changedPathCount: number
  diffDecisionResult: StudioExternalDiffReview["result"] | null
  eventCount: number
  lastSeq: number
  lastTs: string
  /** f64: the last task list this run published (TodoWrite, Codex's plan), when it published one. */
  tasks?: readonly CodevalancheConversationTask[]
}

export type CodevalancheAgentStudioProjection = {
  quotaPause?: import("./codevalancheQuotaPause.ts").QuotaPause
  finishedAt?: string
  /** Exact identity from the admitted run. Legacy entries may lack it. */
  runModelBinding?: {
    selectedModelId: string
    modelChoice: Omit<CodevalancheAgentExactRunModelChoice, "options">
  }
  modelChoice?: CodevalancheAgentDefaultChoice
  effectiveModelId?: string | null
  githubTaskSource?: GithubTaskTarget
  vercelResults?: VercelResultView[]
  runId: string | null
  status: CodevalancheAgentStudioProjectionStatus
  nativeRunStatus?: CodevalancheAgentRunState["status"]
  nativeTerminalOutcome?: CodevalancheAgentNativeTerminalOutcome
  /** Native journal head that supplied this read’s state, for ordering competing reads of the same run. */
  nativeSnapshotSeq?: number
  summary: string
  assistantMessage: string | null
  nativeFinalAnswer?: CodevalancheNativeFinalAnswer
  planProposal?: CodevalancheAgentStudioPlanProposal | null
  pendingRemoteApproval: CodevalancheAgentStudioRemoteApproval | null
  pendingApproval: CodevalancheAgentStudioPendingApproval | null
  /** The same turn's other approvals, asked before `pendingApproval` and still waiting, oldest first; absent when there are none. */
  olderPendingApprovals?: CodevalancheAgentStudioPendingApproval[]
  pendingUserQuestion?: (CodevalancheAgentUserQuestionProjection & CodevalancheAgentHumanResponseExpectedRequest) | null
  externalDiff: CodevalancheAgentStudioExternalDiffPreview | null
  externalDiffDecision: StudioExternalDiffReview | null
  changeSet: CodevalancheAgentStudioChangeSetSummary | null
  externalDiffVerified: boolean
  proofCard: CodevalancheAgentStudioProofCard
  timeline: CodevalancheAgentStudioTimelineItem[]
  messageParts: CodevalancheRunProjectedMessagePart[]
  childActivities: CodevalancheAgentChildActivity[]
  /**
   * The live plan snapshot (`codevalanche.agent_plan.v1`): TodoWrite's steps
   * on the Claude Code path, Codex's own `plan`/`todo_list` item on the app-
   * server path, plus a one-line current activity for either harness. Null
   * when neither harness has published one yet — the caller falls back to a
   * plain "thinking" presentation, never to a bare "Working" pill.
   */
  agentPlan: CodevalancheAgentPlan | null
  cancellation: CodevalancheAgentStudioCancellationState
  budget: CodevalancheRunBudgetState
  runningExternalToolCallId: string | null
  codex: CodevalancheAgentStudioCodexRun | null
  contextOccupancy: CodevalancheAgentStudioContextOccupancy | null
  contextOccupancyInvalidated?: true
  harnessPermissionMode?: CodevalancheHarnessPermissionModeReport // #54: the harness's own mode, reported by a run launched with none
  /**
   * The provider driver THIS RUN was bound to: `engine.modelChoice.driverId`,
   * copied immutably into the run record when it started. It is what the live
   * row's provider mark names, so a running conversation keeps its own vendor
   * whatever the composer shows (owner, 11 Oct 2026: a running Claude turn drew
   * the Codex mark after a Codex model was picked in another conversation).
   *
   * Absent when the record carries no exact binding (legacy runs) or names no
   * known driver: the vendor is then unknown. It is never re-derived from the
   * model id, whose prefix is not the driver (`openai:gpt-6-sol` can run on
   * the Codex driver).
   */
  runProviderDriverId?: CodevalancheProviderDriverId
  /**
   * Tipar 8: the folder THIS RUN's agent is launched in, as its request named
   * it (`external_agent.run` input `workspaceRoot`, else the run's local
   * workspace). Shown before the agent's first command; absent when unknown.
   */
  runFolder?: string
  /**
   * Tipar 3: how far the person's message has gone, each step read from the
   * run's own journal: the app received it (the agent's launch is recorded),
   * handed it to the agent (its process started), the agent confirmed (its
   * first own output). Absent when the run has no agent launch.
   */
  handoff?: "received" | "handed" | "confirmed"
  workspaceMutationAudit?: CodevalancheAgentStudioWorkspaceMutationAudit | null
  /** Live defect 3: files this run deleted or emptied; absent when it did neither. */
  runFileSafety?: CodevalancheAgentStudioRunFileSafetyEntry[] | null
  failedReason: string | null
  /** n10 U1a 0020: what the failure names for the owner to fix (`server`), when it names one. */
  failedDetail?: Readonly<Record<string, string>>
  recovery?: CodevalancheAgentRunState["recovery"]
  /**
   * H112: the choices this interrupted run can really carry, in the row's
   * order (`resolveCodevalancheAgentRecoveryChoices`, the rule the server
   * applies when a choice arrives). Present only while the run is interrupted.
   */
  recoveryChoices?: CodevalancheAgentRecoveryDecision[]
}

export type BuildCodevalancheAgentStudioProjectionInput = {
  state: CodevalancheAgentRunState
  /**
   * READONLY, because nothing here mutates it: every operation on this array in
   * this module copies first (`[...events].sort(...)`, `[...events].reverse()`).
   * Stated in the type so a caller may hand over an array it does not own -- the
   * Running route hands over the durable log's own resident set, and copying
   * 46 194 events to satisfy a type would be the copy lane P6 removed.
   */
  events?: readonly CodevalancheAgentEvent[]
}

/** Lifecycle facts shared by Studio and the running-work row builder. */
export type CodevalancheAgentStudioCoreProjection = Pick<CodevalancheAgentStudioProjection,
  | "runId" | "status" | "summary" | "pendingRemoteApproval" | "pendingApproval" | "olderPendingApprovals"
  | "pendingUserQuestion" | "externalDiff" | "externalDiffDecision" | "proofCard"
  | "childActivities" | "agentPlan" | "cancellation" | "runningExternalToolCallId"
>
