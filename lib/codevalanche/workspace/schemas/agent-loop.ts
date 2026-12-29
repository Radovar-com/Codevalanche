import type { z } from "zod"
import type { uploadedFileRow } from "../../../generated/contracts/workspace-routes/conversation-rows.ts"
import type {
  ModelFallbackAttemptOutcome,
  ModelRoutingDecisionReason,
  ModelRoutingPolicyId,
} from "../../../ai/modelRoutingPersistedTypes.ts"
import type {
  CodevalancheWorkspaceAiReplayContract,
  CodevalancheWorkspacePromptOmission,
  CodevalancheWorkspacePromptTruncation,
} from "../aiReplayContract.ts"
import type { CodevalancheWorkspaceVisualDiffContract } from "../visualDiffContract.ts"
import type { CodevalancheWorkspaceAgentCoordinationRecoveryChoice } from "../workspaceAgentCoordinationRecovery.ts"
import type { CodevalancheWorkspaceAgentLoopEvaluationReport } from "./agent-loop-evaluation.ts"
import type {
  CodevalancheWorkspaceAgentLoopPlan,
  CodevalancheWorkspaceAgentLoopPreflight,
  CodevalancheWorkspaceAgentLoopStep,
  CodevalancheWorkspaceAgentRequestMode,
  CodevalancheWorkspaceAgentRequestModeResolution,
} from "./agent-loop-intent.ts"
import type { CodevalancheWorkspaceClaimVerdictSummary } from "./claim-verdict.ts"
import type { CodevalancheWorkspaceAgentLoopClarification, CodevalancheWorkspaceImplementationBrief } from "./clarification.ts"
import type { CodevalancheWorkspacePreviewStatus, CodevalancheWorkspaceRuntimeFixPlan } from "./preview.ts"
import type { CodevalancheWorkspaceCheckResult, CodevalancheWorkspaceReadinessStatus } from "./readiness.ts"
import type { CodevalancheWorkspaceSessionActorMetadata } from "./shared.ts"

// One saved agent run: its verification, finalization and history.
type CheckReportStatus = CodevalancheWorkspaceCheckResult["status"] | "not_run"
type PreviewReport = {
  requested: boolean
  status: CodevalancheWorkspaceReadinessStatus | "not_run"
  sessionStatus: CodevalancheWorkspacePreviewStatus | null
  errorCount: number
  warningCount: number
}
type ConformanceFinding = {
  id: string
  category: string
  severity: "error" | "warning"
  sourceFile: string
  message: string
}

export type CodevalancheWorkspaceAgentLoopRun = {
  id: string
  workspaceId: string
  // Server-owned execution identity. Historical/direct-library records may
  // predate the coordinator, so the field remains optional on read.
  driverRunId?: string
  conversationId?: string
  prompt: string
  displayPrompt?: string
  summary: string
  evaluationReport?: CodevalancheWorkspaceAgentLoopEvaluationReport
  status: "completed" | "completed_with_warnings" | "failed"
  modelId: string
  // Authoritative executed reasoning effort for this run. Previously only
  // replay.model carried it, which made the primary run record lie by omission
  // during effort audits.
  reasoningEffort?: string | null
  modelRouting?: {
    // The unions of the routing vocabulary itself, never a second copy of them.
    reason: ModelRoutingDecisionReason
    policy: ModelRoutingPolicyId
    explanation: string
    fallbackChain: string[]
    manifestVersion: number
    // Present only when fallback execution had something to explain (at least
    // one non-success attempt). `executedModelId` is the model that actually
    // produced the run when it differs from the decided `run.modelId`.
    attempts?: { modelId: string; outcome: ModelFallbackAttemptOutcome }[]
    executedModelId?: string
  }
  fallbackUsed: boolean
  mode: CodevalancheWorkspaceAgentRequestMode
  modeResolution: CodevalancheWorkspaceAgentRequestModeResolution
  /** The files as the engine's own upload answer writes them. */
  attachments: z.infer<typeof uploadedFileRow>[]
  changedPaths: string[]
  systemChangedPaths?: string[]
  generationKernel?: {
    requestedKernelId: string
    executedKernelId: string
    engineKernelId: string
    displayLabel: string
    strategyFallbackUsed: boolean
    fallbackFromKernelId: string | null
    fallbackKind: "none" | "strategy_unavailable"
    evolution?: {
      routingScope: "generation_first_only" | "engine_foundation"
      predecessorKernelId: string | null
      codename: string | null
      hypothesisTitle: string | null
      maxMajorHypotheses: number
    }
  }
  steps: CodevalancheWorkspaceAgentLoopStep[]
  iterations: {
    index: number
    phase: "initial" | "refinement"
    summary: string
    generatedBy: "model" | "fallback" | "deterministic"
    preflight: CodevalancheWorkspaceAgentLoopPreflight
    changedPaths: string[]
    verificationGateStatus: CodevalancheWorkspaceReadinessStatus
    verificationReasons: string[]
    stoppedBecause: string
  }[]
  plan: CodevalancheWorkspaceAgentLoopPlan
  verification: {
    checkStatus: CheckReportStatus
    conformanceIssueCount: number
    changedFileIssueCount: number
    tier1WarningCount: number
    preview: PreviewReport & { summary: string }
    runtimeFixPlan: CodevalancheWorkspaceRuntimeFixPlan
    compilerFeedback?: {
      requested: boolean
      executionMode?: "local" | "e2b" | "not_run" | "unknown"
      status: CheckReportStatus
      failedChecks: CodevalancheWorkspaceCheckResult[]
      skippedChecks: CodevalancheWorkspaceCheckResult[]
    }
    readinessStatus: CodevalancheWorkspaceReadinessStatus
    gateStatus: CodevalancheWorkspaceReadinessStatus
    reasons: string[]
  }
  claimVerdict: CodevalancheWorkspaceClaimVerdictSummary
  qualityFollowUp: {
    suggested: boolean
    triggered: boolean
    targetPaths: string[]
    changedPaths: string[]
    initialChangedFileIssueCount: number
    finalChangedFileIssueCount: number
    issueDelta: number
    reason: string
  }
  runtimeDiagnostics: {
    suggested: boolean
    triggered: boolean
    status: "not_run" | "applied" | "skipped" | "failed"
    targetPaths: string[]
    changedPaths: string[]
    issueIds: string[]
    initialFixPlanStatus: CodevalancheWorkspaceRuntimeFixPlan["status"]
    finalFixPlanStatus: CodevalancheWorkspaceRuntimeFixPlan["status"]
    reason: string
    localEngine?: unknown
  }
  finalization?: {
    status: CodevalancheWorkspaceReadinessStatus
    summary: string
    conformance: {
      status: CodevalancheWorkspaceReadinessStatus
      issueCount: number
      errorCount: number
      warningCount: number
      blockingIssues: ConformanceFinding[]
      warnings: ConformanceFinding[]
    }
    checks: {
      requested: boolean
      status: CodevalancheWorkspaceReadinessStatus
      reportStatus: CheckReportStatus
      passCount: number
      failCount: number
      skippedCount: number
      failedChecks: CodevalancheWorkspaceCheckResult[]
      skippedChecks: CodevalancheWorkspaceCheckResult[]
    }
    preview: PreviewReport & { diagnostics: string }
    changedPaths: string[]
    blockers: string[]
    warnings: string[]
    nextActions: string[]
  }
  promptContext: {
    truncations: CodevalancheWorkspacePromptTruncation[]
    omittedInventory: CodevalancheWorkspacePromptOmission[]
    recentAssistantTurnIds?: string[]
    coordinationRecovery: CodevalancheWorkspaceAgentCoordinationRecoveryChoice | null
    modelInputFootprint?: {
      capScope: "serialized_prompt_text_only_excludes_system_and_non_text"
      serializedPromptTextChars: number
      nonTextPartCount: number
      nonTextBase64Chars: number
      nonTextDecodedBytes: number
      imagePartCount: number
      documentPartCount: number
      totalInputTokenAccounting: "provider_usage_ledger"
    }
  }
  readiness: {
    overallStatus: CodevalancheWorkspaceReadinessStatus
    readyForDeveloperReview: boolean
    readyForZipHandoff: boolean
    blockingCount: number
    warningCount: number
  }
  startedAt: string
  completedAt: string
  durationMs: number
  clarification?: CodevalancheWorkspaceAgentLoopClarification
  implementationBrief?: CodevalancheWorkspaceImplementationBrief
  replay?: CodevalancheWorkspaceAiReplayContract
  visualDiff?: CodevalancheWorkspaceVisualDiffContract
} & CodevalancheWorkspaceSessionActorMetadata
