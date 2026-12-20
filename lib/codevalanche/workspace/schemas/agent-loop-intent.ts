import { z } from "zod"
import { CodevalancheWorkspaceAgentToolNameSchema } from "./shared.ts"

// Agent request mode, preflight, intent, and plan schemas.
export const CodevalancheWorkspaceAgentRequestModeSchema = z.enum(["write", "evaluate", "plan", "chat"])





export type CodevalancheWorkspaceAgentRequestMode = z.infer<typeof CodevalancheWorkspaceAgentRequestModeSchema>





export const CodevalancheWorkspaceAgentRequestModeResolutionSchema = z.object({
  requestedMode: CodevalancheWorkspaceAgentRequestModeSchema,
  effectiveMode: CodevalancheWorkspaceAgentRequestModeSchema,
  detectorSignal: z.enum(["strong", "weak", "none"]),
  detectorReason: z.string().min(1).nullable(),
  matchedText: z.string().min(1).nullable(),
  overridden: z.boolean(),
})

const CodevalancheWorkspaceAgentLoopPreviewEvidenceSummarySchema = z.object({
  launchId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/),
  evidenceSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  capturedAt: z.string().datetime().refine(isCanonicalIsoTimestamp),
  allowedOrigin: z.string().url().max(256).refine(isLoopbackHttpOrigin),
  consoleErrorCount: z.number().int().nonnegative().max(20),
  networkFailureCount: z.number().int().nonnegative().max(20),
}).strict()



export const CodevalancheWorkspaceAgentLoopStepSchema = z.object({
  invocationId: z.string().min(1),
  toolName: CodevalancheWorkspaceAgentToolNameSchema,
  status: z.enum(["success", "error"]),
  summary: z.string().min(1),
  changedPaths: z.array(z.string().min(1)),
  durationMs: z.number().int().nonnegative(),
  authorityGrant: z.unknown().optional().optional(),
  previewEvidence: CodevalancheWorkspaceAgentLoopPreviewEvidenceSummarySchema.optional(),
})





export type CodevalancheWorkspaceAgentLoopStep = z.infer<typeof CodevalancheWorkspaceAgentLoopStepSchema>





function isCanonicalIsoTimestamp(value: string) {
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}



function isLoopbackHttpOrigin(value: string) {
  try {
    const url = new URL(value)
    const hostname = url.hostname.toLowerCase()
    return url.protocol === "http:" &&
      url.origin === value &&
      (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]")
  } catch {
    return false
  }
}



const CodevalancheWorkspaceAgentLoopPreflightFileSchema = z.object({
  path: z.string().min(1),
  operation: z.enum(["create", "update"]),
  previousLineCount: z.number().int().nonnegative(),
  nextLineCount: z.number().int().nonnegative(),
  lineDelta: z.number().int(),
  riskLevel: z.enum(["low", "medium", "high"]),
  reasons: z.array(z.string().min(1)),
  guardrailTags: z.array(z.string().min(1)).prefault([]),
})





export type CodevalancheWorkspaceAgentLoopPreflightFile = z.infer<
  typeof CodevalancheWorkspaceAgentLoopPreflightFileSchema
>





const CodevalancheWorkspaceAgentLoopPreflightRejectionSchema = z.object({
  path: z.string().min(1),
  reason: z.string().min(1),
})

export const CodevalancheWorkspaceAgentLoopPreflightSchema = z.object({
  status: z.enum(["pass", "warn", "blocked"]),
  acceptedWriteCount: z.number().int().nonnegative(),
  rejectedWriteCount: z.number().int().nonnegative(),
  createCount: z.number().int().nonnegative(),
  updateCount: z.number().int().nonnegative(),
  highRiskWriteCount: z.number().int().nonnegative(),
  totalLineDelta: z.number().int(),
  guardrailSummary: z.object({
    readBeforeWriteWarningCount: z.number().int().nonnegative(),
    intakeAlignmentWarningCount: z.number().int().nonnegative(),
    parallelSpecRejectionCount: z.number().int().nonnegative(),
    agentProtectedRejectionCount: z.number().int().nonnegative().prefault(0),
  }).prefault({
    readBeforeWriteWarningCount: 0,
    intakeAlignmentWarningCount: 0,
    parallelSpecRejectionCount: 0,
    agentProtectedRejectionCount: 0,
  }),
  files: z.array(CodevalancheWorkspaceAgentLoopPreflightFileSchema),
  rejectedFiles: z.array(CodevalancheWorkspaceAgentLoopPreflightRejectionSchema),
  warnings: z.array(z.string().min(1)),
})





export type CodevalancheWorkspaceAgentLoopPreflight = z.infer<
  typeof CodevalancheWorkspaceAgentLoopPreflightSchema
>





const CODEVALANCHE_WORKSPACE_AGENT_INTENT_MODES = [
  "create_flow",
  "modify_existing",
  "quality_follow_up",
  "handoff_artifacts",
  "workspace_answer",
] as const





const CodevalancheWorkspaceAgentLoopIntentModeSchema = z.enum(
  CODEVALANCHE_WORKSPACE_AGENT_INTENT_MODES,
)

const CodevalancheWorkspaceAgentLoopIntentSchema = z.object({
  mode: CodevalancheWorkspaceAgentLoopIntentModeSchema,
  keywords: z.array(z.string().min(1)),
  searchQueries: z.array(z.string().min(1)),
  candidateReadPaths: z.array(z.string().min(1)),
  suggestedWritePaths: z.array(z.string().min(1)),
  rationale: z.string().min(1),
}).prefault({
  mode: "create_flow",
  keywords: [],
  searchQueries: ["page"],
  candidateReadPaths: [],
  suggestedWritePaths: [],
  rationale: "Intent metadata was added after this run was recorded.",
})

const CodevalancheWorkspaceAgentLoopIntakeAlignmentSchema = z.object({
  briefSuppliedByUser: z.boolean(),
  intakeDocumentPath: z.string().min(1),
  templateDirection: z.string().min(1),
  routeTargets: z.array(z.string().min(1)),
  contractTargets: z.array(z.string().min(1)),
  acceptanceCriteria: z.array(z.string().min(1)),
  guardrails: z.array(z.string().min(1)),
}).prefault({
  briefSuppliedByUser: false,
  intakeDocumentPath: "docs/codevalanche-intake.md",
  templateDirection: "Intake alignment metadata was added after this run was recorded.",
  routeTargets: [],
  contractTargets: [],
  acceptanceCriteria: [],
  guardrails: ["Legacy run did not capture project intake alignment."],
})





export type CodevalancheWorkspaceAgentLoopIntakeAlignment = z.infer<
  typeof CodevalancheWorkspaceAgentLoopIntakeAlignmentSchema
>

const CodevalancheWorkspaceChangeScopeSchema = z.object({
  source: z.enum(["intent_profile", "selected_path", "explicit_path", "implementation_brief", "intake", "workspace_default"]),
  targetPaths: z.array(z.string().min(1)),
  allowedWritePaths: z.array(z.string().min(1)),
  readBeforeWritePaths: z.array(z.string().min(1)),
  blockedWritePaths: z.array(z.string().min(1)),
  routeTargets: z.array(z.string().min(1)),
  // Legacy persisted field: advisory plan-size telemetry only, never write authority.
  maxFiles: z.number().int().min(1),
  riskLevel: z.enum(["low", "medium", "high"]),
  confidence: z.number().min(0).max(1),
  reasons: z.array(z.string().min(1)),
}).prefault({
  source: "workspace_default",
  targetPaths: [],
  allowedWritePaths: [],
  readBeforeWritePaths: [],
  blockedWritePaths: [],
  routeTargets: [],
  maxFiles: 6,
  riskLevel: "medium",
  confidence: 0,
  reasons: ["Change scope metadata was added after this run was recorded."],
})

export const CodevalancheWorkspaceAgentLoopPlanSchema = z.object({
  objective: z.string().min(1),
  planSteps: z.array(z.string().min(1)),
  readPaths: z.array(z.string().min(1)),
  writePaths: z.array(z.string().min(1)),
  mode: CodevalancheWorkspaceAgentRequestModeSchema.prefault("chat"),
  intent: CodevalancheWorkspaceAgentLoopIntentSchema,
  intakeAlignment: CodevalancheWorkspaceAgentLoopIntakeAlignmentSchema,
  changeScope: CodevalancheWorkspaceChangeScopeSchema.optional(),
  riskLevel: z.enum(["low", "medium", "high"]),
  generatedBy: z.enum(["model", "fallback", "deterministic"]),
  rationale: z.string().min(1),
  responseContract: z.object({
    status: z.enum(["valid", "recovered", "fallback"]),
    invocationCount: z.number().int().min(1).max(2),
    issue: z.string().min(1).max(1_000).nullable(),
  }).optional(),
  preflight: CodevalancheWorkspaceAgentLoopPreflightSchema.prefault({
    status: "warn",
    acceptedWriteCount: 0,
    rejectedWriteCount: 0,
    createCount: 0,
    updateCount: 0,
    highRiskWriteCount: 0,
    totalLineDelta: 0,
    guardrailSummary: {
      readBeforeWriteWarningCount: 0,
      intakeAlignmentWarningCount: 0,
      parallelSpecRejectionCount: 0,
      agentProtectedRejectionCount: 0,
    },
    files: [],
    rejectedFiles: [],
    warnings: ["Preflight metadata was added after this run was recorded."],
  }),
})





export type CodevalancheWorkspaceAgentLoopPlan = z.infer<typeof CodevalancheWorkspaceAgentLoopPlanSchema>
