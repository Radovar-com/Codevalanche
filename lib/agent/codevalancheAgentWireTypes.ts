/**
 * Pure protocol wire types for Studio UI and Desktop run clients.
 * Zero runtime imports from the legacy Node server kernel.
 */
import type { CodevalancheAgentRunStatus } from "../generated/contracts/agent-message/index.ts"
import type { CodevalancheAgentEventKind } from "./codevalancheAgentEventKindTypes.ts"
import type { CodevalancheAgentRunSelection } from "./codevalancheAgentStudioProjectionTypes.ts"
import type { CodevalancheToolPolicyPermissionMode } from "./codevalancheAgentToolPolicyTypes.ts"
import type { CodevalancheAgentToolOperationEnvelope } from "./codevalancheAgentToolOperationTypes.ts"
import type { CodevalancheAgentClaimWaiverGrant } from "./codevalancheAgentClaimWaiverTypes.ts"
import type { WorkspacePromptQueueRunBinding, WorkspacePromptQueueCanonicalRunRequest } from "../codevalanche/workspace/workspacePromptQueueRunBindingSchema.ts"
import type { CodevalancheVerificationDerivation } from "./codevalancheAgentVerificationDerivationTypes.ts"
import type { CodevalancheAgentWorkerBoundaryVerdict } from "./codevalancheAgentWorkerBoundaryTypes.ts"
import type { CodevalancheAuthorityGrant } from "./codevalancheAuthorityGrantTypes.ts"

export type CodevalancheAgentPermissionScope =
  | "fs.read"
  | "fs.write"
  | "terminal.exec"
  | "network"
  | "git.read"
  | "git.write"
  | "preview"
  | "browser"
  | "model.invoke"
  | "secrets.read"
  | "background"
  | "remote.execute"
  | "plugin.execute"

export type CodevalancheAgentPermissionGrant = "ask" | "auto" | "batch" | "deny"
export type CodevalancheAgentPermissionBoundary = "run" | "workspace" | "provider" | "global"
export type CodevalancheAgentPermission = {
  scope: CodevalancheAgentPermissionScope
  grant: CodevalancheAgentPermissionGrant
  boundary: CodevalancheAgentPermissionBoundary
}

export type CodevalancheAgentFullAccessAuthority = {
  kind: "codevalanche.studio.full-access-authority.v1"
  tenantId: string
  userId: string
  workspaceId: string
  policyRevision: number
  policyUpdatedAt: string
  derivation: CodevalancheVerificationDerivation
}

export type CodevalancheAgentCapabilityRisk = "low" | "medium" | "high" | "critical"
export type CodevalancheAgentCancelPolicy = "reversible" | "boundary_only" | "non_cancelable_after_start"

export type CodevalancheAgentCapability = {
  id: string
  v: number
  inputSchema: unknown
  outputSchema: unknown
  risk: CodevalancheAgentCapabilityRisk
  requires: CodevalancheAgentPermissionScope[]
  cancelPolicy: CodevalancheAgentCancelPolicy
  sandbox?: {
    mode: "worktree"
    required: boolean
  }
}
export type CodevalancheAgentProviderTransport = "in_process" | "http" | "websocket" | "ssh" | "worker"

export type CodevalancheAgentEngineKind = "auto" | "local" | "remote" | "unknown"
export type CodevalancheAgentEngineCostPosture = "routed" | "local_runtime" | "provider_billing" | "unknown"
export type CodevalancheAgentEnginePrivacyPosture = "routed" | "local_private" | "remote_api" | "unknown"

export type { CodevalancheAgentEventKind } from "./codevalancheAgentEventKindTypes.ts"


export type CodevalancheAgentEvent = {
  v: 1
  runId: string
  seq: number
  ts: string
  kind: CodevalancheAgentEventKind
  payloadV: number
  payload: unknown
}

/** Opaque native-harness effort identifier; Codevalanche never enumerates or substitutes it. */
export type CodevalancheAgentReasoningEffort = string

/** Codevalanche-internal local runtime containment; external harness policy is never carried here. */
export type CodevalancheAgentRunStartedPayload = {
  admissionRequestId?: string
  admissionRequestHash?: string
  nativeRunBinding?: import("./codevalancheAgentNativeSettlementContract.ts").CodevalancheAgentNativeRunBinding
  /** Opaque server-authored identity shared by the conversation's complete run tree. */
  correlationId?: string
  /** Server-authored parent lineage for native child runs. */
  parentRunId?: string | null
  actor: {
    id: string
    kind: "local_user" | "service_account" | "remote_user"
  }
  workspace: {
    id: string
    rootRef: string
    conversationId?: string | null
    queueClaim?: WorkspacePromptQueueRunBinding
    queueRequest?: WorkspacePromptQueueCanonicalRunRequest
  }
  goal?: {
    id: string
    objective: string
    conversationId: string
    statusAtStart: "active"
    evidencePolicyVersion: 1
  } | null
  engine?: CodevalancheAgentRunSelection & {
    source: "manual" | "default" | "unknown"
    reasoningEffort?: CodevalancheAgentReasoningEffort
    providerId?: string
    engineKind?: CodevalancheAgentEngineKind
    costPosture?: CodevalancheAgentEngineCostPosture
    privacyPosture?: CodevalancheAgentEnginePrivacyPosture
  }
  permissionMode?: CodevalancheToolPolicyPermissionMode
  permissionSnapshot: CodevalancheAgentPermission[]
  fullAccessAuthority?: CodevalancheAgentFullAccessAuthority | null
  /** Server-ratified prior native run whose pending publication this Retry may resume. */
  retryOfRunId?: string | null
  /** The native journal's public marker for a Studio text Send. */
  studioTextSend?: true
  runtimeContractVersion?: 1
}

export type CodevalancheAgentToolRequestedPayload = {
  toolCallId: string
  capabilityId: string
  providerId: string
  input: unknown
  cancelPolicy: CodevalancheAgentCancelPolicy
  operation?: CodevalancheAgentToolOperationEnvelope
}

export type CodevalancheAgentToolResolvedPayload = {
  toolCallId: string
  capabilityId: string
  providerId: string
  output: unknown
  workerBoundary?: CodevalancheAgentWorkerBoundaryVerdict
  authorityGrant?: CodevalancheAuthorityGrant
  operation?: CodevalancheAgentToolOperationEnvelope
}

export type CodevalancheAgentToolStartedPayload = {
  toolCallId: string
  capabilityId: string
  providerId: string
  startedAt: string
  operation?: CodevalancheAgentToolOperationEnvelope
}

export type CodevalancheAgentToolProviderEnteredPayload = {
  toolCallId: string
  capabilityId: string
  providerId: string
  enteredAt: string
  operation?: CodevalancheAgentToolOperationEnvelope
}

export type CodevalancheAgentToolOutputPayload = {
  toolCallId: string
  capabilityId: string
  providerId: string
  chunk: string
  operation?: CodevalancheAgentToolOperationEnvelope
}

export type CodevalancheAgentToolExitedPayload = {
  toolCallId: string
  capabilityId: string
  providerId: string
  exitCode: number
  operation?: CodevalancheAgentToolOperationEnvelope
}

export type CodevalancheAgentToolFailedPayload = {
  toolCallId: string
  capabilityId: string
  providerId: string
  output?: unknown
  authorityGrant?: CodevalancheAuthorityGrant
  error: {
    code: string
    message: string
    /** n10 S3b: what the owner must fix, by name (`mcp_server_name_unsupported`: `server`). */
    detail?: Record<string, unknown>
  }
  operation?: CodevalancheAgentToolOperationEnvelope
}

export type CodevalancheAgentRecoveryDecision = "continue" | "verify" | "repeat" | "stop"
export type CodevalancheAgentRecoveryVerification = "required" | "inconclusive" | "confirmed_succeeded" | "confirmed_failed"
/**
 * H112: what Verify found in the run's own record of the agent's steps (the
 * `codevalanche.agent_plan.v1` activity the harness published). Flat on
 * purpose: the run state is cloned shallowly. `lastStepKind` is the plan
 * activity kind; target and tool name are the raw values the harness wrote.
 */
export type CodevalancheAgentRecoveryFinding = {
  /** False when this run left no record of its steps to check. */
  stepTrail: boolean
  lastStepKind: string | null
  lastStepTarget: string | null
  lastStepToolName: string | null
  /** Null when no step had started. */
  lastStepFinished: boolean | null
}
export type CodevalancheAgentRecoveryDecisionPayload = {
  decision: CodevalancheAgentRecoveryDecision
  uncertainToolCallId: string
  verification: CodevalancheAgentRecoveryVerification
  /** Verify only: what the check found. */
  finding?: CodevalancheAgentRecoveryFinding
  /**
   * Continue / Repeat of a native run only: the run that carries the choice.
   * A native run cannot execute again after the process that owned it is gone
   * (its backend operation is recovery-only), so the choice starts a new run in
   * the same conversation and this run ends, pointing at it.
   */
  handoffRunId?: string
}
type CodevalancheAgentRecoveryProjection = {
  interruptedAt: string
  uncertainToolCallId: string
  lastConfirmedToolCallId: string | null
  verification: CodevalancheAgentRecoveryVerification
  lastDecision: CodevalancheAgentRecoveryDecision | null
  finding?: CodevalancheAgentRecoveryFinding
  handoffRunId?: string
}
export type CodevalancheAgentApprovalPayload = {
  approvalId: string
  /**
   * Canonical one-time Studio approval request bound to this pause
   * (`studio-approval:*`). The policy document mints it when the run pauses,
   * so a client that only sees run events can decide the pause through the
   * one policy door (`action: "decide"`) without guessing identities. Absent
   * on pauses that have no policy-document category (e.g. plugin.execute) or
   * that predate the binding.
   */
  approvalRequestId?: string
  scope: CodevalancheAgentPermissionScope
  grant: CodevalancheAgentPermissionGrant
  boundary: CodevalancheAgentPermissionBoundary
  reason?: string
  toolCallId?: string
  capabilityId?: string
  providerId?: string
  riskKey?: string
  nativeRequest?: {
    /**
     * The harness that raised this question. `deepseek-harness` joined when the
     * local-model executor was wired: a local harness asks for permission the
     * same way a native CLI does and is answered through the same contract.
     */
    harnessId: "codex" | "claude-code" | "deepseek-harness" | "zcode" | "acp" | "opencode" | "pi" | "muse"
    method: string
    title?: string
    commandPreview?: string
    cwd?: string
    /**
     * Present on a Computer Use app question ("Let the agent use {app}?"):
     * which application, and what its category allows. Rendered as its own
     * approval row with Allow for this task / Always allow / Deny.
     */
    vercel?: import("../desktop/codevalancheDesktopVercelViewTypes.ts").VercelConfirmationView
    computerUse?: {
      application: string
      controlTier: "full" | "view_only" | "click_only"
    }
    /** #56: the harness's own "don't ask again" answer, only when it offers one; granted as `batch`. */
    allowAlways?: { scope: "session" | "persistent"; rules?: readonly string[] }
    /** The harness hands words given with a "Deny" to the agent (today Claude Code's own deny message). */
    denyReason?: boolean
    /** RV1 N3: part of the text on the card is hidden because it looks like a secret. */
    masked?: boolean
  }
}

export type CodevalancheAgentEvidencePayload = {
  toolCallId: string
  capabilityId: string
  providerId: string
  kind: "stream_json" | "diff" | "summary" | "artifact"
  content: string
  /**
   * A byte-for-byte copy of `content`, written by every `evidence.added` up to
   * 2026-09-12 and read by NOTHING.
   *
   * Measured on the owner's journal (`_build/plan-20260912/lot5/duplication.json`):
   * 75334 events carry it, all 75334 identical to `content`, none divergent,
   * **137,244,077 bytes -- 30.6% of the entire 449 MB journal**. Lot 5B.2 stops
   * writing it. The field stays declared and OPTIONAL because the history that
   * already has it is not rewritten: the journal is HMAC-chained, and rewriting
   * it to make a number smaller is exactly what the plan forbids. A reader that
   * finds it may use it; a reader that does not find it has lost nothing,
   * because `content` is and always was the same string.
   */
  line?: string
  /** #139: also the tool's stdout line, written ONCE, here; stdout readers take it via `readCodevalancheAgentToolOutputText`. */
  stdoutLine?: true
  /** CV-024: a diff/artifact stored as a redacted display copy; `contentSha256` is the original bytes' digest. */
  contentMasked?: true
  contentSha256?: string
  derivation?: CodevalancheVerificationDerivation
  recoveryReport?: unknown
}

export type CodevalancheAgentBudgetUpdatedPayload = {
  budgetId: string
  metric: "tokens" | "cost_usd" | "duration_ms" | "tool_calls" | "output_chars"
  current: number
  limit: number | null
  severity: "info" | "warning" | "blocked"
  message?: string | null
}

type CodevalancheAgentExternalDiffDecision = "approve" | "reject" | "cancel"

export type CodevalancheAgentExternalDiffDecisionRequestedPayload = {
  approvalId: string
  toolCallId: string
  artifactId: string
  decision: CodevalancheAgentExternalDiffDecision
  worktreePath: string | null
  changedPaths: string[]
  diffSha256: string | null
  derivation?: CodevalancheVerificationDerivation
  requestId?: string
}

export type CodevalancheAgentExternalDiffDecidedPayload = CodevalancheAgentExternalDiffDecisionRequestedPayload & {
  result: "applied" | "rejected" | "cancelled" | "blocked" | "failed"
  applied: boolean
  disposedSandbox: boolean
  error?: string
}
export type CodevalancheAgentExternalDiffDecisionProjection = CodevalancheAgentExternalDiffDecisionRequestedPayload & {
  status: "requested" | "decided"
  requestedAt: string | null
  decidedAt: string | null
  result: CodevalancheAgentExternalDiffDecidedPayload["result"] | null
  applied: boolean
  disposedSandbox: boolean
  error?: string
}

export type CodevalancheAgentPlanStep = {
  id: string
  title: string
  description?: string
  suggestedCapabilityId?: string
  input?: unknown
}

export type CodevalancheAgentPlanProposedPayload = {
  planId: string
  providerId: string
  goal: string
  summary: string
  steps: CodevalancheAgentPlanStep[]
}

export type { CodevalancheAgentRunStatus } from "../generated/contracts/agent-message/index.ts"
export type { CodevalancheAgentNativeTerminalOutcome } from "../generated/contracts/agent-message/index.ts"

export type CodevalancheAgentToolCallProjection = {
  toolCallId: string
  capabilityId: string
  providerId: string
  status: "requested" | "running" | "resolved" | "failed" | "needs_verification"
  cancelPolicy: CodevalancheAgentCancelPolicy
  input?: unknown
  output?: unknown
  stdout: string[]
  stderr: string[]
  exitCode?: number
  startedAt?: string
  error?: CodevalancheAgentToolFailedPayload["error"]
  workerBoundary?: CodevalancheAgentWorkerBoundaryVerdict
  authorityGrant?: CodevalancheAuthorityGrant
  operation?: CodevalancheAgentToolOperationEnvelope
}

type CodevalancheAgentUserQuestionOption = {
  id: string
  label: string
  description?: string
  /** Said by the asker on its own (the Coordinator). An agent says it in the label: `readCodevalancheRecommendedOption`. */
  recommended?: boolean
}
export type CodevalancheAgentUserQuestion = {
  id: string
  header?: string
  prompt: string
  /** "unworded": the harness asked without words; `prompt` is empty and the card says so in the person's language. */
  promptCode?: "unworded"
  multiSelect: boolean
  allowOther: boolean
  options: CodevalancheAgentUserQuestionOption[]
}
type CodevalancheAgentUserQuestionAnswer = {
  selectedOptionIds?: string[]
  freeText?: string
}
export type CodevalancheAgentUserQuestionAnswers = Record<string, CodevalancheAgentUserQuestionAnswer>
export type CodevalancheAgentUserQuestionProjection = {
  requestId: string
  toolCallId: string
  providerId: string
  status: "waiting" | "answered" | "resuming" | "resumed" | "cancelled" | "timed_out"
  requestedAt: string
  expiresAt: string
  questions: CodevalancheAgentUserQuestion[]
  answers: CodevalancheAgentUserQuestionAnswers | null
  /**
   * n10 V5 (C-6 contract v2): a Codex MCP server's own form or link rides on the question
   * family. When present, it is what the owner answers; `questions` is only the fallback
   * older builds draw. Read it through `readCodevalancheAgentElicitation`, never raw.
   */
  elicitation?: unknown
}
/** One flat field of an MCP form, as the runtime relays it (MCP's primitive properties). */
export type CodevalancheAgentElicitationField = {
  name: string
  type: "string" | "number" | "integer" | "boolean" | "enum"
  required: boolean
  title?: string
  description?: string
  options?: { value: string; label: string }[]
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  format?: "email" | "uri" | "date" | "date-time"
  default?: string | number | boolean
}
/** An MCP server's form (`fields`) or link (`url`); `unsupported` when the card cannot draw the form. */
export type CodevalancheAgentElicitation = {
  requestId: string
  serverName: string
  message: string
  mode: "form" | "url"
  fields: CodevalancheAgentElicitationField[]
  url: string | null
  unsupported: boolean
}
export type CodevalancheAgentElicitationAnswer = {
  action: "accept" | "decline" | "cancel"
  content?: Record<string, string | number | boolean>
}
export type CodevalancheAgentUserQuestionRequestedPayload = Omit<CodevalancheAgentUserQuestionProjection, "status" | "requestedAt" | "answers">
export type CodevalancheAgentUserQuestionAnsweredPayload = {
  requestId: string
  toolCallId: string
  providerId: string
  answers: CodevalancheAgentUserQuestionAnswers
}

export type CodevalancheRunBudgetState = {
  entries: Array<CodevalancheAgentBudgetUpdatedPayload & { exhausted: boolean }>
  exhausted: boolean
  blockingReasons: string[]
}

export type CodevalancheAgentRunState = {
  /** Immutable admission identity. Null means the engine has no exact selection. */
  turnModel?: CodevalancheAgentRunSelection | null
  /** Engine decision at this exact snapshot. Omitted on pre-boundary transports. */
  stopBoundary?: {
    phase: "none" | "requested" | "waiting_safe_boundary" | "waiting_non_cancelable_boundary" | "diff_review_pending" | "cancelled"
    capabilityId?: string | null
    whenClosed?: boolean
  }
  runId: string | null
  parentRunId: string | null
  /** Missing only when replaying a run created before the F1 correlation contract. */
  correlationId: string | null
  status: CodevalancheAgentRunStatus
  /**
   * The stamp on run.started: when the user's prompt actually started this
   * run. Read by the transcript so a prompt is filed under the moment it was
   * sent rather than the moment its answer arrived. Optional only for states
   * written by hand in fixtures; every state folded from a journal has it.
   */
  startedAt?: string | null
  actor: CodevalancheAgentRunStartedPayload["actor"] | null
  workspace: CodevalancheAgentRunStartedPayload["workspace"] | null
  goal: NonNullable<CodevalancheAgentRunStartedPayload["goal"]> | null
  engine: CodevalancheAgentRunStartedPayload["engine"] | null
  /** Internal Codevalanche tool-policy mode. Null for harness-native runs. */
  permissionMode: CodevalancheToolPolicyPermissionMode | null
  permissionSnapshot: CodevalancheAgentPermission[]
  fullAccessAuthority?: CodevalancheAgentFullAccessAuthority | null
  retryOfRunId: string | null
  effectivePermissions: CodevalancheAgentPermission[]
  toolCalls: CodevalancheAgentToolCallProjection[]
  planProposals: CodevalancheAgentPlanProposedPayload[]
  evidence: CodevalancheAgentEvidencePayload[]
  claimWaivers: CodevalancheAgentClaimWaiverGrant[]
  budget: CodevalancheRunBudgetState
  externalDiffDecisions: CodevalancheAgentExternalDiffDecisionProjection[]
  /** The oldest question that waits for its answer; without one, the last asked. */
  pendingUserQuestion: CodevalancheAgentUserQuestionProjection | null
  /** The others one turn asked at once, still open. Absent when there are none. */
  queuedUserQuestions?: CodevalancheAgentUserQuestionProjection[]
  pendingApprovalIds: string[]
  cancelRequested: boolean
  finishedAt: string | null
  failedReason: string | null
  /**
   * n10 U1a 0020: the text fields of the failure's `error.detail`, when the
   * failure names what the owner must fix (a Codex MCP server's name). Absent
   * otherwise.
   */
  failedDetail?: Readonly<Record<string, string>>
  recovery: CodevalancheAgentRecoveryProjection | null
  /**
   * Events this build could not fully read, in fold order. Empty for a run
   * replayed by a build that understands every event in its log.
   *
   * A non-empty list means the state below is a PARTIAL view: it is safe to
   * show and unsafe to append to, which is what
   * assertCodevalancheAgentRunStateAllowsMutation enforces.
   */
  degradedEvents: CodevalancheAgentRunStateDegradation[]
}

/** One event the reducer could read the envelope of but not the meaning of. */
export type CodevalancheAgentRunStateDegradation = {
  seq: number
  kind: string
  payloadV: number
  reason: "unknown_event_kind" | "unsupported_payload_version"
}
