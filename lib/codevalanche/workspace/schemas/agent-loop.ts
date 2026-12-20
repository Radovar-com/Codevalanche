import { z } from "zod"
import {
  MODEL_FALLBACK_ATTEMPT_OUTCOMES,
  MODEL_ROUTING_DECISION_REASONS,
  MODEL_ROUTING_POLICY_IDS,
} from "../../../ai/modelRoutingDecisionVocabulary.ts"
import { CodevalancheWorkspaceAgentLoopEvaluationReportSchema } from "./agent-loop-evaluation.ts"
export { CodevalancheWorkspaceAgentLoopEvaluationReportSchema, type CodevalancheWorkspaceAgentLoopEvaluationReport } from "./agent-loop-evaluation.ts"
import { normalizeLegacyAgentLoopHistory } from "./agent-loop-legacy.ts"
import { CodevalancheWorkspaceAgentLoopPlanSchema, CodevalancheWorkspaceAgentLoopPreflightSchema, CodevalancheWorkspaceAgentLoopStepSchema, CodevalancheWorkspaceAgentRequestModeResolutionSchema, CodevalancheWorkspaceAgentRequestModeSchema } from "./agent-loop-intent.ts"
import { CodevalancheWorkspaceAgentLoopClarificationSchema, CodevalancheWorkspaceImplementationBriefSchema } from "./clarification.ts"
import { CodevalancheWorkspacePreviewStatusSchema, CodevalancheWorkspaceRuntimeFixPlanSchema, CodevalancheWorkspaceRuntimeFixPlanStatusSchema } from "./preview.ts"
import { CodevalancheWorkspaceCheckResultSchema, CodevalancheWorkspaceReadinessStatusSchema } from "./readiness.ts"
import { CodevalancheWorkspaceSessionActorMetadataSchema } from "./shared.ts"
import { CodevalancheWorkspaceAgentCoordinationRecoveryChoiceSchema } from "../workspaceAgentCoordinationRecovery.ts"
import { CodevalancheWorkspaceAiReplayContractSchema } from "../aiReplayContract.ts"
import { CodevalancheWorkspaceAgentReasoningEffortSchema } from "./reasoning-effort.ts"
import { CodevalancheWorkspaceVisualDiffContractSchema } from "../visualDiffContract.ts"
import { CodevalancheWorkspaceClaimVerdictSummarySchema } from "./claim-verdict.ts"

// Agent loop verification, finalization, run, and history schemas.
const CodevalancheWorkspaceAgentLoopStatusSchema = z.enum([
  "completed",
  "completed_with_warnings",
  "failed",
])

export type CodevalancheWorkspaceAgentLoopStatus = z.infer<typeof CodevalancheWorkspaceAgentLoopStatusSchema>

const CodevalancheWorkspaceAgentLoopVerificationSchema = z.object({
  checkStatus: z.enum(["pass", "fail", "skipped", "not_run"]),
  conformanceIssueCount: z.number().int().nonnegative(),
  changedFileIssueCount: z.number().int().nonnegative(),
  tier1WarningCount: z.number().int().nonnegative(),
  preview: z.object({
    requested: z.boolean(),
    status: z.enum(["pass", "warn", "blocked", "not_run"]),
    sessionStatus: CodevalancheWorkspacePreviewStatusSchema.nullable(),
    errorCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
    summary: z.string().min(1),
  }).prefault({
    requested: false,
    status: "not_run",
    sessionStatus: null,
    errorCount: 0,
    warningCount: 0,
    summary: "Preview diagnostics were not requested for this run.",
  }),
  runtimeFixPlan: CodevalancheWorkspaceRuntimeFixPlanSchema.prefault({
    status: "not_run",
    issueCount: 0,
    candidatePaths: [],
    issues: [],
    summary: "Runtime fix planning was not run for this agent loop.",
  }),
  compilerFeedback: z.object({
    requested: z.boolean(),
    executionMode: z.enum(["local", "e2b", "not_run", "unknown"]).optional(),
    status: z.enum(["pass", "fail", "skipped", "not_run"]),
    failedChecks: z.array(CodevalancheWorkspaceCheckResultSchema),
    skippedChecks: z.array(CodevalancheWorkspaceCheckResultSchema),
  }).optional(),
  readinessStatus: CodevalancheWorkspaceReadinessStatusSchema,
  gateStatus: CodevalancheWorkspaceReadinessStatusSchema,
  reasons: z.array(z.string().min(1)),
})

const CodevalancheWorkspaceAgentLoopQualityFollowUpSchema = z.object({
  suggested: z.boolean(),
  triggered: z.boolean(),
  targetPaths: z.array(z.string().min(1)),
  changedPaths: z.array(z.string().min(1)),
  initialChangedFileIssueCount: z.number().int().nonnegative(),
  finalChangedFileIssueCount: z.number().int().nonnegative(),
  issueDelta: z.number().int(),
  reason: z.string().min(1),
})

const CodevalancheWorkspaceAgentLoopRuntimeDiagnosticsSchema = z.object({
  suggested: z.boolean(),
  triggered: z.boolean(),
  status: z.enum(["not_run", "applied", "skipped", "failed"]),
  targetPaths: z.array(z.string().min(1)),
  changedPaths: z.array(z.string().min(1)),
  issueIds: z.array(z.string().min(1)),
  initialFixPlanStatus: CodevalancheWorkspaceRuntimeFixPlanStatusSchema,
  finalFixPlanStatus: CodevalancheWorkspaceRuntimeFixPlanStatusSchema,
  reason: z.string().min(1),
  localEngine: z.unknown().optional().optional(),
})

const CodevalancheWorkspaceAgentLoopReadinessSnapshotSchema = z.object({
  overallStatus: CodevalancheWorkspaceReadinessStatusSchema,
  readyForDeveloperReview: z.boolean(),
  readyForZipHandoff: z.boolean(),
  blockingCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
})




const CodevalancheWorkspaceAgentLoopIterationSchema = z.object({
  index: z.number().int().positive(),
  phase: z.enum(["initial", "refinement"]),
  summary: z.string().min(1),
  generatedBy: z.enum(["model", "fallback", "deterministic"]),
  preflight: CodevalancheWorkspaceAgentLoopPreflightSchema,
  changedPaths: z.array(z.string().min(1)),
  verificationGateStatus: CodevalancheWorkspaceReadinessStatusSchema,
  verificationReasons: z.array(z.string().min(1)),
  stoppedBecause: z.string().min(1),
})

const CodevalancheWorkspaceAgentLoopFinalizationConformanceIssueSchema = z.object({
  id: z.string().min(1),
  category: z.string().min(1),
  severity: z.enum(["error", "warning"]),
  sourceFile: z.string().min(1),
  message: z.string().min(1),
})





const CodevalancheWorkspaceAgentLoopFinalizationSchema = z.object({
  status: CodevalancheWorkspaceReadinessStatusSchema,
  summary: z.string().min(1),
  conformance: z.object({
    status: CodevalancheWorkspaceReadinessStatusSchema,
    issueCount: z.number().int().nonnegative(),
    errorCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
    blockingIssues: z.array(CodevalancheWorkspaceAgentLoopFinalizationConformanceIssueSchema),
    warnings: z.array(CodevalancheWorkspaceAgentLoopFinalizationConformanceIssueSchema),
  }),
  checks: z.object({
    requested: z.boolean(),
    status: CodevalancheWorkspaceReadinessStatusSchema,
    reportStatus: z.enum(["pass", "fail", "skipped", "not_run"]),
    passCount: z.number().int().nonnegative(),
    failCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    failedChecks: z.array(CodevalancheWorkspaceCheckResultSchema),
    skippedChecks: z.array(CodevalancheWorkspaceCheckResultSchema),
  }),
  preview: z.object({
    requested: z.boolean(),
    status: z.enum(["pass", "warn", "blocked", "not_run"]),
    sessionStatus: CodevalancheWorkspacePreviewStatusSchema.nullable(),
    errorCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
    diagnostics: z.string().min(1),
  }),
  changedPaths: z.array(z.string().min(1)),
  blockers: z.array(z.string().min(1)),
  warnings: z.array(z.string().min(1)),
  nextActions: z.array(z.string().min(1)),
})

const CodevalancheWorkspaceAgentLoopAttachmentSchema = z.object({
  id: z.string().min(1),
  batchId: z.string().min(1),
  fileName: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  kind: z.enum(["image", "document"]),
})

const CodevalancheWorkspaceAgentPromptContextSchema = z.object({
  truncations: z.array(z.object({
    section: z.string().min(1),
    removedCount: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    budgetTokens: z.number().int().nonnegative(),
  })).prefault([]),
  omittedInventory: z.array(z.object({
    path: z.string().min(1),
    score: z.number(),
    reason: z.enum(["file_skipped", "low_relevance", "budget_exhausted"]),
    estimatedTokens: z.number().int().nonnegative(),
  })).prefault([]),
  recentAssistantTurnIds: z.array(z.string().min(1)).max(8).optional(),
  coordinationRecovery: CodevalancheWorkspaceAgentCoordinationRecoveryChoiceSchema.nullable().prefault(null),
  modelInputFootprint: z.object({
    capScope: z.literal("serialized_prompt_text_only_excludes_system_and_non_text"),
    serializedPromptTextChars: z.number().int().nonnegative(),
    nonTextPartCount: z.number().int().nonnegative(),
    nonTextBase64Chars: z.number().int().nonnegative(),
    nonTextDecodedBytes: z.number().int().nonnegative(),
    imagePartCount: z.number().int().nonnegative(),
    documentPartCount: z.number().int().nonnegative(),
    totalInputTokenAccounting: z.literal("provider_usage_ledger"),
  }).optional(),
}).prefault({
  truncations: [],
  omittedInventory: [],
  coordinationRecovery: null,
})

const CodevalancheWorkspaceGenerationKernelRunMetadataSchema = z.object({
  requestedKernelId: z.string().min(1),
  executedKernelId: z.string().min(1),
  engineKernelId: z.string().min(1),
  displayLabel: z.string().min(1),
  strategyFallbackUsed: z.boolean(),
  fallbackFromKernelId: z.string().min(1).nullable(),
  fallbackKind: z.enum(["none", "strategy_unavailable"]),
  evolution: z.object({
    routingScope: z.enum(["generation_first_only", "engine_foundation"]),
    predecessorKernelId: z.string().min(1).nullable(),
    codename: z.string().min(1).nullable(),
    hypothesisTitle: z.string().min(1).nullable(),
    maxMajorHypotheses: z.number().int().min(0).max(1),
  }).optional(),
})

// The enums below are the SAME const tuples the routing engine derives its
// unions from (lib/ai/modelRoutingDecisionVocabulary.ts). Hand-copying them
// here is what let a value production code can produce become a value this
// schema rejects — a rejection that lands on the ledger write, not on the
// author.
export const CodevalancheWorkspaceAgentLoopModelRoutingSchema = z.object({
  reason: z.enum(MODEL_ROUTING_DECISION_REASONS),
  policy: z.enum(MODEL_ROUTING_POLICY_IDS),
  explanation: z.string().min(1),
  fallbackChain: z.array(z.string().min(1)).prefault([]),
  manifestVersion: z.number().int().nonnegative(),
  // Present only when fallback execution had something to explain (at least
  // one non-success attempt). `executedModelId` is the model that actually
  // produced the run when it differs from the decided `run.modelId`.
  attempts: z
    .array(z.object({
      modelId: z.string().min(1),
      outcome: z.enum(MODEL_FALLBACK_ATTEMPT_OUTCOMES),
    }))
    .max(6)
    .optional(),
  executedModelId: z.string().min(1).optional(),
})

export const CodevalancheWorkspaceAgentLoopRunSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  // Server-owned execution identity. Historical/direct-library records may
  // predate the coordinator, so the field remains optional on read.
  driverRunId: z.string().min(1).optional(),
  conversationId: z.string().min(1).max(96).optional(),
  prompt: z.string().min(1),
  displayPrompt: z.string().min(1).optional(),
  summary: z.string().min(1),
  evaluationReport: CodevalancheWorkspaceAgentLoopEvaluationReportSchema.optional(),
  status: CodevalancheWorkspaceAgentLoopStatusSchema,
  modelId: z.string().min(1),
  // Authoritative executed reasoning effort for this run. Stamped by
  // finalizeAgentLoopRun; previously only replay.model carried it, which made
  // the primary run record lie by omission during effort audits.
  reasoningEffort: CodevalancheWorkspaceAgentReasoningEffortSchema.nullable().optional(),
  modelRouting: CodevalancheWorkspaceAgentLoopModelRoutingSchema.optional(),
  fallbackUsed: z.boolean(),
  mode: CodevalancheWorkspaceAgentRequestModeSchema.prefault("chat"),
  modeResolution: CodevalancheWorkspaceAgentRequestModeResolutionSchema.prefault({
    requestedMode: "chat",
    effectiveMode: "chat",
    detectorSignal: "none",
    detectorReason: "Missing or invalid request mode defaulted to chat.",
    matchedText: null,
    overridden: false,
  }),
  attachments: z.array(CodevalancheWorkspaceAgentLoopAttachmentSchema).prefault([]),
  changedPaths: z.array(z.string().min(1)),
  systemChangedPaths: z.array(z.string().min(1)).optional(),
  generationKernel: CodevalancheWorkspaceGenerationKernelRunMetadataSchema.optional(),
  steps: z.array(CodevalancheWorkspaceAgentLoopStepSchema),
  iterations: z.array(CodevalancheWorkspaceAgentLoopIterationSchema).prefault([]),
  plan: CodevalancheWorkspaceAgentLoopPlanSchema.prefault({
    objective: "Legacy run without captured plan metadata.",
    planSteps: [],
    readPaths: [],
    writePaths: [],
    riskLevel: "medium",
    generatedBy: "fallback",
    rationale: "Plan metadata was added after this run was recorded.",
  }),
  verification: CodevalancheWorkspaceAgentLoopVerificationSchema.prefault({
    checkStatus: "not_run",
    conformanceIssueCount: 0,
    changedFileIssueCount: 0,
    tier1WarningCount: 0,
    preview: {
      requested: false,
      status: "not_run",
      sessionStatus: null,
      errorCount: 0,
      warningCount: 0,
      summary: "Preview diagnostics were not captured for this legacy run.",
    },
    runtimeFixPlan: {
      status: "not_run",
      issueCount: 0,
      candidatePaths: [],
      issues: [],
      summary: "Runtime fix planning was not captured for this legacy run.",
    },
    readinessStatus: "warn",
    gateStatus: "warn",
    reasons: ["Verification metadata was added after this run was recorded."],
  }),
  claimVerdict: CodevalancheWorkspaceClaimVerdictSummarySchema.prefault({
    verdict: "unverified",
    claims: [],
    summary: "No independent workspace mutation checker has produced a verdict for this run.",
  }),
  qualityFollowUp: CodevalancheWorkspaceAgentLoopQualityFollowUpSchema.prefault({
    suggested: false,
    triggered: false,
    targetPaths: [],
    changedPaths: [],
    initialChangedFileIssueCount: 0,
    finalChangedFileIssueCount: 0,
    issueDelta: 0,
    reason: "Quality follow-up metadata was added after this run was recorded.",
  }),
  runtimeDiagnostics: CodevalancheWorkspaceAgentLoopRuntimeDiagnosticsSchema.prefault({
    suggested: false,
    triggered: false,
    status: "not_run",
    targetPaths: [],
    changedPaths: [],
    issueIds: [],
    initialFixPlanStatus: "not_run",
    finalFixPlanStatus: "not_run",
    reason: "Runtime diagnostics metadata was added after this run was recorded.",
  }),
  finalization: CodevalancheWorkspaceAgentLoopFinalizationSchema.optional(),
  promptContext: CodevalancheWorkspaceAgentPromptContextSchema,
  readiness: CodevalancheWorkspaceAgentLoopReadinessSnapshotSchema,
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime(),
  durationMs: z.number().int().nonnegative(),
  clarification: CodevalancheWorkspaceAgentLoopClarificationSchema.optional(),
  implementationBrief: CodevalancheWorkspaceImplementationBriefSchema.optional(),
  replay: CodevalancheWorkspaceAiReplayContractSchema.optional(),
  visualDiff: CodevalancheWorkspaceVisualDiffContractSchema.optional(),
}).merge(CodevalancheWorkspaceSessionActorMetadataSchema)





export type CodevalancheWorkspaceAgentLoopRun = z.infer<typeof CodevalancheWorkspaceAgentLoopRunSchema>





export const CodevalancheWorkspaceAgentLoopHistorySchema = z.preprocess(
  normalizeLegacyAgentLoopHistory,
  z.object({
    workspaceId: z.string().min(1),
    runs: z.array(CodevalancheWorkspaceAgentLoopRunSchema),
  }),
)





export type CodevalancheWorkspaceAgentLoopHistory = z.infer<
  typeof CodevalancheWorkspaceAgentLoopHistorySchema
>
